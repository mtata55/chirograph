import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
# The hook under test: the Python script, or the compiled helper with CHIROGRAPH_TEST_HELPER=1 (D-052).
HOOK = ([str(HERE / "target" / "release" / "chirograph"), "hook"] if os.environ.get("CHIROGRAPH_TEST_HELPER")
        else [sys.executable, str(HERE / "chirograph-hook")])
BROWSE = ([str(HERE / "target" / "release" / "chirograph"), "browse"] if os.environ.get("CHIROGRAPH_TEST_HELPER")
          else [str(HERE / "chirograph-browse")])


class Hooks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(PATH=os.environ["PATH"], CHIROGRAPH_HOME=tmp.name, CHIROGRAPH_NO_SUMMARY="1",
                        CHIROGRAPH_DROP=tmp.name, CODEX_SESSION_ID="example")

    def send(self, event, **fields):
        payload = dict(session_id="example", cwd=str(self.root), hook_event_name=event, **fields)
        subprocess.run(HOOK + ["--driver", "codex"],
                       input=json.dumps(payload), text=True, env=self.env, check=True)

    def events(self):
        return [json.loads(x) for x in (self.root / "events.jsonl").read_text().splitlines()]

    def test_status_follows_log(self):
        self.send("UserPromptSubmit", prompt="first")
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            list(pool.map(self.send, ["Stop", "PostToolUse", "PermissionRequest"] * 6))
        events = self.events()
        self.assertEqual(len(events), 19)
        status = json.loads((self.root / "status/example.json").read_text())
        self.assertEqual(status["reason"], events[-1]["state"]["reason"])
        self.assertEqual(status["title"], "first")

    def test_summary_outlives_the_next_event(self):
        self.send("UserPromptSubmit", prompt="first")
        self.send("Stop")
        path = self.root / "status/example.json"
        st = json.loads(path.read_text())
        summary = dict(topic="Hook fix", summary="Fixed it", next="done", summary_for=st["since"],
                       summary_at="2026-12-29T00:00:00Z", summary_by="codex")
        path.write_text(json.dumps({**st, **summary}))  # as the summariser writes it, under the same lock
        self.send("UserPromptSubmit", prompt="next")
        st = json.loads(path.read_text())
        self.assertEqual({k: st.get(k) for k in summary}, summary)

    def test_redaction(self):
        marker = "sk-" + "Y" * 20
        self.send("UserPromptSubmit", prompt=marker)
        self.send("PreToolUse", tool_name="shell", tool_input=dict(
            command="x" * 190 + marker, description=marker))
        for path in [self.root / "events.jsonl", self.root / "status/example.json"]:
            self.assertNotIn("YYY", path.read_text())

    def test_ooda_identifies_session_and_relative_edits(self):
        patch = "*** Begin Patch\n*** Update File: one\n*** Add File: two\n*** End Patch"
        self.send("PostToolUse", tool_name="apply_patch", tool_input=dict(command=patch))
        event, = self.events()
        self.assertEqual(event["detail"]["paths"], ["one", "two"])
        event["session_id"] = "other"
        with (self.root / "events.jsonl").open("a") as log:
            print(json.dumps(event), file=log)
        result = subprocess.check_output([HERE / "target" / "release" / "chirograph", "ooda"],
                                         cwd=self.root, env=self.env, text=True)
        self.assertIn("Session example", result)
        self.assertIn("AND another", result)
        self.assertIn("two", result)
        self.assertTrue((self.root / "ooda/example.json").exists())

    def test_concurrent_requests(self):
        def send(name):
            path = self.root / name
            path.touch()
            subprocess.run([HERE / "chirograph-open", path], env=self.env, check=True,
                           stdout=subprocess.DEVNULL)
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            list(pool.map(send, ["first", "second"]))
        requests = [json.loads(p.read_text()) for p in self.root.glob("open-request-*.json")]
        self.assertEqual({Path(r["path"]).name for r in requests}, {"first", "second"})
        self.assertTrue(all(r["sids"] == ["example"] for r in requests))

    def test_antigravity_payloads(self):
        # Shapes recorded from agy 1.6.4 on 28 Dec 2026: camelCase fields, the event name in hookEventName, a
        # failed tool marked by a non-empty `error` on PostToolUse, and PreInvocation before every model call.
        def send(event, **fields):
            payload = dict(conversationId="ag", cwd=str(self.root), hookEventName=event, lastUserInput="fix it", **fields)
            return subprocess.run(HOOK + ["--driver", "antigravity"],
                                  input=json.dumps(payload), text=True, env=dict(self.env, TERM_PROGRAM="Chirograph"),
                                  check=True, capture_output=True).stdout
        read = dict(toolCall=dict(name="read_file", args=dict(Path=str(self.root / "a.txt"))))
        out = send("SessionStart")
        self.assertIn("Chirograph", json.loads(out)["injectSteps"][0]["systemMessage"]["systemMessage"])
        send("PreInvocation", invocationNum=0)
        send("PreInvocation", invocationNum=1)
        send("PostToolUse", error="", **read)
        send("PostToolUse", error="file does not exist", **read)
        send("PostToolUse", error="", toolCall=dict(name="run_command", args=dict(CommandLine="ls x", toolSummary="List")))
        send("Stop", terminationReason="USER_CANCELED")
        send("Stop", terminationReason="NO_TOOL_CALL")
        types = [e["type"] for e in self.events()]
        self.assertEqual(types, ["session_start", "prompt", None, "tool:post", "tool:failed", "tool:post", "interrupt", "turn_end"])
        events = self.events()
        self.assertEqual(events[3]["detail"]["op"], "read")
        self.assertEqual(events[5]["detail"]["command"], "ls x")
        self.assertTrue(all(e["agent"] == "antigravity" and e["session_id"] == "ag" for e in events))

    def test_open_reports_what_happened(self):
        project = self.root / "proj"
        project.mkdir()
        (self.root / "projects.json").write_text(json.dumps([{"name": "proj", "path": str(project.resolve())}]))
        outside, inside = self.root / "outside.html", project / "inside.html"
        outside.touch(); inside.touch()
        run = lambda p: subprocess.run([HERE / "chirograph-open", p], env=self.env, capture_output=True, text=True)
        # Outside every project, and so is the caller: refused before any request is sent.
        r = run(outside)
        self.assertEqual(r.returncode, 3)
        self.assertIn("outside Chirograph's project folders", r.stderr)
        self.assertEqual(list(self.root.glob("open-request-*.json")), [])

        # Outside every project, called from inside one: copied into its .chirograph/ (git-ignored when created
        # here), a different file of the same name never overwritten, and the copy is what gets requested.
        outside.write_text("one")
        r = subprocess.run([HERE / "chirograph-open", outside], env=self.env, capture_output=True, text=True, cwd=project)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((project / ".chirograph/outside.html").read_text(), "one")
        self.assertEqual((project / ".chirograph/.gitignore").read_text(), "*\n")
        req, = self.root.glob("open-request-*.json")
        self.assertEqual(json.loads(req.read_text())["path"], str((project / ".chirograph/outside.html").resolve()))
        req.unlink()
        outside.write_text("two")
        subprocess.run([HERE / "chirograph-open", outside], env=self.env, capture_output=True, cwd=project)
        self.assertEqual((project / ".chirograph/outside-2.html").read_text(), "two")
        self.assertEqual((project / ".chirograph/outside.html").read_text(), "one")
        for req in self.root.glob("open-request-*.json"): req.unlink()

        # The app answers: the script reports where the file went.
        def app(answer):
            for _ in range(50):
                reqs = list(self.root.glob("open-request-*.json"))
                if reqs:
                    token = json.loads(reqs[0].read_text())["reply"]
                    reqs[0].unlink()
                    (self.root / f"reply-{token}.json").write_text(json.dumps(answer))
                    return
                time.sleep(0.05)
        for answer, code, text in [({"where": "beside"}, 0, "beside this session"),
                                   ({"where": "refused", "reason": "nope"}, 3, "refused it (nope)")]:
            with concurrent.futures.ThreadPoolExecutor(1) as pool:
                pool.submit(app, answer)
                r = run(inside)
            self.assertEqual(r.returncode, code)
            self.assertIn(text, r.stdout + r.stderr)

        # No app answering: never claims the file is shown.
        r = run(inside)
        self.assertEqual(r.returncode, 0)
        self.assertIn("didn't confirm", r.stdout)
        self.assertNotIn("Shown", r.stdout)

    def test_ruling_gate(self):
        import importlib.machinery, importlib.util
        loader = importlib.machinery.SourceFileLoader("ruling_gate", str(HERE / "ruling-gate"))
        spec = importlib.util.spec_from_loader("ruling_gate", loader)
        gate = importlib.util.module_from_spec(spec); loader.exec_module(gate)
        decisions = ("## D-001 · 2026-12-01 · in force\nRuled: AGENTS.md gains a rule.\n\n"
                     "## D-002 · 2026-12-02 · in force\nRuled: something else.\n\n"
                     "## D-003 · 2026-12-03 · superseded by D-004\nRuled: AGENTS.md loses a rule.\n")
        self.assertIsNone(gate.verdict("Change\n\nImplements: D-001\n", decisions))
        self.assertIn("no `Implements", gate.verdict("Change AGENTS.md\n", decisions))
        self.assertIn("D-002", gate.verdict("x\n\nImplements: D-002\n", decisions))      # doesn't mention AGENTS.md
        self.assertIn("D-003", gate.verdict("x\n\nImplements: D-003\n", decisions))      # not in force
        self.assertIn("D-009", gate.verdict("x\n\nImplements: D-009\n", decisions))      # doesn't exist
        self.assertIsNone(gate.verdict("x\n\nImplements: D-001\n", decisions, "2026-12-01"))   # same day: allowed
        self.assertIn("D-001", gate.verdict("x\n\nImplements: D-001\n", decisions, "2026-12-05"))  # older than the file

    def test_run_reports_what_happened(self):
        env = dict(self.env, TERM_PROGRAM="Chirograph")
        def app(answer):
            for _ in range(50):
                reqs = list(self.root.glob("run-request-*.json"))
                if reqs:
                    body = json.loads(reqs[0].read_text()); reqs[0].unlink()
                    self.assertEqual(body["cmd"], "agy login")
                    (self.root / f"reply-{body['reply']}.json").write_text(json.dumps(answer))
                    return
                time.sleep(0.05)
        for answer, code, text in [({"where": "beside"}, 0, "beside this session"),
                                   ({"where": "refused", "reason": "no project"}, 3, "refused it (no project)")]:
            with concurrent.futures.ThreadPoolExecutor(1) as pool:
                pool.submit(app, answer)
                r = subprocess.run([HERE / "chirograph-run", "agy login"], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, code)
            self.assertIn(text, r.stdout + r.stderr)

    def test_install_touches_only_its_own_entries(self):
        import importlib.machinery, importlib.util
        loader = importlib.machinery.SourceFileLoader("installer", str(HERE / "install"))
        spec = importlib.util.spec_from_loader("installer", loader)
        inst = importlib.util.module_from_spec(spec); loader.exec_module(inst)
        theirs = {"matcher": "mcp__x", "hooks": [{"type": "command", "command": "node review.js"}]}
        stale = {"matcher": "*", "hooks": [{"type": "command", "command": "/old/place/chirograph-hook --driver claude"}]}
        current = {"model": "x", "hooks": {"PreToolUse": [theirs, stale], "Obsolete": [stale]}}
        nested = {"format": "nested", "events": ["PreToolUse", "Stop"], "matcher": {"PreToolUse": "*"}, "timeout": 5}
        want = inst.desired("claude", nested, current)
        self.assertEqual(want["model"], "x")
        self.assertEqual(want["hooks"]["PreToolUse"][0], theirs)
        self.assertEqual(want["hooks"]["PreToolUse"][1]["hooks"][0]["command"], f"{inst.HERE}/chirograph-hook --driver claude")
        self.assertNotIn("Obsolete", want["hooks"])
        self.assertEqual(inst.desired("claude", nested, want), want)          # running it twice changes nothing
        named = {"format": "named", "name": "chirograph", "events": ["Stop", "PreToolUse"], "matcher": {"PreToolUse": ".*"}}
        got = inst.desired("antigravity", named, {"other": {"enabled": True}})
        self.assertEqual(got["other"], {"enabled": True})
        self.assertEqual(got["chirograph"]["PreToolUse"][0]["matcher"], ".*")
        self.assertNotIn("timeout", got["chirograph"]["Stop"][0])

    def test_browse_reports_what_happened(self):
        # Non-http(s) URLs are refused locally before sending any request.
        r = subprocess.run(BROWSE + ["file:///tmp/x.command"], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertEqual(list(self.root.glob("browse-request-*.json")), [])

        def app(answer):
            for _ in range(50):
                reqs = list(self.root.glob("browse-request-*.json"))
                if reqs:
                    body = json.loads(reqs[0].read_text()); reqs[0].unlink()
                    self.assertEqual(body["url"], "https://example.com")
                    (self.root / f"reply-{body['reply']}.json").write_text(json.dumps(answer))
                    return
                time.sleep(0.05)
        for answer, code, text in [({"where": "docked"}, 0, "docked beside Chirograph"),
                                   ({"where": "refused", "reason": "exit Full Screen"}, 3, "refused it (exit Full Screen)")]:
            with concurrent.futures.ThreadPoolExecutor(1) as pool:
                pool.submit(app, answer)
                r = subprocess.run(BROWSE + ["https://example.com"], env=self.env, capture_output=True, text=True)
            self.assertEqual(r.returncode, code)
            self.assertIn(text, r.stdout + r.stderr)
