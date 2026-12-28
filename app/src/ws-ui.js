// Workstreams (Phase 1, D-050): the rail's folders and group suggestions.
import { HOT_SECS, secs } from "./refresh.js";
import { agentOf, folders } from "./sessions.js";
import { wsOf, addSessions } from "./workstreams.js";
import { invoke } from "@tauri-apps/api/core";
import { SAFE_CMD, askerOf, fileFor, fileKey, loadViewer, openAbsolute, senderOf, sideState, termDriver } from "./files.js";
import { $, agentName, isAgent, panes, projectOf, projects, render, selMap, setWsData, statuses, tab, viewer, wsData } from "./main.js";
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
// Group suggestions from topics (D-050), written by chirograph-summarise to suggestions.json. Shown for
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

// Returns the answer chirograph-run waits for: where the command was typed, or why it wasn't.
async function handleRun(r) {
  if (typeof r.cmd !== "string" || !SAFE_CMD.test(r.cmd)) return { where: "refused", reason: "not a single safe line" };
  const from = senderOf(r), owner = from && isAgent(from.agent) ? from : null;
  const project = owner ? projects.find((x) => x.name === owner.project) : projectOf(r.cwd);
  const drv = termDriver();
  if (!project) return { where: "refused", reason: "no Chirograph project for this session or folder" };
  if (!drv) return { where: "refused", reason: "no terminal driver installed" };
  const ownerSelected = owner && tab === project.name && selMap[tab] === "pane:" + owner.key;
  const t = await newSession(project.name, { agent: drv, owner: owner?.id ?? null, cwd: r.cwd || owner?.cwd || project.path,
    label: "$ " + (r.cmd.length > 28 ? r.cmd.slice(0, 27) + "…" : r.cmd), reveal: !owner || ownerSelected });
  if (!t) return { where: "refused", reason: "the terminal didn't start" };
  if (!ownerSelected) { const ss = sideState(project.name); ss.open = true; ss.active = t.key; render(); }
  // Type once the shell has drawn its prompt: first output, then 300 ms of quiet (5 s cap).
  const t0 = Date.now();
  while (Date.now() - t0 < 5000 && !(t.lastOut && Date.now() - t.lastOut > 300)) await new Promise((res) => setTimeout(res, 100));
  if (t.exited) return { where: "refused", reason: "the terminal exited before the command could be typed" };
  t.write(r.cmd);
  return owner ? { where: "beside" } : { where: "tab", project: project.name };
}
const answerRequest = (payload, answer) => {
  if (typeof payload.reply === "string") invoke("answer_request", { token: payload.reply, answer }).catch(() => {});
};
// Unique files preserve simultaneous requests. Never replay requests from an earlier page.
const requestStart = Date.now();
export async function pollRequests() {
  try {
    const requests = await invoke("take_requests", { since: requestStart });
    for (const {kind, payload} of requests) {
      // chirograph-open and chirograph-run wait for an answer, so they report what happened instead of assuming.
      if (kind === "run") handleRun(payload).then((a) => answerRequest(payload, a),
        (e) => { console.warn(e); answerRequest(payload, { where: "refused", reason: "error in the app" }); });
      else if (typeof payload.path === "string")
        answerRequest(payload, openAbsolute(payload.path, askerOf(payload)) || { where: "refused", reason: "outside the project folders" });
    }
  } catch (e) { console.warn(e); }
  finally { setTimeout(pollRequests, 800); }
}

// Live refresh: re-read when the open file changes on disk (e.g. an agent edits the memo you're reading).
setInterval(async () => {
  const project = projects.find((p) => p.name === tab); const file = project && fileFor(project.name);
  if (!file || viewer.key !== fileKey(file)) return;
  try { const m = await invoke("fs_mtime", { root: file.root, rel: file.rel }); if (m !== viewer.mtime) loadViewer(project, false); } catch {}
}, 2000);

// Sessions in this project that ended in the last 14 days and aren't open in a pane: resumable.
export function endedFor(project) {
  const open = new Set([...panes.values()].filter((p) => !p.exited).map((p) => p.sid).filter(Boolean));
  return statuses.filter((st) => st.who === "ended" && projectOf(st.cwd) === project && !open.has(st.session_id)
      && secs(st.last_event_at || st.since) < HOT_SECS)
    .sort((a, b) => (b.last_event_at || "").localeCompare(a.last_event_at || "")).slice(0, 8);
}
