#!/usr/bin/env python3
"""Mechanical drift checks for a project using the CLAUDE.md / DECISIONS.md / STATE.md structure (D-015).

  drift.py <project-dir> [--json]

Drift here means a mistake the record itself proves: the files contradict each other, git, or the code.
An open question is never drift. Holding a decision open is correct ("Short Distance": note it, pay the
cost of holding it), so nothing here ages, nudges or counts pending items. The one check that touches them
protects the holding: an item that leaves "Waiting on you" without a recorded ruling was dropped, not resolved.

Judgment (does the code still follow D-006? is STATE.md true?) is a separate pass, not this. Read-only: reports findings, changes nothing. Exit code 1 if any finding is
"fix" severity, so it can gate a commit or a scheduled run.
"""
import difflib, json, os, re, subprocess, sys, time
from datetime import datetime, timezone

STATE_CAP = 40
STATE_SECTIONS = ["Position", "Next", "Waiting on you", "Open loops", "Blocked"]
STATUSES = re.compile(r"^(in force|deferred|overturned|superseded by D-\d{3})$")
MONTHS = {m: i for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(), 1)}


def git(root, *args):
    r = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else ""


def home_of(root, name):
    """(git root, path inside it) for a notes file. A project may keep STATE.md, DECISIONS.md and the like
    in a private home and link them in (D-041); their history then lives in the home's repo, not root's."""
    p = os.path.join(root, name)
    if os.path.islink(p):
        real = os.path.realpath(p)
        top = git(os.path.dirname(real), "rev-parse", "--show-toplevel").strip()
        if top:
            return top, os.path.relpath(real, top)
    return root, name


def read(root, name):
    p = os.path.join(root, name)
    return open(p, encoding="utf-8").read() if os.path.exists(p) else None


