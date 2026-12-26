#!/usr/bin/env python3
"""Workbench spike 1 companion CLI.

  wb status            table of sessions: whose move, for how long, liveness
  wb watch             same, refreshing every 2s
  wb mark <text>       record ground truth ("api: my move, perm prompt") with a timestamp
  wb report [--since H] transitions per session + suspected misreads, interleaved with marks

Reads ~/.chirograph (or $CHIROGRAPH_HOME). Stdlib only.
"""
import json, os, sys, time
from datetime import datetime, timezone, timedelta
from pathlib import Path

HOME = Path(os.environ.get("CHIROGRAPH_HOME", Path.home() / ".chirograph"))
STATUS, EVENTS, MARKS = HOME / "status", HOME / "events.jsonl", HOME / "marks.jsonl"
STALL_MIN = 10  # agent's move with no events for this long => suspect (interrupt / hang)


def now():
    return datetime.now(timezone.utc)


def parse(ts):
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def age(ts):
    s = int((now() - parse(ts)).total_seconds())
    if s < 60: return f"{s}s"
    if s < 3600: return f"{s//60}m"
    if s < 86400: return f"{s//3600}h{(s%3600)//60:02d}m"
    return f"{s//86400}d{(s%86400)//3600}h"


def load_status():
    out = []
    for f in STATUS.glob("*.json"):
        try: out.append(json.loads(f.read_text()))
        except Exception: pass
    return out


def status(include_ended=False):
    rows = [s for s in load_status() if include_ended or s.get("who") != "ended"]
    order = {"me": 0, "agent": 1, "ended": 2}
    rows.sort(key=lambda s: (order.get(s.get("who"), 3), s.get("since", "")))
    print(f"{'project':<18}{'session':<10}{'move':<8}{'reason':<14}{'for':>8}  {'last event':<20}{'ago':>7}  flag")
    for s in rows:
        flag = ""
        pid = s.get("pid")
        if pid is None:
            flag = "liveness unknown (no pid)"
        else:
            try: os.kill(pid, 0)
            except ProcessLookupError: flag = "DEAD (no SessionEnd — ghost)"
            except PermissionError: pass
        if s.get("who") == "agent" and (now() - parse(s["last_event_at"])) > timedelta(minutes=STALL_MIN):
            flag = "STALL? (interrupt/hang)"
        proj = Path(s.get("cwd") or "?").name
        print(f"{proj[:17]:<18}{s['session_id'][:8]:<10}{s.get('who','?'):<8}{(s.get('reason') or '')[:13]:<14}"
              f"{age(s['since']):>8}  {s.get('last_event',''):<20}{age(s['last_event_at']):>7}  {flag}")
    if not rows: print("(no live sessions)")


def mark(text):
    HOME.mkdir(parents=True, exist_ok=True)
    with MARKS.open("a") as f:
        f.write(json.dumps({"ts": now().strftime("%Y-%m-%dT%H:%M:%SZ"), "mark": text}) + "\n")
    print("marked.")


def report(since_h=24):
    cutoff = now() - timedelta(hours=since_h)
    items = []
    if EVENTS.exists():
        for line in EVENTS.open():
            try: e = json.loads(line)
            except Exception: continue
            if parse(e["ts"]) >= cutoff: items.append(("e", e))
    if MARKS.exists():
        for line in MARKS.open():
            try: m = json.loads(line)
            except Exception: continue
            if parse(m["ts"]) >= cutoff: items.append(("m", m))
    items.sort(key=lambda x: x[1]["ts"])

    # Per-session transition timeline (only state changes) + anomaly detection.
    last = {}       # sid -> (who, reason, ts, event)
    anomalies = []
    counts = {}
    print(f"== timeline, last {since_h}h (state changes + your marks) ==")
    for kind, x in items:
        if kind == "m":
            print(f"{x['ts'][11:19]}  ** MARK: {x['mark']}")
            continue
        sid, ev, st = x.get("session_id") or "?", x["event"], x.get("state")
        counts[ev] = counts.get(ev, 0) + 1
        if ev == "Notification":
            nt = x.get("detail", {}).get("notification_type", "?")
            counts[f"Notification:{nt}"] = counts.get(f"Notification:{nt}", 0) + 1
        prev = last.get(sid)
        # Gap check: agent's move, then silence > STALL_MIN before the next event.
        if prev and prev[0] == "agent":
            gap = (parse(x["ts"]) - parse(prev[2])).total_seconds() / 60
            if gap > STALL_MIN:
                anomalies.append(f"{sid[:8]} {Path(x.get('cwd') or '?').name}: agent's move with {gap:.0f}m silence "
                                 f"({prev[2][11:19]}→{x['ts'][11:19]}, next={ev}) — interrupt/Esc without Stop?")
        # UserPromptSubmit while state is agent's => previous turn never reported Stop (interrupt).
        if ev == "UserPromptSubmit" and prev and prev[0] == "agent":
            anomalies.append(f"{sid[:8]}: prompt submitted while state=agent at {x['ts'][11:19]} — missed Stop (interrupt?)")
        if st:
            if not prev or prev[0] != st["who"]:
                proj = Path(x.get("cwd") or "?").name
                print(f"{x['ts'][11:19]}  {proj[:14]:<15}{sid[:8]}  → {st['who']:<6} ({st['reason']}, via {ev})")
            last[sid] = (st["who"], st["reason"], x["ts"], ev)
        elif prev:
            last[sid] = (prev[0], prev[1], x["ts"], ev)

    print("\n== event counts ==")
    for k in sorted(counts): print(f"  {k:<36}{counts[k]}")
    print("\n== suspected misreads ==")
    for a in anomalies or ["(none detected)"]: print("  " + a)
    print("\nCompare the timeline with your MARKs. Every mismatch is a finding for the Phase 0 verdict.")


def main():
    a = sys.argv[1:]
    cmd = a[0] if a else "status"
    if cmd == "status": status("--all" in a)
    elif cmd == "watch":
        try:
            while True:
                os.system("clear"); print(time.strftime("%H:%M:%S")); status(); time.sleep(2)
        except KeyboardInterrupt: pass
    elif cmd == "mark": mark(" ".join(a[1:]) or "(empty)")
    elif cmd == "report":
        h = int(a[a.index("--since") + 1]) if "--since" in a else 24
        report(h)
    else: print(__doc__)


if __name__ == "__main__":
    main()
