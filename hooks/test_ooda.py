"""The helper's /ooda facts (D-058): a repo's own check runs only once approved as it is."""
import json, os, subprocess, tempfile, unittest
from pathlib import Path

HELPER = Path(__file__).resolve().parent / "target" / "release" / "chirograph"


class RepoCheckGate(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name).resolve()
        self.home, self.repo = t / "home", t / "repo"
        (self.home / "status").mkdir(parents=True)
        (self.repo / ".chirograph").mkdir(parents=True)
        (self.home / "projects.json").write_text(json.dumps([{"name": "p", "path": str(self.repo)}]))
        self.check = self.repo / ".chirograph" / "ooda"
        self.write_check("echo CHECK-RAN")
        self.env = {**os.environ, "CHIROGRAPH_HOME": str(self.home)}

    def tearDown(self):
        self.tmp.cleanup()

    def write_check(self, body):
        self.check.write_text(f"#!/bin/sh\n{body}\n")
        self.check.chmod(0o755)

    def ooda(self, *args):
        return subprocess.run([str(HELPER), "ooda", *args], cwd=self.repo, env=self.env, capture_output=True, text=True, check=True).stdout

    def test_new_approved_changed(self):
        out = self.ooda("--no-mark")
        self.assertIn("NOT RUN", out)
        self.assertNotIn("CHECK-RAN", out)
        self.ooda("--trust", str(self.check))
        self.assertIn("CHECK-RAN", self.ooda("--no-mark"))
        self.write_check("echo CHANGED")
        out = self.ooda("--no-mark")
        self.assertIn("NOT RUN", out)
        self.assertNotIn("CHANGED", out)

    def test_the_users_own_check_always_runs(self):
        self.check.unlink()
        own = self.home / "ooda-checks" / "p"
        own.parent.mkdir()
        own.write_text("#!/bin/sh\necho MINE-RAN\n")
        own.chmod(0o755)
        self.assertIn("MINE-RAN", self.ooda("--no-mark"))


if __name__ == "__main__":
    unittest.main()
