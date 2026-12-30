# Chirograph — principles

> Agents that can't import files: read `STATE.md` before anything else. It's where things stand now.

A desktop shell around real coding-agent sessions that routes your attention across projects. The goal: **maximise the leverage you get from agents while you stay responsible for risk.** Mac only. Works with any coding agent through a driver (D-019): Claude Code, Codex and Grok Build today. A personal tool by Meheryar Tata (the maintainer); not a RippleHire product.

This file changes rarely. The design as it stands is in `docs/architecture.md`. The maintainer's working notes live outside this repo (D-041): where things stand now (`STATE.md`), the rulings (`DECISIONS.md`, append-only: search it, don't load it whole) and the roadmap (`PLAN.md`) are kept in the Chirograph home, `~/.chirograph`, and linked into this folder on the maintainer's Mac. In a clone without them, skip them.

## How this repo's files work
- **Product here, people's data in the home (D-041).** This repo holds only the product: code, hooks, drivers and docs. Anything about a user, including their projects, areas, open loops, checks for their own folders and the maintainer's notes, lives in the Chirograph home (`~/.chirograph`, its own private git repo). Never commit anything personal here. `STATE.md`, `DECISIONS.md`, `PLAN.md` and `PHASE0.md` in this folder are local links to the home, and git ignores them; edit them in place, and never replace a link with a copy.
- **AGENTS.md (this file):** principles, read natively by most agents (D-021). CLAUDE.md only imports this file and STATE.md. Agents may propose changes here, never make them. A change lands only after a ruling in DECISIONS.md cites it.
- **DECISIONS.md:** one entry per ruling, D-NNN. Append-only. Never edit an old entry; supersede it with a new one. Record a ruling only after the maintainer has made it.
- **STATE.md:** rewrite it in full at the end of each work session, 40 lines at most, dated. Its history is git's job, so never add a history section. Only an agent's explicit request adds an item under "Waiting on you", and only the maintainer's ruling removes one.
- Commits that act on a ruling carry a trailer: `Implements: D-NNN`.

## Rules
- Stop at the end of every phase. No next phase without the maintainer's explicit confirmation.
- Each phase ends in a test of an assumption, not a feature checklist.
- Session state comes from each agent's documented hooks, translated by its driver into the agent-neutral event model (D-020), plus our own files. Never parse an agent's transcripts; the one exception is the turn summariser, which reads a transcript's tail as plain text for display only, never for state (D-049). Agent-private files such as `~/.claude/sessions/<pid>.json` are for discovering sessions and cross-checking only. Show disagreements, don't resolve them.
- The core reads only the event model. Anything agent-specific belongs in its driver. If adding an agent needs a core change, the interface is wrong.
- Order what the app shows by facts (age, whose move, stopped time), never by an agent's judgment of importance.

## Design principles (from "Nature Doesn't Read Its Own Code")
1. **Two layers of "your move".** A finished turn is quiet. An alarm is a decision requested, a permission prompt, or work touching money, data or the outside world, and only alarms earn attention. Classify alarms mechanically, never by asking the agent.
2. **Test a verifier before trusting it.** Every signal the app shows is a verifier, so each gets an eval with known answers. Verifiers decay, so re-run the evals.
3. **Clear continuously, and expect decay.** Workstreams hold leases renewed by use. Stale work drops to a dormant list instead of staying red forever.
4. **Reversibility × materiality routes everything.** Irreversible and material is the user's decision. Reversible and material is sampled afterwards. Prefer making actions reversible (drafts, staging, checkpoints) to adding review.

## Working on this codebase
- Layout (D-051): `app/` is the app (Tauri 2 + portable-pty + xterm.js); `hooks/` holds the compiled helper `chirograph` (`hooks/src`, D-060): `hook --driver <name>`, `install` (writes every agent's hook configuration), the status line, `open`, `run` and `browse`; and the maintainer's tools `drift.py` and `wb.py`; `drivers/` holds one file per agent; `commands/` holds the slash commands `install` renders. Data lives in `~/.chirograph`.
- This session may be running inside the app. Never quit or relaunch Chirograph yourself. Build, then ask the user to relaunch.
- Dev mode is `npm run app:dev` in `app/`. UI edits hot-reload; Rust edits need a restart. Agent sessions live in tmux (`tmux -L chirograph`, D-029), so a restart doesn't end them; never kill that tmux server.
- File access in the app is read-only and confined to configured project folders. Keep it that way, and keep the tests in `main.rs` passing (`cargo test`).
- Commit at sensible checkpoints. Never push or change remotes without being asked.