def check(root):
    f = []   # (severity, check, message)   severity: fix | review | note
    add = lambda sev, chk, msg: f.append({"severity": sev, "check": chk, "message": msg})
    claude, state, decisions, plan, agents = (read(root, n) for n in ("CLAUDE.md", "STATE.md", "DECISIONS.md", "PLAN.md", "AGENTS.md"))
    # D-021: principles live in AGENTS.md when it exists; CLAUDE.md is then import-only.
    principles, pname = (agents, "AGENTS.md") if agents is not None else (claude, "CLAUDE.md")
    in_git = bool(git(root, "rev-parse", "--is-inside-work-tree"))
    st_root, st_rel = home_of(root, "STATE.md")
    dec_root, dec_rel = home_of(root, "DECISIONS.md")
    # D-041: a notes file kept in a private home is linked in. If an edit replaced the link with a plain file,
    # there are now two copies, and the home's one goes stale.
    ignored = git(root, "check-ignore", "STATE.md", "DECISIONS.md", "PLAN.md").split()
    for n in ignored:
        if os.path.exists(os.path.join(root, n)) and not os.path.islink(os.path.join(root, n)):
            add("fix", "notes-link", f"{n} is ignored here but is a plain file, not the link to its private home: two copies now")
    # Notes ignored here and absent: this is a clone without the maintainer's home. Nothing to check against.
    private = {n for n in ignored if not os.path.exists(os.path.join(root, n))}
    if {"STATE.md", "DECISIONS.md"} <= private:
        add("note", "notes-private", "STATE.md and DECISIONS.md are kept in a private home not present here; their checks are skipped")
        return f

    # --- structure present
    for name, txt in (("CLAUDE.md", claude), ("STATE.md", state), ("DECISIONS.md", decisions)):
        if txt is None:
            add("fix", "structure", f"{name} is missing")
    if claude is not None and "@STATE.md" not in claude:
        add("fix", "structure", "CLAUDE.md doesn't import @STATE.md, so sessions start without the current state")
    if agents is not None and claude is not None and "@AGENTS.md" not in claude:
        add("fix", "structure", "AGENTS.md holds the principles but CLAUDE.md doesn't import @AGENTS.md (D-021)")

    # --- STATE.md: size, sections, freshness
    if state is not None:
        n = len(state.rstrip("\n").splitlines())
        if n > STATE_CAP:
            add("fix", "state-size", f"STATE.md is {n} lines (cap {STATE_CAP}); it's accreting history, which belongs in git")
        heads = re.findall(r"^##\s+(.+?)\s*$", state, re.M)
        for s in STATE_SECTIONS:
            if not any(h.lower().startswith(s.lower()) for h in heads):
                add("fix", "state-sections", f"STATE.md has no '## {s}' section")
        m = re.search(r"updated (\d{4}-\d{2}-\d{2})", state)
        if not m:
            add("fix", "state-date", "STATE.md has no 'updated YYYY-MM-DD' in its title line")
        elif in_git:
            stated = m.group(1)
            last_commit = git(root, "log", "-1", "--format=%cs", "--", ".", ":!STATE.md").strip()
            if last_commit and last_commit > stated:
                add("review", "state-stale", f"STATE.md says updated {stated}, but other files were committed on {last_commit}")
            # uncommitted work newer than the state file
            dirty = [l[3:] for l in git(root, "status", "--porcelain").splitlines() if not l[3:].endswith("STATE.md")]
            st_mtime = os.path.getmtime(os.path.join(root, "STATE.md"))
            newer = [p for p in dirty if os.path.exists(os.path.join(root, p)) and os.path.getmtime(os.path.join(root, p)) > st_mtime]
            if newer:
                add("review", "state-stale", f"{len(newer)} changed file(s) are newer than STATE.md: {', '.join(newer[:4])}")

        # held items must not vanish without a ruling: compare "Waiting on you" with the last committed STATE.md
        if in_git:
            prev = git(st_root, "show", f"HEAD:{st_rel}")
            if prev:
                bullets = lambda md: {re.sub(r"\s+", " ", b).strip().lower()[:60]: b.strip() for b in re.findall(r"^- (.+)$", section(md, "Waiting on you"), re.M)}
                before, now = bullets(prev), bullets(state)
                gone = [v for k, v in before.items() if k not in now]
                new_rulings = len(re.findall(r"^## D-\d{3}", decisions or "", re.M)) - len(re.findall(r"^## D-\d{3}", git(dec_root, "show", f"HEAD:{dec_rel}"), re.M))
                if gone and new_rulings <= 0:
                    for v in gone:
                        add("fix", "dropped-hold", f"left 'Waiting on you' with no new ruling in DECISIONS.md: {v[:90]}")
                elif len(gone) > new_rulings:
                    add("review", "dropped-hold", f"{len(gone)} item(s) left 'Waiting on you' but only {new_rulings} ruling(s) were added: check each was decided")

    # --- DECISIONS.md: ids, statuses, supersession, append-only
    ids = []
    if decisions is not None:
        entries = re.findall(r"^## (D-\d{3}) · (\d{4}-\d{2}-\d{2}) · (.+?)\s*$", decisions, re.M)
        ids = [e[0] for e in entries]
        for i, (did, date, status) in enumerate(entries):
            if not STATUSES.match(status):
                add("fix", "decision-status", f"{did} has an unknown status '{status}'")
            exp = f"D-{i + 1:03d}"
            if did != exp:
                add("fix", "decision-ids", f"expected {exp} at position {i + 1}, found {did}")
            sup = re.match(r"superseded by (D-\d{3})", status)
            if sup and sup.group(1) not in ids and sup.group(1) not in [e[0] for e in entries]:
                add("fix", "decision-refs", f"{did} is superseded by {sup.group(1)}, which doesn't exist")
        if len(set(ids)) != len(ids):
            add("fix", "decision-ids", "duplicate decision ids")
        if in_git:
            for c in git(dec_root, "log", "--format=%h", "--", dec_rel).split():
                for ln in git(dec_root, "show", c, "--format=", "-U0", "--", dec_rel).splitlines():
                    if ln.startswith("-") and not ln.startswith("---") and not re.match(r"^-## D-\d{3} · ", ln) and ln.strip() != "-":
                        add("fix", "append-only", f"commit {c} removed or edited a line in DECISIONS.md: {ln[1:80]!r}")
            diff = git(dec_root, "diff", "-U0", "--", dec_rel)
            for ln in diff.splitlines():
                if ln.startswith("-") and not ln.startswith("---") and not re.match(r"^-## D-\d{3} · ", ln) and ln.strip() != "-":
                    add("fix", "append-only", f"uncommitted edit to an existing DECISIONS.md line: {ln[1:80]!r}")

    # --- dangling references: D-NNN mentioned anywhere must exist
    for name, txt in (("CLAUDE.md", claude), ("AGENTS.md", agents), ("STATE.md", state), ("PLAN.md", plan)):
        for ref in sorted(set(re.findall(r"\bD-\d{3}\b", txt or ""))):
            if ref not in ids:
                add("fix", "refs", f"{name} cites {ref}, which isn't in DECISIONS.md")
    if in_git:
        for ref in sorted(set(re.findall(r"Implements: (D-\d{3})", git(root, "log", "--format=%B")))):
            if ref not in ids:
                add("fix", "refs", f"a commit trailer cites {ref}, which isn't in DECISIONS.md")

    # --- paths and commands named in the principles file must exist
    if principles is not None:
        for tok in sorted(set(re.findall(r"`([^`\s]+)`", principles))):
            if "/" in tok and not tok.startswith(("http", "~/.claude", "<", "-")) and "*" not in tok and "<" not in tok:
                p = os.path.expanduser(tok) if tok.startswith("~") else os.path.join(root, tok)
                if not os.path.exists(p):
                    add("review", "principle-paths", f"{pname} names `{tok}`, which doesn't exist")
        scripts = set()
        for dp, dn, fn in os.walk(root):
            dn[:] = [d for d in dn if d not in ("node_modules", "target", ".git", "dist")]
            if "package.json" in fn:
                try: scripts |= set(json.load(open(os.path.join(dp, "package.json"))).get("scripts", {}))
                except Exception: pass
        for s in sorted(set(re.findall(r"npm run ([\w:-]+)", principles))):
            if s not in scripts:
                add("review", "principle-commands", f"{pname} mentions `npm run {s}`, but no package.json defines it")

    # --- duplication: principle text copied into PLAN.md drifts independently
    if principles and plan:
        cs = [s for s in sentences(principles) if len(s) > 60]
        ps = [s for s in sentences(plan) if len(s) > 60]
        dups = []
        for c in cs:
            best = max(ps, key=lambda p: difflib.SequenceMatcher(None, c, p).quick_ratio(), default=None)
            if best and difflib.SequenceMatcher(None, c, best).ratio() > 0.72:
                dups.append(c)
        if dups:
            add("review", "duplication", f"{len(dups)} sentence(s) in {pname} are near-copies in PLAN.md, so two copies will drift. e.g. “{dups[0][:90]}…”")

    return f


def section(md, title):
    m = re.search(rf"^##\s+{re.escape(title)}.*?$(.*?)(?=^##\s|\Z)", md, re.M | re.S)
    return m.group(1) if m else ""


def sentences(md):
    text = re.sub(r"`[^`]*`|\*\*|[#>*_]", " ", md)
    return [re.sub(r"\s+", " ", s).strip() for s in re.split(r"(?<=[.!?])\s+|\n-\s", text) if s.strip()]


if __name__ == "__main__":
    root = os.path.abspath(os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "."))
    findings = check(root)
    if "--json" in sys.argv:
        print(json.dumps({"project": root, "at": int(time.time()), "findings": findings}, indent=1))
    else:
        order = {"fix": 0, "review": 1, "note": 2}
        print(f"drift · {root} · {len(findings)} finding(s)")
        for x in sorted(findings, key=lambda x: order[x["severity"]]):
            print(f"  [{x['severity']:6}] {x['check']:16} {x['message']}")
    sys.exit(1 if any(x["severity"] == "fix" for x in findings) else 0)
