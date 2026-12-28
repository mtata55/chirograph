import test from "node:test";
import assert from "node:assert/strict";
import { empty, wsOf, addSessions, removeSession, units, folderState, startedAt, setOpen } from "./workstreams.js";

const T0 = Date.parse("2026-12-20T10:00:00Z");

test("a lone session is not filed: grouping needs two sessions", () => {
  assert.deepEqual(addSessions(empty(), "p", ["a"], "grouped", T0), empty());
});

test("grouping two sessions makes one workstream; a third joins it", () => {
  let d = addSessions(empty(), "p", ["a", "b"], "grouped", T0);
  assert.equal(d.workstreams.length, 1);
  d = addSessions(d, "p", ["b", "c"], "second_agent", T0 + 1000);
  assert.equal(d.workstreams.length, 1);
  assert.deepEqual(wsOf(d, "c").sessions.map((s) => s.sid), ["a", "b", "c"]);
});

test("grouping across two workstreams merges them; the older keeps its start and title", () => {
  let d = addSessions(empty(), "p", ["a", "b"], "grouped", T0);
  d.workstreams[0].title = "Logo direction";
  d = addSessions(d, "p", ["x", "y"], "grouped", T0 + 5000);
  d = addSessions(d, "p", ["b", "y"], "grouped", T0 + 9000);
  assert.equal(d.workstreams.length, 1);
  assert.equal(wsOf(d, "x").title, "Logo direction");
  assert.equal(startedAt(wsOf(d, "x")), T0);
});

test("the exit test: a fresh session in an existing workstream keeps its start time", () => {
  let d = addSessions(empty(), "p", ["old", "other"], "grouped", T0);
  d = addSessions(d, "p", ["old", "fresh"], "continued", T0 + 3 * 86400e3);
  d = removeSession(d, "old");           // the old session ends and leaves
  assert.equal(startedAt(wsOf(d, "fresh")), T0);
});

test("removing leaves a one-session workstream in place, and drops an empty one", () => {
  let d = addSessions(empty(), "p", ["a", "b"], "grouped", T0);
  d = removeSession(d, "a");
  assert.equal(d.workstreams.length, 1);
  d = removeSession(d, "b");
  assert.equal(d.workstreams.length, 0);
});

test("inputs are never mutated", () => {
  const d = addSessions(empty(), "p", ["a", "b"], "grouped", T0);
  const before = JSON.stringify(d);
  addSessions(d, "p", ["b", "c"], "grouped", T0); removeSession(d, "a"); setOpen(d, d.workstreams[0].id, false);
  assert.equal(JSON.stringify(d), before);
});

test("units: a folder needs two live members and takes its first member's place", () => {
  const d = addSessions(empty(), "p", ["a", "c"], "grouped", T0);
  const its = ["a", "b", "c", "d"].map((sid) => ({ sid, live: sid !== "d" }));
  const u = units(its, d, (i) => i.sid, (i) => i.live);
  assert.deepEqual(u.map((x) => x.kind === "folder" ? `F(${x.members.map((m) => m.sid).join("")})` : x.item.sid), ["F(ac)", "b", "d"]);
  const oneLive = units(its, d, (i) => i.sid, (i) => i.sid !== "c" && i.live);
  assert.deepEqual(oneLive.map((x) => x.kind), ["row", "row", "row", "row"]);
});

test("folder state is its most urgent member's", () => {
  assert.equal(folderState(["done", "your_pick", "working"], (s) => s), "working");
  assert.equal(folderState(["done", "needs"], (s) => s), "needs");
  assert.equal(folderState([null, "done"], (s) => s), "done");
});
