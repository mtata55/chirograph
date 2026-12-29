<img src="app/src-tauri/icons/source.svg" width="96" alt="Chirograph">

# Chirograph

A Mac app that hosts your coding-agent sessions (Claude Code, Codex, Grok Build, Antigravity `agy`) in tabs, one tab per project, and tells you which of them needs you.

![Chirograph with four demo projects. The api-server tab is paused because Claude is waiting for permission to run a command; landing-page is working; the others are quiet.](docs/screenshot.png)

Agents finish turns all day; most of that needs nothing from you. Chirograph keeps finished turns quiet and raises only what does: a permission prompt, a question, a decision, work that touches money, data or the outside world. Sessions live in tmux, so they outlive the app.

**Status:** a working spike and the maintainer's daily driver, not a packaged release. Mac only. Expect sharp edges.

## What you get
- **Tabs that sort themselves.** Projects you're working in come first. A pause mark shows an agent stopped on you, and for how long. Work you haven't touched in days turns amber, then red.
- **Your move (⌘1).** Every session waiting on you, across all projects, longest wait first.
- **Overview (⌘0).** Each project's last commit, uncommitted work and how fresh its notes are, ordered by how long since anything really moved.
- **Workstreams.** Group a project's sessions by the piece of work they belong to; a fresh session can continue one without losing its history.
- **Beside each session:** a read-only file viewer (agents can open a file next to you with `chirograph-open`), terminals that start in the session's folder, and commands an agent types for you to check and run yourself (`chirograph-run`).
- **`/ooda`**, a slash command that has an agent stop, re-read where the project stands and list the decisions waiting on you.

## How it works
- Each agent's own hooks report what it's doing. A small driver file per agent (`drivers/`) translates them into one agent-neutral event model, so adding an agent is a driver, not a rewrite. See [docs/agent-drivers.md](docs/agent-drivers.md).
- The design and the principles behind it: [docs/architecture.md](docs/architecture.md).
- Your data (projects, areas, the event log, notes) lives in `~/.chirograph`, never in this repo.

## Run it
Needs macOS, [Rust](https://rustup.rs), Node 20+, Python 3.9+ and tmux (`brew install tmux`).

```sh
(cd hooks && cargo build --release)   # the small helper some agents need (Antigravity's status line)
hooks/install                         # shows what it would add to each agent's hook configuration
hooks/install --write                 # adds it (backing up each file it changes)
cd app
npm install
npm run app:dev
```

`hooks/install` sets up every agent that has a driver in `drivers/`: Claude Code, Codex, Grok Build and Antigravity CLI (`agy`). It only adds or replaces Chirograph's own entries and leaves the rest of each file alone. If you already have a status line, it keeps it and runs it after Chirograph's. Run it again after moving the repository. Add projects from the Chirograph menu (the nib, top left) or the "+" in the tab strip.

## Licence
MIT. Agent icons are from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT); see `drivers/icons/NOTICE.md`.
