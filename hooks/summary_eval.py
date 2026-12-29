#!/usr/bin/python3 -I
"""Re-run the turn-summary eval (D-049, principle 2): summarise each labelled session again, without writing its
status, and show the new summary beside the labelled one. `next` is checked mechanically against its label; topic
and summary are for a person to judge. Labels live in the user's home (<home>/summary-eval.json): they describe
their sessions. A session that has moved on since it was labelled is summarised as it is now, and marked so."""
import concurrent.futures, importlib.machinery, importlib.util, json, os, sys

HERE = os.path.dirname(os.path.realpath(__file__))
loader = importlib.machinery.SourceFileLoader("summarise", os.path.join(HERE, "chirograph-summarise"))
spec = importlib.util.spec_from_loader(loader.name, loader)
S = importlib.util.module_from_spec(spec); loader.exec_module(S)


def one(row):
    st = json.load(open(os.path.join(S.HOME, "status", row["session_id"] + ".json")))
    user, agent = S.tail(st["transcript_path"])
    try:
        topic, summary, nxt = S.ask(st.get("agent") or "claude", S.build_prompt(st, user, agent))
    except Exception as e:
        return row, None, str(e)[:120]
    return row, {"topic": topic, "summary": summary, "next": nxt, "moved_on": st.get("since") != st.get("summary_for")}, None


def main():
    rows = json.load(open(os.path.join(S.HOME, "summary-eval.json")))["rows"]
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
