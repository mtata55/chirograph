"""Grok and Antigravity: a permission prompt and an interrupt reach the status file as the user's move."""
import importlib.machinery, importlib.util, json, os, subprocess, sys, tempfile, time, unittest
from pathlib import Path

HOOKS = Path(__file__).resolve().parent
HELPER = HOOKS / "target" / "release" / "chirograph"
# The hook under test: the Python script, or the compiled helper with CHIROGRAPH_TEST_HELPER=1 (D-052). Antigravity's
# status line is the helper's in both cases: it has no script version (D-054).
HOOK = ([str(HELPER), "hook"] if os.environ.get("CHIROGRAPH_TEST_HELPER") else [sys.executable, str(HOOKS / "chirograph-hook")])
SID = "00000000-0000-4000-8000-000000000001"


class Waiting(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.env = {k: v for k, v in os.environ.items() if k not in ("GROK_HOOK_EVENT", "CHIROGRAPH_SUMMARY")}
        self.env.update(CHIROGRAPH_HOME=str(self.home), CHIROGRAPH_NO_SUMMARY="1")

    def tearDown(self):
        self.tmp.cleanup()

    def hook(self, driver, **payload):
        subprocess.run([*HOOK, "--driver", driver], input=json.dumps(payload), text=True,
                       env=self.env, check=True, capture_output=True)

    def move(self):
        s = json.loads((self.home / "status" / f"{SID}.json").read_text())
        return s["who"], s["reason"]

    def until(self, want, secs=6):
        end = time.time() + secs
        while time.time() < end and self.move() != want:
            time.sleep(0.1)
        self.assertEqual(self.move(), want)

    def grok(self, event, **kw):
        self.hook("grok", hook_event_name=event, session_id=SID, cwd="/tmp", **kw)

    def test_grok(self):
        self.grok("UserPromptSubmit", prompt="go")
        self.grok("Notification", notificationType="agent_error")
        self.assertEqual(self.move()[0], "agent")
        self.grok("Notification", notificationType="permission_prompt")
        self.assertEqual(self.move(), ("me", "permission"))
        self.grok("PostToolUse", tool_name="run_terminal_command", tool_input={"command": "ls"})
        self.assertEqual(self.move()[0], "agent")
        self.grok("StopCancelled", reason="permission_cancelled")
        self.assertEqual(self.move(), ("me", "interrupt"))

    def agy(self, event, **kw):
        self.hook("antigravity", hookEventName=event, conversationId=SID, cwd="/tmp", **kw)

    def line(self, state, pending=None, then=None):
        p = {"conversation_id": SID, "cwd": "/tmp", "agent_state": state}
        if pending is not None:
            p["tool_confirmation_pending"] = pending
        args = [str(HELPER), "statusline", "--driver", "antigravity"] + (["--then", then] if then else [])
        return subprocess.run(args, input=json.dumps(p), text=True, env=self.env,
                              check=True, capture_output=True, timeout=10).stdout

    def test_antigravity_waiting_then_escape(self):
        self.agy("PreInvocation", invocationNum=0, lastUserInput="go")
        self.line("working")
        self.assertEqual(self.move()[0], "agent")
        self.line("tool_use", True)
        self.until(("me", "permission"))
        self.line("idle")
        self.until(("me", "interrupt"))

    def test_antigravity_approval_hands_the_move_back(self):
        self.agy("PreInvocation", invocationNum=0, lastUserInput="go")
        self.line("tool_use", True)
        self.until(("me", "permission"))
        self.line("tool_use", True)  # a refresh while still waiting changes nothing
        self.assertEqual(self.move(), ("me", "permission"))
        self.line("tool_use", False)  # approved: the command runs, the move is the agent's
        self.assertEqual(self.move(), ("agent", "tool"))
        self.agy("Stop", terminationReason="NO_TOOL_CALL")
        self.assertEqual(self.move(), ("me", "turn_end"))
        self.line("working", False)  # pending clear on a finished turn is not an approval
        self.assertEqual(self.move(), ("me", "turn_end"))

    def test_antigravity_status_line_runs_the_users_own_after_it(self):
        out = self.line("working", then="cat >/dev/null; printf mine")
        self.assertEqual(out, "mine")
        self.assertNotIn("getriff", self.line("working"))

    def test_antigravity_normal_end_is_not_an_interrupt(self):
        self.agy("PreInvocation", invocationNum=0, lastUserInput="go")
        start = time.time()
        self.line("idle")
        self.assertLess(time.time() - start, 1.5, "the status line must not wait for the interrupt check")
        self.agy("Stop", terminationReason="NO_TOOL_CALL")
        time.sleep(3)
        self.assertEqual(self.move(), ("me", "turn_end"))
        self.assertNotIn("StatusLine", (self.home / "events.jsonl").read_text())


def load_installer():
    loader = importlib.machinery.SourceFileLoader("chirograph_install", str(HOOKS / "install"))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class StatusLineInstall(unittest.TestCase):
    """The installer puts Chirograph's status line first and keeps the user's own one after it, in both installers."""
    BASE = "/x/chirograph statusline --driver antigravity"
    CASES = [
        (None, BASE),
        ("", BASE),
        ("/old/drivers/antigravity-statusline.sh", BASE),
        ("/old/chirograph statusline --driver antigravity --then 'my line'", BASE + " --then 'my line'"),
        ("~/bin/my line.sh", BASE + " --then '~/bin/my line.sh'"),
    ]

    def test_python_installer(self):
        mod = load_installer()
        for have, want in self.CASES:
            self.assertEqual(mod.status_line_command(self.BASE, have), want, have)

    def test_quoting_round_trips_through_the_shell(self):
        mod = load_installer()
        for mine in ("echo 'it''s'", 'printf "%s" "a b"', "it's"):
            then = mod.status_line_command("true", mine).split(" --then ", 1)[1]
            out = subprocess.run(["/bin/sh", "-c", f"printf %s {then}"], capture_output=True, text=True).stdout
            self.assertEqual(out, mine)

    def test_helper_installer_writes_the_same(self):
        with tempfile.TemporaryDirectory() as home:
            target = Path(home) / ".gemini" / "antigravity-cli" / "settings.json"
            target.parent.mkdir(parents=True)
            target.write_text(json.dumps({"model": "m", "statusLine": {"type": "command", "command": "it's mine"}}))
            env = {**os.environ, "HOME": home}
            subprocess.run([str(HELPER), "install", "--write"], env=env, capture_output=True, check=True)
            cfg = json.loads(target.read_text())
            self.assertEqual(cfg["model"], "m")
            mod = load_installer()
            base = f"{HELPER.resolve()} statusline --driver antigravity"
            self.assertEqual(cfg["statusLine"]["command"], mod.status_line_command(base, "it's mine"))
            again = subprocess.run([str(HELPER), "install", "--check"], env=env, capture_output=True, text=True)
            self.assertIn("antigravity: ~/.gemini/antigravity-cli/settings.json is up to date", again.stdout)


if __name__ == "__main__":
    unittest.main()
