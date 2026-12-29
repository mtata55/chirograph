#!/usr/bin/python3 -I
"""Re-run the turn-summary eval (D-049, principle 2): summarise each labelled session again, without writing its
status, and show the new summary beside the labelled one. `next` is checked mechanically against its label; topic
and summary are for a person to judge. Labels live in the user's home (<home>/summary-eval.json): they describe
their sessions. A session that has moved on since it was labelled is summarised as it is now, and marked so."""
import concurrent.futures, json, os, subprocess

HERE = os.path.dirname(os.path.realpath(__file__))
HELPER = os.path.join(HERE, "target", "release", "chirograph")
HOME = os.environ.get("CHIROGRAPH_HOME") or os.path.expanduser("~/.chirograph")


def one(row):
    """The helper's summary of this session as it is now (--dry: nothing logged or written)."""
    st = json.load(open(os.path.join(HOME, "status", row["session_id"] + ".json")))
    r = subprocess.run([HELPER, "summarise", row["session_id"], "--dry"], capture_output=True, text=True, timeout=200)
    try: rec = json.loads(r.stdout)
    except ValueError: return row, None, (r.stdout or r.stderr or "no output")[:120]
    if not rec.get("ok"): return row, None, rec.get("error", "failed")
    return row, {"topic": rec["topic"], "summary": rec["summary"], "next": rec["next"],
                 "moved_on": st.get("since") != st.get("summary_for")}, None


def main():
    rows = json.load(open(os.path.join(HOME, "summary-eval.json")))["rows"]
    checked = agree = 0
    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        for row, new, err in pool.map(one, rows):
            sid = row["session_id"][:8]
            if err:
                print(f"{sid}  error: {err}\n"); continue
            mark = ""
            if row["expected_next"]:
                checked += 1; agree += new["next"] == row["expected_next"]
                mark = "ok" if new["next"] == row["expected_next"] else f"WRONG, want {row['expected_next']}"
            print(f"{sid}  {'(moved on) ' if new['moved_on'] else ''}{'' if row['right'] else 'was wrong: ' + row['note']}")
            print(f"   was  {row['was']['topic']} | {row['was']['summary']}")
            print(f"   now  {new['topic']} | {new['summary']} | {new['next']} {mark}\n")
    print(f"next: {agree}/{checked} match their labels")


if __name__ == "__main__":
    main()
