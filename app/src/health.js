// Health and stopped sessions: tab stepping and the idle group.
import { age, H72, HOT_SECS, millis, secs, STOP_HOT, stopped } from "./refresh.js";
import { agentOf, sessionWho, stepSession } from "./sessions.js";
import { $, caps, items, LBL, panes, projectOf, railOrder, render, selMap, setMenuMode, setTab, statuses, stripOrder, tab } from "./main.js";

// ---------- health & stopped (design board: Tab health / Tabs grouped by state) ----------
// ⌘↑ / ⌘↓: previous / next session in this project, in the rail's order. Text fields keep the Mac meaning
// (start / end of text); a terminal's hidden textarea isn't one of those.
export const isSessionStep = (e) => e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown");
export const inTextField = (el) => !!el?.closest?.("input, textarea, select, [contenteditable='true']") && !el.classList.contains("xterm-helper-textarea");
export function cycleSession(dir) {
  const key = stepSession(railOrder, selMap[tab], dir);
  if (!key) return;
  selMap[tab] = key; setMenuMode(null); render();
  $("rail").querySelector(".ritem.on")?.scrollIntoView({ block: "nearest" });
  const p = [...panes.values()].find((x) => "pane:" + x.key === key);
  if (p) p.term.focus();
  else document.activeElement?.blur?.();   // a session outside the app has no terminal: don't keep typing into the last one
}
export function cycleTab(dir) {
  const order = stripOrder.length ? stripOrder : ["home"];
  const i = order.indexOf(tab);
  setTab(order[((i < 0 ? 0 : i) + dir + order.length) % order.length]);
  setMenuMode(null); render();
  requestAnimationFrame(() => { const k = selMap[tab]; const p = k && k.startsWith("pane:") ? panes.get(Number(k.slice(5))) : null; p?.term.focus(); });
}
// Health clock runs from your last prompt; sessions idle since before the hooks fall back to their last state change.
export const touchTs = (i) => i.st?.last_prompt_at || i.st?.since || i.since;
export function health(i) {
  if (i.who === "ended" || i.who === "dead" || i.who === "terminal") return null;   // terminals carry no attention signal
  const s = secs(touchTs(i)); return s < H72 ? "g" : s < HOT_SECS ? "a" : "r";
}
export const isStopped = (i) => stopped(i.who, i.st?.reason);
// The rail's second line for a quiet session: what it's doing now, or the last thing it did (D-046), from the hook.
// Sessions recorded before the hook wrote these fall back to the plain state.
// A summary counts only for the turn it was written for (summary_for is the state change it saw).
export const freshSummary = (st) => st?.summary && st.summary_for === st.since && st.who === "me";
export const NEXT_LBL = { your_move: "Your move", your_pick: "Your pick", done: "Done" };
export const actionText = (i) => (i.who === "agent" || i.who === "starting") ? (i.st?.doing || i.st?.last_action || "Working")
  : i.who === "me" ? (freshSummary(i.st) ? i.st.summary : i.st?.last_action || "Finished") : LBL[i.who];
export function projState(p) {
  const its = items(p).filter((i) => i.who !== "ended" && i.who !== "dead" && i.who !== "terminal");
  const stops = its.filter(isStopped);
  const ageing = its.filter((i) => !isStopped(i) && ["a", "r"].includes(health(i)));
  const working = its.filter((i) => i.who === "agent" || i.who === "starting");
  const recent = its.some((i) => secs(touchTs(i)) < H72);
  const lastTouch = its.reduce((m, i) => Math.min(m, secs(touchTs(i))), Infinity);   // seconds since you last touched any session here
  return { p, its, stops, ageing, working, lastTouch, open: its.length > 0,
    // Group by the slow clock (touched in 72h) so tabs don't hop groups every turn; the fast state is a mark.
    active: stops.length > 0 || working.length > 0 || recent,
    stopSince: stops.reduce((m, i) => Math.min(m, millis(i.since)), Infinity),
    oldestTouch: ageing.reduce((m, i) => Math.min(m, millis(touchTs(i))), Infinity),
    red: ageing.some((i) => health(i) === "r") };
}
const pause = (stopSecs) => { const c = stopSecs > STOP_HOT ? "var(--st-red)" : "var(--st-gold)";
  return `<svg class="pz" width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1" width="3" height="10" rx="1" style="fill:${c}"/><rect x="7.5" y="1" width="3" height="10" rx="1" style="fill:${c}"/></svg>`; };
export const stopMark = (x) => x.stops.length ? `${pause(secs(x.stopSince))}<span class="pm">${age(x.stopSince)}</span>` : "";
export const workMark = (x) => x.working.length && !x.stops.length ? `<span class="wdot live" title="Agent working"></span>` : "";
export const healthMark = (x) => x.ageing.length ? `<span class="hp ${x.red ? "r" : "a"}">${x.ageing.length} · ${age(x.oldestTouch)}</span>`
  : (x.open && !x.stops.length ? `<span class="gdot" title="Healthy: touched in the last 72h"></span>` : "");

// Sessions in this project that ended in the last 14 days and aren't open in a pane: resumable.
export function endedFor(project) {
  const open = new Set([...panes.values()].filter((p) => !p.exited).map((p) => p.sid).filter(Boolean));
  const ended = (st) => { const c = caps(agentOf(st)); return sessionWho(st, null, c.includes("pid"), c.includes("session_end")) === "ended"; };
  return statuses.filter((st) => ended(st) && projectOf(st.cwd) === project && !open.has(st.session_id)
      && secs(st.last_event_at || st.since) < HOT_SECS)
    .sort((a, b) => (b.last_event_at || "").localeCompare(a.last_event_at || "")).slice(0, 8);
}
