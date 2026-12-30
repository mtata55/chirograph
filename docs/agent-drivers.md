# Proposal: model-agnostic Chirograph through agent drivers

Status: **accepted 16 Dec 2026** as D-019 to D-023. Aider is out of scope (D-023); its column below is kept as a research record only.

Goal (16 Dec): run other agents as full sessions in tabs, and get second opinions from other model families. Model changes should be mostly hot-swappable: adding one means *a new driver file plus a translation layer for that agent's hooks*, with no change to Chirograph's core.

## The finding that shapes this

The agent CLIs are converging on Claude Code's hook model. Research checked 16 Dec against official docs and source; confidence is high unless marked.

| Signal | Claude Code | Codex CLI (0.178; 0.163 installed) | Gemini CLI (0.74) | OpenCode (2.5) | Aider (0.86, unmaintained since Aug 2025) |
|---|---|---|---|---|---|
| How it reports events | shell hooks | shell hooks, Claude-compatible names | shell hooks, own names | in-process JavaScript plugin / event stream | none |
| Your prompt | UserPromptSubmit | UserPromptSubmit | BeforeAgent | session.inbox.enqueued (moderate) | none |
| Tool calls | Pre/PostToolUse | Pre/PostToolUse | Before/AfterTool | session.tool.* | none |
| Waiting for permission | Notification permission_prompt | PermissionRequest | Notification ToolPermission | permission.asked | read from the screen only |
| Turn finished | Stop | Stop (+ last message) | AfterAgent (+ response) | session.execution.succeeded (moderate) | notifications-command |
| Interrupted (Esc) | **not signalled** | Interrupt | no | session.execution.interrupted | no |
| Resume a specific session | `--resume <id>` | `resume <id>` | `--resume <id>` | `-s <id>` (can also create it with that id) | no |
| Context % | status line JSON | status-line MCP server | footer only | usage events (moderate) | `/tokens` only |
| Instruction file | CLAUDE.md (supports @imports) | AGENTS.md (no imports, 32 KiB cap) | GEMINI.md, configurable, @imports | AGENTS.md, then CLAUDE.md | passed with `--read` |
| Local models (Ollama) | no | `--oss` | no (experimental Gemma only) | native | native |

## Architecture: three layers

### 1. Chirograph's own event model (agent-neutral)

Everything already built reads only this: whose move, health, stopped marks, touched files, alarms, the risk router, the drift checks.

```
session_start  {session_id, cwd, source: startup|resume|clear}
prompt         {session_id, text≤120}            ← "you touched it"
tool           {session_id, tool, path?, paths?, url?, command≤200 (redacted), phase: pre|post|failed}
permission     {session_id, tool?, message?}     ← stopped on you
turn_end       {session_id, last_message?}       ← your move (quiet layer)
interrupt      {session_id}                      ← closes the Esc gap where an agent reports it
session_end    {session_id, reason}
context        {session_id, used_pct, window}    ← optional
+ every event: agent, ts, pid, source: hook|plugin|observer
```

Status files keep today's shape and add `agent`. The UI never mentions an agent by name, except for a small badge on the session.

### 2. Drivers, one per agent, in three tiers

A driver is a declarative file (`drivers/<agent>.json`; JSON, not TOML, because the hook must run on the system Python 3.9, which has no TOML reader) plus, only if it's needed, a translator. The example below is TOML for readability; the real files are JSON.

```toml
name = "codex"
family = "openai"                       # used for second-opinion diversity
start = "codex"
resume = "codex resume {session_id}"
picker = "codex resume"
headless = "codex exec {prompt_file}"   # used for second opinions
instructions = "AGENTS.md"              # what it reads natively
imports = false                         # can it @import STATE.md? if not, inject it at session start
capabilities = ["prompt", "tool", "permission", "turn_end", "interrupt", "session_end", "resume"]

[hooks]
tier = "shell"                          # shell | plugin | none
install = "~/.codex/hooks.json"         # where the hook entries go (installed with consent, backed up, removable)
map = { SessionStart = "session_start", UserPromptSubmit = "prompt", PreToolUse = "tool:pre",
        PostToolUse = "tool:post", PermissionRequest = "permission", Stop = "turn_end",
        Interrupt = "interrupt", SessionEnd = "session_end" }
fields = { prompt = ".prompt", last_message = ".last_assistant_message" }
```

- **Shell-hook tier: Claude, Codex, Gemini.** One generic entry point, `chirograph hook --driver <name>`, replaces `wb-hook.sh`. It reads the native payload, applies the driver's `map` and `fields`, and writes events. The same redaction rules (D-014) apply to every driver. Claude becomes simply the first driver.
- **Plugin tier: OpenCode.** A small plugin that Chirograph ships subscribes to the agent's event stream and writes the same events. It's a translator in another language; the event model is unchanged.
- **No-hooks tier: any future agent without hooks.** The terminal observer only. Aider is out of scope (D-023).

### 3. The terminal observer, under every driver

