# Chirograph

A Mac app that hosts your coding-agent sessions (Claude Code, Codex, Grok Build) in tabs, one tab per project, and tells you which of them needs you.

Agents finish turns all day; most of that needs nothing from you. Chirograph keeps finished turns quiet and raises only what does: a permission prompt, a question, a decision, work that touches money, data or the outside world. Sessions live in tmux, so they outlive the app.

**Status:** a working spike and the maintainer's daily driver, not a packaged release. Mac only. Expect sharp edges.

## How it works
- Each agent's own hooks report what it's doing. A small driver file per agent (`spikes/hooks/drivers/`) translates them into one agent-neutral event model, so adding an agent is a driver, not a rewrite. See [docs/agent-drivers.md](docs/agent-drivers.md).
- The design and the principles behind it: [docs/architecture.md](docs/architecture.md).
- Your data (projects, areas, the event log, notes) lives in `~/.chirograph`, never in this repo.

## Run it
Needs macOS, [Rust](https://rustup.rs), Node 20+, Python 3.9+ and tmux (`brew install tmux`).

```sh
cd spikes/terminal
npm install
npm run app:dev
```

Then point each agent's hooks at `spikes/hooks/chirograph-hook --driver <agent>`, for the events listed in its driver file: `~/.claude/settings.json` for Claude Code, `~/.codex/hooks.json` for Codex, `~/.grok/hooks/` for Grok Build. Add projects from the Chirograph menu (the nib, top left) or the "+" in the tab strip.

## Licence
MIT. Agent icons are from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT); see `spikes/hooks/drivers/icons/NOTICE.md`.
