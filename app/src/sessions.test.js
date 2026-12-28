import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionMatch, locate, reconcile, restoreAction, snapshot, sessionWho, stepSession } from "./sessions.js";

const project = { name: "p", path: "/a", also: ["/other/repo"] };
const caps = name => name === "claude" ? ["pid"] : ["prompt"];
const match = (ps, sts) => reconcile(ps, sts, caps, () => project);
const pane = { id: 1, agent: "claude", project: "p", pid: 42, sid: "old" };
const ended = { who: "ended", session_id: "old", pid: 42 };
const current = { who: "agent", session_id: "new", pid: 42 };

test("clear and restore are independent of status directory order", () => {
  for (const sts of [[ended, current], [current, ended]]) {
    const p = {...pane};
    p.sid = match([p], sts).get(p);
    assert.equal(snapshot([Object.freeze(p)], sts, s => s.session_id)[0].session_id, "new");
    assert.equal(match([p], sts).size, 0);
  }
});

test("PID-less sessions need unique evidence", () => {
  const a = { ...pane, sid: null, agent: "codex", pid: null, startedAt: 1000 };
  const b = { ...a, id: 2 };
  const st = { ...current, agent: "codex", started_at: new Date(2000).toISOString() };
  assert.equal(match([a,b], [st]).size, 0);
  a.lastEnter = 1900;
  assert.equal(match([a,b], [st]).get(a), "new");
  assert.equal(match([a], [st, {...st, session_id:"second"}]).size, 0);
  assert.equal(sessionWho(st, null, false), "agent");
  assert.equal(sessionWho(st, {exited:true}, false), "dead");
});

test("longest configured root wins, including secondary folders", () => {
  const ps = [{name:"parent", path:"/other"}, project];
  assert.deepEqual(locate(ps, "/other/repo/memo.md"), {project, root:"/other/repo", rel:"memo.md"});
  assert.equal(locate(ps, "/other/repo2/file").project, ps[0]);
  assert.equal(locate(ps, "/ab"), null);
});

test("restore never launches a duplicate for ambiguous tmux metadata or an obsolete PID", () => {
  const saved = {project:"p", agent:"codex", session_id:"missing"};
  const open = {...saved, tmux:"cg-1", sid:null};
  assert.equal(restoreAction(saved, [saved], [open], [], caps), open);
  assert.equal(restoreAction(saved, [saved], [open, {...open,tmux:"cg-2"}], [], caps), "defer");
  assert.equal(restoreAction(saved, [saved,{...saved,session_id:"two"}], [open], [], caps), "defer");
  assert.equal(restoreAction({...saved,agent:"claude",session_id:"old"}, [], [{...pane,sid:"new"}], [ended,current], caps), "skip");
});

test("session search combines excerpts within a session and prefers one complete excerpt", () => {
  const words = ["budget", "travel"];
  const prompts = [{ text: "Travel dates", words: ["travel"], ts: "2026-01-03" }, { text: "Annual budget", words: ["budget"], ts: "2026-01-02" }];
  const both = { text: "Travel budget", words, ts: "2026-01-01" };
  assert.deepEqual(sessionMatch(words, "Planning", prompts), prompts);
  assert.deepEqual(sessionMatch(words, "Planning", [...prompts, both]), [both]);
  assert.deepEqual(sessionMatch(words, "Planning", prompts.slice(0, 1)), null);
  assert.deepEqual(sessionMatch(words, "Travel", prompts), [prompts[1]]);
  assert.deepEqual(sessionMatch(words, "Travel budget"), []);
  assert.deepEqual(sessionMatch([], "Planning", prompts), []);
});

test("⌘↑/⌘↓ follow the rail, wrap, and skip ended and dead sessions", () => {
  const rows = [["a","me"],["b","ended"],["c","agent"],["d","dead"]].map(([key, who]) => ({ key, who }));
  assert.equal(stepSession(rows, "a", 1), "c");
  assert.equal(stepSession(rows, "c", 1), "a");
  assert.equal(stepSession(rows, "a", -1), "c");
  assert.equal(stepSession(rows, null, 1), "a");
  assert.equal(stepSession(rows, null, -1), "c");
  assert.equal(stepSession(rows, "b", 1), "c");
  assert.equal(stepSession([], null, 1), null);
  assert.equal(stepSession([rows[1]], null, 1), null);
});
