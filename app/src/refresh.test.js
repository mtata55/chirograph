import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionKey, nextTransition, H72, HOT_SECS, STOP_HOT, START_MS, age, setHTML, refreshAges } from "./refresh.js";

const a = { session_id: "a", who: "agent", last_event_at: "first" };
const b = { session_id: "b", who: "ended", last_event_at: "first" };
test("quiet polls ignore directory order and live event timestamps", () => {
  const baseline = sessionKey([a,b], ["title"]);
  assert.equal(sessionKey([b,{...a,last_event_at:"later"}], ["title"]), baseline);
  for (const change of [{who:"me"}, {pid:12}, {alive:false}, {wait:{tool:"edit"}}, {ctx:{used_percentage:70}}])
    assert.notEqual(sessionKey([{...a,...change},b], ["title"]), baseline);
  assert.notEqual(sessionKey([a,{...b,last_event_at:"later"}], ["title"]), baseline);
  assert.notEqual(sessionKey([a,b], ["new"]), baseline);
});

test("clock boundaries include new panes, hot waits, idle and expiry", () => {
  const start = 1000;
  const st = {who:"me", reason:"permission", since:start};
  const hot = start + (STOP_HOT+1)*1000;
  assert.equal(nextTransition([st], [{startedAt:start}], start), start+START_MS);
  assert.equal(nextTransition([st], [], hot-1), hot);
  assert.equal(nextTransition([st], [], hot), start+H72*1000);
  assert.equal(nextTransition([st], [], start+H72*1000), start+HOT_SECS*1000);
  const ended = {...st,who:"ended",last_event_at:start+500};
  assert.equal(nextTransition([ended], [], start), start+500+HOT_SECS*1000);
  assert.equal(nextTransition([ended], [], start+500+HOT_SECS*1000), Infinity);
});

test("clock ticks update text without replacing a section", t => {
  let now = 1000, writes = 0;
  t.mock.method(Date, "now", () => now);
  const label = {dataset:{age:"1000"}};
  const root = {set innerHTML(html) { writes++; }, querySelectorAll: () => [label]};
  for (let i=0; i<40; i++) {
    setHTML(root, age(1000));
    now += 1500;
    if (i%10 === 9) refreshAges(root);
  }
  assert.equal(writes,1);
  assert.equal(label.textContent,"1m");
  setHTML(root,"changed");
  assert.equal(writes,2);
});
