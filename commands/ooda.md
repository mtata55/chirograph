---
name: ooda
description: Re-ground this session: refresh the environment and external state it depends on, say which earlier assumptions no longer hold, and list the decisions still open. Read-only. Run only when the user asks for /ooda.
argument-hint: "[--since 2h|3d|ISO] [focus]"
disable-model-invocation: true
---

# /ooda: observe, orient, decide. Don't act.

The user wants this session re-grounded before work continues. This is **read-only**: no edits, no commits, no installs, no messages sent, no state files rewritten. The only thing that may write is the helper's own marker file. If something needs doing, it becomes a decision in step 3.

Arguments, if any: $ARGUMENTS. A `--since` value goes to the helper; any other text is the focus to orient around.

## 1. Observe

- Run `{{CHIROGRAPH}} ooda` (pass `--since` through if given). It prints mechanical facts since this session last ran /ooda: git, ruling and state files, other sessions in this project, and files they edited. Trust its facts. Don't redo its work by hand.
- If the project has a `.chirograph/ooda`, the helper runs it, once the user has approved it as it is, and prints its output under **Project checks**. If it says NOT RUN because the check is new or changed, tell the user and give them the approval command it prints; never approve it yourself. Its output covers servers, production data, deploy parity and the like, since the last /ooda. That output is the authoritative external state. A failed or timed-out check means unknown, never fine. If the project has none but clearly has external state (a server, a payment provider, a deadline), say so once and name the two or three checks it should get.
- Then refresh any other **external** state this conversation depends on that the project checks don't cover: what an earlier turn read, measured, fetched or assumed from outside this repo. Examples are a price, a deadline, a PR or CI result, an API's behaviour, a doc, another repo, or a service being up. Re-check only what is cheap to check and read-only. Never `git fetch`, log in, or call anything that changes state.
- List what you couldn't check and why. Never present a stale value as current.

## 2. Orient

Compare the facts against what this conversation has been assuming. For each assumption that changed, give one line: what we assumed, what's true now, and what that breaks.

Flag these first:
- a file this session edited that another session also edited;
- a new ruling in DECISIONS.md or a STATE.md change that overrides something said here;
- work this session planned that another session has already done or contradicted.

If nothing changed, say so in one line. Don't pad.

## 3. Decide

List every decision still open that touches this session's work. Sources:
- a question asked in this conversation that the user never answered;
- a choice deferred here ("later", "if X");
- an item in STATE.md's *Waiting on you* that this session's work depends on;
- anything step 2 turned up.

Don't invent decisions to fill the list, and don't list ones already ruled.

**Ask them with the option picker, not as text.** In Claude Code, call `AskUserQuestion`: one question per decision, at most 4 per call (if there are more, ask the 4 oldest, then the next batch once the user answers). For each:
- `question`: the decision as a question, ending with "(open since <date or "this session">)".
- `header`: 12 characters at most.
- `options`: 2–4. Put the recommended one first with " (Recommended)" at the end of its label. Its description gives the confidence (high / moderate / low) and the reason in one sentence. Every option's description says whether it is reversible (yes / no / costly, and what undoing it takes).
- Put the cost of waiting in the question text when it is more than "none".
- Use `multiSelect` only when the choices aren't mutually exclusive.

A decision that is really a request for information the user holds (did you send X?) still goes in the picker, with the likely answers as options. Codex, or any agent without an option picker, writes each decision as one block instead:

> **Q:** the decision, as a question · open since \<date or "this session">
> **Options:** 2–3, plain
> **Recommendation:** one option · confidence high / moderate / low · the reason in one sentence
> **Reversible?** yes / no / costly, and what undoing it takes
> **Cost of waiting:** what blocks or decays until it's made

Order by how long each has been open, oldest first. That's a fact. Don't rank by your own sense of importance (AGENTS.md).

## Output

- Headings: **Observe** and **Orient** as text, then one final line: **Whose move:** the user or agent, and the single next action. Then the Decide picker (or, without one, a **Decide** heading with the blocks).
- About 40 lines of text at most, not counting the picker. Facts terse, with ages ("3h ago"), never vague words like "recently".
- Tag uncertain claims with a confidence level.
- Then stop. Answering the picker is a ruling, not permission to act: report what was decided and take no action until the user says to.
