"""Compare the shadow run of the compiled hook with the Python hook on real sessions (D-052, phase 1 test).

  python3 -B hooks/shadow_compare.py

The shadow hook entries (added beside the Python ones for Claude, Grok and Antigravity on 28 Dec) write to
~/.chirograph-shadow; ~/.chirograph-shadow.start holds when they began. Compares every event both logged since then
(times ignored), and the status files of sessions that started after it (older sessions have history the shadow never
saw). Read-only.
"""
import json, os, re, sys
from collections import Counter
from pathlib import Path

HOME = Path(os.path.expanduser("~"))
MAIN, SHADOW = HOME / ".chirograph", HOME / ".chirograph-shadow"
START = (HOME / ".chirograph-shadow.start").read_text().strip()
AGENTS = {"claude", "grok", "antigravity"}
TS = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ")


def events(home):
    out = []
    for line in (home / "events.jsonl").read_text().splitlines():
        try: e = json.loads(line)
        except ValueError: continue
        # StatusLine events come from antigravity-statusline.sh, which runs only the Python hook.
        if e.get("ts", "") >= START and e.get("agent") in AGENTS and e.get("event") != "StatusLine":
            out.append(e)
    return out


def key(e):
    return TS.sub("T", json.dumps({k: v for k, v in e.items() if k != "ts"}, sort_keys=True))


main, shadow = events(MAIN), events(SHADOW)
# The shadow began mid-stream: compare from the first event both have.
first = min((e["ts"] for e in shadow), default=START)
main = [e for e in main if e["ts"] >= first]
cm, cs = Counter(map(key, main)), Counter(map(key, shadow))
only_main, only_shadow = cm - cs, cs - cm
print(f"since {first}: {len(main)} events from the Python hook, {len(shadow)} from the helper; "
      f"{sum(only_main.values())} only in Python, {sum(only_shadow.values())} only in the helper")
for k in list(only_main)[:3]: print("  only Python:", k[:300])
for k in list(only_shadow)[:3]: print("  only helper:", k[:300])

started = {e["session_id"] for e in shadow if e.get("type") == "session_start"}
bad = []
fed = {json.loads(l)["session_id"] for l in (MAIN / "events.jsonl").read_text().splitlines() if '"event":"StatusLine"' in l}
for sid in sorted(started - fed):
    a, b = MAIN / "status" / f"{sid}.json", SHADOW / "status" / f"{sid}.json"
    if not (a.exists() and b.exists()): continue
    norm = lambda p: {k: v for k, v in json.loads(TS.sub("T", p.read_text())).items() if k not in ("summary", "summary_for", "topic", "next", "cc_status", "cc_name")}
    if norm(a) != norm(b): bad.append(sid)
print(f"status files of {len(started)} sessions started since: {len(bad)} differ")
for sid in bad[:3]: print("  differs:", sid)
sys.exit(1 if only_main or only_shadow or bad else 0)
