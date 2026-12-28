"""Equivalence of the compiled helper's hook with the Python hook (D-052, phase 1).

  python3 -B hooks/test_equivalence.py [N]      replay the last N logged events (default: all) through both

Rebuilds a native payload for each event in ~/.chirograph/events.jsonl by reversing its driver's field map, feeds
the same sequence to `chirograph-hook` and to `chirograph hook`, each writing to its own temporary home, then compares
the two event logs and every status file, with timestamps normalised. Read-only for the real home.
"""
import json, os, re, subprocess, sys, tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
DRIVERS = HERE.parent / "drivers"
PY = [sys.executable, "-I", str(HERE / "chirograph-hook")]
RS = [str(HERE / "target" / "release" / "chirograph"), "hook"]
TS = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ")


def set_path(payload, path, value):
    parts = path.split(".")
    cur = payload
    for i, part in enumerate(parts):
        last = i == len(parts) - 1
        nxt = None if last else ([] if parts[i + 1].isdigit() else {})
        if isinstance(cur, list):
            k = int(part)
            while len(cur) <= k: cur.append(None)
            if last: cur[k] = value
            else:
                if not isinstance(cur[k], (dict, list)): cur[k] = nxt
                cur = cur[k]
        else:
            if last: cur[part] = value
            else:
                if not isinstance(cur.get(part), (dict, list)): cur[part] = nxt
                cur = cur[part]


def payload_for(event, driver):
    hooks = driver.get("hooks", {})
    fields = hooks.get("fields", {})
    p = {}
    set_path(p, hooks.get("event_field", "hook_event_name"), event.get("event"))
    simple = lambda spec: spec if isinstance(spec, str) else spec[0] if isinstance(spec, list) and spec else (spec.get("path") if isinstance(spec, dict) else None)
    for key, value in [("session_id", event.get("session_id")), ("cwd", event.get("cwd"))] + list(event.get("detail", {}).items()):
        if key in ("op", "input_shape", "paths") or value is None or key not in fields:
            continue
        path = simple(fields[key])
        if path:
            set_path(p, path, value)
    return p


def replay(cmd, events, drivers, home):
    env = dict(os.environ, CHIROGRAPH_HOME=str(home), CHIROGRAPH_NO_SUMMARY="1", CHIROGRAPH_DRIVERS=str(DRIVERS))
    env.pop("TERM_PROGRAM", None); env.pop("CHIROGRAPH_SUMMARY", None)
    for d in drivers.values():
        if d.get("hooks", {}).get("hook_env"): env.pop(d["hooks"]["hook_env"], None)
    for e in events:
        subprocess.run(cmd + ["--driver", e["agent"]], input=json.dumps(payload_for(e, drivers[e["agent"]])), text=True,
                       env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else None
    drivers = {p.stem: json.load(open(p)) for p in DRIVERS.glob("*.json")}
    log = Path(os.path.expanduser("~/.chirograph/events.jsonl")).read_text().splitlines()
    events = []
    for line in (log[-n:] if n else log):
        try: e = json.loads(line)
        except ValueError: continue
        if e.get("agent") in drivers and drivers[e["agent"]].get("hooks", {}).get("fields"):
            events.append(e)
    with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
        replay(PY, events, drivers, Path(a)); replay(RS, events, drivers, Path(b))
        norm = lambda t: TS.sub("T", t)
        la, lb = norm((Path(a) / "events.jsonl").read_text()).splitlines(), norm((Path(b) / "events.jsonl").read_text()).splitlines()
        bad = [(i, x, y) for i, (x, y) in enumerate(zip(la, lb)) if x != y]
        sa = {p.name: norm(p.read_text()) for p in (Path(a) / "status").glob("*.json")}
        sb = {p.name: norm(p.read_text()) for p in (Path(b) / "status").glob("*.json")}
        sbad = sorted(k for k in set(sa) | set(sb) if sa.get(k) != sb.get(k))
        print(f"{len(events)} events replayed; log lines {len(la)} vs {len(lb)}; {len(bad)} differ; "
              f"status files {len(sa)} vs {len(sb)}; {len(sbad)} differ")
        for i, x, y in bad[:5]: print(f"  event {i}\n    py: {x[:300]}\n    rs: {y[:300]}")
        for k in sbad[:3]: print(f"  status {k}\n    py: {sa.get(k, '')[:400]}\n    rs: {sb.get(k, '')[:400]}")
        sys.exit(0 if not bad and not sbad and len(la) == len(lb) == len(events) and len(sa) == len(sb) else 1)


if __name__ == "__main__":
    main()
