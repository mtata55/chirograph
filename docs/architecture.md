# Chirograph: architecture

The design as it stands. The reasoning behind each part was settled one ruling at a time; the maintainer keeps those rulings privately (D-041), and their D-numbers are cited here so the history can be traced on the maintainer's machine. This file is the part a reader of the code needs.

## What it is
A Mac desktop app (Tauri 2) that hosts real coding-agent sessions, such as Claude Code, Codex and Grok Build, in tabs, and tells you which of them needs you. It doesn't replace the agents or their terminals. It routes your attention between them.

## The pieces
- **`app/`:** the app. A Rust side (`src-tauri/src/main.rs`) owns ptys, tmux, file reads and the session list; the page (`src/main.js`, `index.html`) renders tabs, the rail, terminals (xterm.js) and the file viewer.
- **`hooks/`:** the compiled helper `chirograph` (`hooks/src`, D-052/D-058), the one program agents run: `hook --driver <name>` for every agent's hooks, `statusline`, `summarise` (turn summaries and group suggestions, each agent asked tool-free), `ooda`, `open`, `run`, `browse` and `install`. It needs no Python, jq, git or Homebrew. The app ships it and installs it to `~/.chirograph/bin/chirograph` with the drivers and commands at every launch, then runs `install --write` for each agent this Mac has. `drift.py`, `wb.py`, `ruling-gate` and the tests are the maintainer's tools, in Python; the Python hook and installer and the bash scripts were deleted (D-060).
- **`drivers/`:** one file per agent, translating its hooks into the event model. Adding an agent is adding a file here.
- **`docs/agent-drivers.md`:** the driver model in full, including what each supported agent's hooks really send.
- **The Chirograph home, `~/.chirograph`:** everything about the user. Projects and areas, the event log and status files, open loops, checks for the user's own folders. Never in this repo (D-041).

## Session state comes from hooks, through drivers (D-019, D-020)
- Every agent reports through its own documented hooks. Its driver (`drivers/<agent>.json`) maps the agent's events and fields onto one agent-neutral event model: session_start, prompt, tool (pre, post, failed), permission, turn_end, interrupt, session_end, context.
- The core reads only that model. If adding an agent needs a core change, the interface is wrong. Drivers come in three tiers: shell hooks, an in-process plugin, or none, with a terminal observer as the floor under all of them. Anything the observer infers is labelled estimated until an eval earns it trust.
- The hook writes two things: an append-only `events.jsonl` and one status file per session (who has the move, since when, what it waits on). It never blocks an agent and always exits 0.
- **Never parse an agent's transcripts.** Agent-private files, such as Claude's per-process session files, are for discovering sessions and cross-checking only. Where hooks and those files disagree, the app shows the disagreement instead of resolving it.
- **What gets logged (D-014):** file paths, URLs and the first 200 characters of commands, with tokens, passwords and keys redacted before anything is written. Never tool output or file contents. For a tool a driver can't describe yet, only the input's field names and types (D-028).

## Two layers of "your move"
- A finished turn is quiet. An alarm (a permission prompt, a question, a decision requested, work touching money, data or the outside world) is the only thing that earns attention. Alarms are classified mechanically from the event, never by asking the agent.
- The app orders everything by facts (age, whose move, how long it has been stopped), never by an agent's opinion of importance.

## Sessions outlive the app (D-029)
- Agent sessions run in tmux on a private server (`tmux -L chirograph`). The app's terminals are viewers attached to them, so quitting or restarting the app never ends an agent. On launch it re-attaches.
- Sessions are matched to panes by the agent's pid where its hooks run inside its own process (Claude), and otherwise by the terminal observer, which looks for the pane where Enter was pressed just before the session started (Codex, Grok).

## Tabs, rail and health (D-004, D-006, D-008, D-010)
- A tab is a project, not a session. Sessions open inside it.
- Health is time since you last touched a session (by your prompt, not the agent's activity): green under 72 hours, amber up to 14 days, red beyond.
- Tabs group on the slow clock: Active (touched in 72 hours, an agent working or stopped on you) and Idle (collapsed into one chip). Marks on a tab show the fast clock.
- Closing a tab archives it. Its waiting items stay in Your move and its sessions keep running.

## The Overview (D-030 to D-033)
- A separate page for the slow questions: is each area of the user's life or work held, and is each project moving. Each project carries an area and a mode (compound or maintain); each area has a floor, and a broken floor is the Overview's only alarm. An area with no data shows "not measured", never zero.

## Files and terminals beside a session (D-025, D-026, D-034)
- The file viewer is read-only and confined to configured project folders, with tests that keep it so. An agent shows a file with `chirograph open`; it opens beside the session that asked.
- Plain terminals live in the side panel beside a session, never as sessions in the rail. An agent can type a one-line command into one with `chirograph run`; it never presses Enter.

## Re-grounding and drift (D-016, D-017, D-036 to D-039)
- `/ooda` prints mechanical facts since a session last ran it: git, ruling and state files, other sessions, and each project's own read-only external checks (`<repo>/.chirograph/ooda`).
- `drift.py` checks a project's context files against each other, git and the code. It runs as a commit-time gate; "fix" findings block, "review" findings don't.

## Principles that decide close calls
1. Two layers of "your move": only alarms earn attention.
2. Test a verifier before trusting it: every signal the app shows gets an eval with known answers, re-run because verifiers decay.
3. Clear continuously and expect decay: stale work drops to a dormant list instead of staying red forever.
4. Reversibility × materiality routes everything: irreversible and material is the user's call; prefer making actions reversible (drafts, staging, checkpoints) to adding review.
