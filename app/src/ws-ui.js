// Workstreams (Phase 1, D-050): the rail's folders and group suggestions.
import { agentOf } from "./sessions.js";
import { wsOf, addSessions } from "./workstreams.js";
import { invoke } from "@tauri-apps/api/core";
import { agentName, panes, render, setWsData, tab, wsData } from "./main.js";
import { newSession } from "./terminals.js";

// ---------- workstreams (Phase 1, D-050) ----------
export const sidOf = (i) => i?.st?.session_id || i?.pane?.sid || null;
export function saveWs(next) {
  setWsData(next); render();
  invoke("save_workstreams", { data: next }).catch((e) => console.warn("workstreams not saved (restart the app if the backend is older):", e));
}
// One line, no control characters: it is typed into an agent's prompt (never sent: the user presses Enter).
const oneLine = (t, n = 400) => String(t || "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
async function typeWhenReady(p, text) {
  // Agents draw a full-screen interface; type once it has printed and then been quiet for a moment (20 s cap).
  const t0 = Date.now();
  while (Date.now() - t0 < 20000 && !(p.lastOut && Date.now() - p.lastOut > 1200)) await new Promise((res) => setTimeout(res, 150));
  if (!p.exited) p.write(text);
}
function briefFor(src, how) {
  const st = src.st || {}, topic = st.topic || src.title;
  if (how === "continued")
    return oneLine(`Continuing an earlier session in this workstream. Topic: ${topic}. Where it got to: ${st.summary || st.last_action || "unknown"}. Read STATE.md or HANDOFF.md first if there is one, then carry on.`);
  return oneLine(`Work independently on the same task as another ${agentName(agentOf(st))} session. Topic: ${topic}. The original ask: "${oneLine(st.title || st.asked || "", 300)}". Reach your own conclusion; don't assume the other session is right.`);
}
// "Second agent on this" (another agent) or "Continue in fresh session" (the same agent): a new session in the
// same folder, with a brief typed into it for the user to check and send. It joins the workstream once its
// session id is known (some agents only start a session at the first prompt).
export async function spawnBeside(src, agent, how) {
  const projectName = tab, sid = sidOf(src); if (!sid) return;
  const p = await newSession(projectName, { agent, cwd: src.st?.cwd || null });
  if (!p) return;
  p.wsWith = sid; p.wsHow = how;
  typeWhenReady(p, briefFor(src, how));
}
// Group suggestions from topics (D-050), written by the helper's `summarise` to suggestions.json. Shown for
// the user to confirm; never filed on their own. "Not these" is remembered in workstreams.json.
let suggestions = {}, sugAt = 0;
export const sugOpen = {};
export async function loadSuggestions() {
  if (Date.now() - sugAt < 8000) return; sugAt = Date.now();
  try { suggestions = await invoke("read_json", { rel: "suggestions.json" }) || {}; } catch { suggestions = {}; }
}
export const sugKey = (ids) => [...ids].sort().join("+");
export function suggestionsFor(project, its) {
  const live = new Map(its.filter((i) => i.who !== "ended" && i.who !== "dead" && sidOf(i)).map((i) => [sidOf(i), i]));
  const dismissed = new Set(wsData.dismissed || []);
  return (suggestions[project.name]?.groups || [])
    .map((ids) => ids.filter((sid) => live.has(sid)))
    .filter((ids) => ids.length >= 2 && !dismissed.has(sugKey(ids)))
    .filter((ids) => { const w = ids.map((sid) => wsOf(wsData, sid)?.id); return !(w[0] && w.every((x) => x === w[0])); })
    .map((ids) => ids.map((sid) => live.get(sid)));
}
export function joinPendingWorkstreams() {
  let next = wsData;
  for (const p of panes.values()) {
    if (!p.wsWith || !p.sid) continue;
    next = addSessions(next, p.project, [p.wsWith, p.sid], p.wsHow || "second_agent");
    if (p.wsHow === "continued") p.wsContinued = true;
    delete p.wsWith;
  }
  if (next !== wsData) saveWs(next);
}



