"""Grok and Antigravity: a permission prompt and an interrupt reach the status file as the user's move."""
import json, os, subprocess, tempfile, time, unittest
from pathlib import Path

HOOKS = Path(__file__).resolve().parent
DRIVERS = HOOKS.parent / "drivers"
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
        subprocess.run([str(HOOKS / "chirograph-hook"), "--driver", driver], input=json.dumps(payload), text=True,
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

    def line(self, state, pending=None):
        p = {"conversation_id": SID, "cwd": "/tmp", "agent_state": state}
        if pending is not None:
            p["tool_confirmation_pending"] = pending
        subprocess.run([str(DRIVERS / "antigravity-statusline.sh")], input=json.dumps(p), text=True, env=self.env,
                       check=True, capture_output=True, timeout=10)

    def test_antigravity_waiting_then_escape(self):
        self.agy("PreInvocation", invocationNum=0, lastUserInput="go")
        self.line("working")
        self.assertEqual(self.move()[0], "agent")
        self.line("tool_use", True)
        self.until(("me", "permission"))
        self.line("idle")
        self.until(("me", "interrupt"))

    def test_antigravity_normal_end_is_not_an_interrupt(self):
        self.agy("PreInvocation", invocationNum=0, lastUserInput="go")
        start = time.time()
        self.line("idle")
        self.assertLess(time.time() - start, 1.5, "the status line must not wait for the interrupt check")
        self.agy("Stop", terminationReason="NO_TOOL_CALL")
        time.sleep(3)
        self.assertEqual(self.move(), ("me", "turn_end"))
        self.assertNotIn("StatusLine", (self.home / "events.jsonl").read_text())


if __name__ == "__main__":
    unittest.main()
