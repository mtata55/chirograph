import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


class Hooks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(PATH=os.environ["PATH"], CHIROGRAPH_HOME=tmp.name, CHIROGRAPH_NO_SUMMARY="1",
                        CHIROGRAPH_DROP=tmp.name, CODEX_SESSION_ID="example")

    def send(self, event, **fields):
        payload = dict(session_id="example", cwd=str(self.root), hook_event_name=event, **fields)
        subprocess.run([sys.executable, HERE / "chirograph-hook", "--driver", "codex"],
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
        result = subprocess.check_output([sys.executable, HERE / "chirograph-ooda"],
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