Chirograph owns the terminal, so for sessions inside the app:
- **Your keystrokes are a "prompt" for every agent.** The health clock (D-006) then works even without hooks.
- **Output going quiet after agent activity** is an *estimated* turn_end.
- **Recognised screen patterns** are an *estimated* permission wait. Each driver can carry its own patterns.

Observer-derived events are tagged `source: observer` and shown as estimated, never as certain (principle 2: a verifier earns trust through an eval).

### Capabilities degrade the UI, they never break it
Each feature declares what it needs. Pause marks need `permission`; the context chip needs `context`; Resume needs `resume`. A missing capability hides the feature, or shows it as estimated.

## Shared context across agents
- **AGENTS.md becomes the canonical principles file,** because most agents read it natively. CLAUDE.md shrinks to `@AGENTS.md` and `@STATE.md`, and GEMINI.md is configured to the same.
- **Agents without imports** (Codex, Aider) can't pull in STATE.md, so the SessionStart hook injects it as context, where the agent supports that, through `driver.imports = false`. Otherwise AGENTS.md's first line tells the agent to read STATE.md.
- DECISIONS.md is unchanged: it's searched, never loaded.

## Second opinions (the valido remedy)
- A second opinion runs another driver's `headless` command on the decision card. It uses the logins you already have and needs no API keys.
- **Diversity rule:** the second opinion must come from a different `family` than the primary agent. A Claude decision gets Codex or Gemini; a Codex decision gets Claude.
- The second model reads the evidence without the primary's recommendation (as in the case-law design), and its answer is recorded as the minority opinion. The acceptance-rate and blind-mode work builds on this.

## Rulings needed before any code
1. **Reverse "Claude Code only":** any agent through a driver. CLAUDE.md's opening line and PLAN.md change.
2. **Adopt the event model and three driver tiers above** as the only interface the core reads.
3. **AGENTS.md becomes the canonical principles file;** CLAUDE.md becomes import-only. This applies to this repo first.
4. **Second opinions are headless runs of a different-family driver,** read without the primary's recommendation.
5. ~~Aider observer-only~~: dropped entirely (D-023).

## Proposed sequence, each step ending in a test
1. **Refactor Claude into the first driver, with no change in behaviour.** Test: the whose-move and touched-files output is identical before and after, on a replayed day of real events.
2. **Codex driver.** Codex is installed, so this is the real extensibility test. Test: run a Codex session in a tab for a day. Whose move, health and touched files all work, **and the diff to Chirograph's core is zero lines.** Anything beyond the driver file and its translator is a design failure to fix before going on.
3. **Terminal observer.** Test: estimated turn_end and permission compared against hook truth on Claude and Codex sessions (precision and recall), before trusting it for agents without hooks.
4. **Second opinions through `codex exec` and `claude -p`.** This depends on "decision requested" detection.
5. **Gemini and OpenCode drivers** when you install them. OpenCode is the local-model path.

## What would make this wrong
- **If the hook models diverge again,** for example Codex's hooks staying behind a trust prompt or Gemini renaming events, driver maintenance becomes the job. Mitigation: the observer floor means a broken driver degrades to "estimated" instead of going dark.
- **If you don't actually use a second agent daily,** step 2's day-of-use test will show it, and the work should stop at the refactor (step 1), which is worth doing anyway.

## Grok Build driver (22 Dec 2026, Grok Build 2.0.25)

Checked on real payloads from one headless and two interactive sessions, not just the docs.
- **Payloads are Claude-compatible.** Grok sends `hook_event_name`, `session_id`, `tool_name`, `tool_input`, `transcript_path`, `last_assistant_message` beside its own camelCase keys, so the generic hook reads them unchanged. Native tools: `read_file`, `search_replace`, `write`, `run_terminal_command`, `list_dir`.
- **Grok also runs Claude's hooks** (`~/.claude/settings.json`, on by default), so `--driver claude` fired for every Grok event and logged it as Claude. Fix: a driver names an env var only its own hook processes carry (`hooks.hook_env`: `GROK_HOOK_EVENT`); the hook stays quiet under any other driver when it is set. Grok's own entries live in `~/.grok/hooks/chirograph.json`.
- **`Stop` also fires with reason `shutdown`** at the same instant as `SessionEnd`, which could leave an ended session showing "your move". Event rules may now carry a `default`, and a listed null means "not an event".
- **Permission and interrupt (corrected 28 Dec 2026, checked live):** a prompt sends `Notification` with `notificationType: permission_prompt`, 1 to 4 seconds after `PreToolUse`; a declined prompt or an interrupt sends `StopCancelled`. The first test missed both: auto-review, the default mode, rarely asks, and the driver did not register `StopCancelled`. To force a prompt, add `[permission] ask = ["Bash(rm *)"]` to a project's `.grok/config.toml`. `idle_prompt` is left unmapped.
- **Context:** reads AGENTS.md (and CLAUDE.md files). `SessionStart` hook output does not reach the model, so `imports: false` injection of STATE.md and the Chirograph note fail for Grok. AGENTS.md's first line (read STATE.md) covers this repo. `grok --rules` could carry the Chirograph note: untested.
- **Hooks run in a shared background daemon,** like Codex, so no `pid`; panes are matched by the terminal observer. No session picker (`--resume` without an id opens the latest), so the UI hides "Resume an older grok session…".
- **Tabs run Grok full screen with its sidebar off** (`[ui] sidebar_default_open = false` in `~/.grok/config.toml`; it opens at 140+ columns). `--minimal` was tried and dropped: it writes history into native scrollback, which tmux owns here, and its Ctrl+O opens the transcript in `less`, after which the conversation can't be scrolled back.
- xAI's filter refuses prompts that ask the model to list its own instructions; that surfaces as `StopFailure` (mapped to turn_end).


## Antigravity CLI driver (28 Dec 2026, agy 1.6.4)

Google ended Gemini CLI for personal accounts on 18 June 2026; its replacement is Antigravity CLI (`agy`), which runs Gemini models (Neon, Carbon, Hydrogen) and also Claude Opus and Sonnet. Checked on real payloads from headless runs and one interactive session, not just the docs.
- **Install** without the official script's shell edits: fetch `manifests/darwin_arm64.json` from the auto-updater the script names, check the SHA-512, check `codesign` (Developer ID Google LLC, `EQHXZ8M8AV`, notarized), copy to `~/.local/bin/agy`. It updates itself in the background, so a later version can change the hooks under the driver.
- **Hooks** live in `~/.gemini/config/hooks.json` (top-level key `chirograph`). Payloads are camelCase: the event is `hookEventName`, the session `conversationId`, the tool `toolCall.name` with `toolCall.args` (`Path`, `CommandLine`, `toolSummary`). The driver declares `event_field` and `tool_input` for this.
- **`PreInvocation` fires before every model call;** `invocationNum` is 0 only for the user's prompt. A failed tool is a `PostToolUse` with a non-empty `error` (a rule's `nonempty`). `Stop` ends a turn (`terminationReason` `NO_TOOL_CALL`). `PostInvocation` is not installed: it adds nothing.
- **Hooks run as children of the `agy` process,** so `pid` binds a pane to its session exactly. `agy` does not run Claude's hooks, so the driver has no `hook_env`.
- **SessionStart context reaches the model** when printed as `{"injectSteps":[{"systemMessage":{"systemMessage":…}}]}` (the driver's `context_json`); plain text is ignored. Confirmed: the model quoted the `chirograph-open` path.
- **Permission prompts and Esc come from the status line, not hooks** (28 Dec 2026, checked live). No hook fires for either, but the status line payload carries `tool_confirmation_pending` and `agent_state`. The helper's `chirograph statusline --driver antigravity`, which the installer sets as `statusLine.command` in `~/.gemini/antigravity-cli/settings.json` (the driver's `hooks.install.status_line`; a status line the user already had runs after it through `--then`), turns them into `StatusLine` events the driver maps to `permission`, `tool:pre` (the flag clears while the agent is still busy: the user approved, so the move is the agent's again) and `interrupt`. Going idle counts as an interrupt only if no `Stop` arrives within two seconds. The default mode is `auto`, which ran `rm` without asking: treat `agy` sessions as unsupervised, like Grok.
- **Esc sends no hook,** at a permission prompt or mid-reply: no `Stop`, no `PostToolUse`. `USER_CANCELED` is mapped but never seen; the status line covers it.
- **Family is per model, not per driver.** `modelName` is on every payload; `family: "google"` is wrong when a Claude model is chosen. Reading the family per session would change the event model and needs a ruling.
- Headless (`agy -p`) auto-denies shell commands unless allowed in settings; each call carries about 12,000 tokens of system prompt.

## Hook and restore regression checks

Run these from the repository root on macOS.

```sh
python3 -B -m unittest discover -s hooks
node --test app/src/*.test.js
(cd app/src-tauri && cargo test)
(cd app && npm run smoke)
```

`npm run smoke` loads the real page in headless Chrome against a stand-in backend (synthetic data, plus this machine's projects, sessions and tmux panes when present) and fails on any uncaught error or if start-up doesn't reach attaching terminals and polling requests. Run it before any change to `app/src` lands in a running app: interface edits hot-reload, so a page that fails to load blanks the window. It is the check that catches load-order and missing-import errors the build and type checks miss.

The hook tests use temporary state directories. The Rust lifecycle test uses the separate `chirograph-tests` tmux server. The ignored Overview diagnostic reads the real project list.

Count completed file operations from `tool:post` only. A driver field with `"all": true` collects all matching paths from a patch. The hook keeps the first in `detail.path` for older readers and supplies the full deduplicated list in `detail.paths`. Resolve relative paths against the event's working directory. The rail and Overview share an in-memory index rebuilt after log rotation or truncation.

Open and run requests use separate, uniquely named files in the user's private temporary drop directory. The app consumes each file once and skips requests predating the current page. Restart the app after upgrading the scripts and backend together.
