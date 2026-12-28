// Tabs: reopen closed tabs (⌘⇧T), archive projects, add a project.
import { agentOf } from "./sessions.js";
import { invoke } from "@tauri-apps/api/core";
import { setGpu } from "./gpu.js";
import { fileSets, termDriver } from "./files.js";
import { $, caps, esc, isAgent, panes, projectOf, projects, render, selMap, setAddErr, setMenuMode, setTab, statuses, tab, titleOf } from "./main.js";
import { newSession } from "./terminals.js";

// ---------- undo close (⌘⇧T), after Rex's client.undo_close ----------
// What you closed, newest last: an archived tab is reopened; an ended agent session is resumed by its id
// (the conversation comes back, the old process doesn't); a side terminal reopens in its folder.
// Kept for this window's life (sessionStorage), at most 20.
const CLOSED_KEY = "cg-closed";
const closedLoad = () => { try { return JSON.parse(sessionStorage.getItem(CLOSED_KEY) || "[]"); } catch { return []; } };
export function rememberClosed(entry) {
  const list = closedLoad(); list.push({ ...entry, at: Date.now() });
  try { sessionStorage.setItem(CLOSED_KEY, JSON.stringify(list.slice(-20))); } catch {}
}
export function rememberPane(key) {
  const p = panes.get(key); if (!p) return;
  if (isAgent(p.agent)) {
    if (p.sid && caps(p.agent).includes("resume")) rememberClosed({ kind: "session", project: p.project, sid: p.sid, cwd: p.cwd, label: p.label, agent: p.agent });
  } else rememberClosed({ kind: "term", project: p.project, cwd: p.cwd });
}
export async function undoClose() {
  const list = closedLoad(); const e = list.pop();
  try { sessionStorage.setItem(CLOSED_KEY, JSON.stringify(list)); } catch {}
  if (!e) return;
  if (e.kind === "archive") { if (isArchived(e.name)) setArchived(e.name, false); return; }
  if (!projects.some((p) => p.name === e.project)) return;
  if (isArchived(e.project)) await setArchived(e.project, false);
  setTab(e.project);
  if (e.kind === "session") await newSession(e.project, { resume: e.sid, cwd: e.cwd, label: e.label, agent: e.agent });
  else { const drv = termDriver(); if (drv) newSession(e.project, { agent: drv, cwd: e.cwd }); }
  render();
}

export async function closePane(key) {
  const p = panes.get(key); if (!p) return;
  if (!p.exited && p.id) await invoke("pty_kill", { id: p.id }).catch(() => {});
  if (p.id) await invoke("pty_forget", { id: p.id }).catch(() => {});
  setGpu(p, false); p.term.dispose(); p.el.remove(); panes.delete(key); fileSets.delete("pane:" + key);
  if (p.id != null) for (const t of panes.values()) if (t.owner === p.id) t.owner = null;   // never kill a shell with its session
  if (selMap[p.project] === "pane:" + key) selMap[p.project] = null;
  render();
}

export async function moveHere(sid, pid, btn) {
  const st = statuses.find((x) => x.session_id === sid); if (!st) return;
  const project = projectOf(st.cwd); if (!project) return;
  btn.disabled = true; btn.textContent = "Moving…";
  try { if (pid) await invoke("end_external", { pid, sessionId: sid }); }
  catch (err) { btn.disabled = false; btn.textContent = "Move here"; const m = document.getElementById("moveerr"); if (m) m.textContent = String(err); return; }
  await newSession(project.name, { resume: sid, cwd: st.cwd, label: titleOf(st), agent: agentOf(st) });
}

// ---------- archive ----------
// A new project tab, from a folder picked in macOS's own dialog (the path never comes from this page).
// Optional onboarding card for a project added from the UI (`onboard: true`): area, mode, goal; no inference.
// Values live here, so a redraw keeps what's typed; while a field has focus the summary isn't redrawn.
export const ob = {};   // project name -> { area, mode, goal, err }
let areaNames = null;
async function loadAreaNames() {
  try { const a = await invoke("read_json", { rel: "areas.json" }); areaNames = (a?.areas || []).map((x) => x.name).filter(Boolean); }
  catch { areaNames = []; }
  render();
}
export function onboardCard(project) {
  if (!project.onboard) return "";
  if (areaNames === null) { areaNames = []; loadAreaNames(); }
  const v = ob[project.name] || (ob[project.name] = { area: "", mode: "", goal: "", err: null });
  const opt = (val, label, cur) => `<option value="${esc(val)}" ${val === cur ? "selected" : ""}>${esc(label)}</option>`;
  return `<div class="onboard" data-ob="${esc(project.name)}">
    <div class="obh">Set this project up? <span>Optional. Skip leaves it unassigned on the Overview.</span></div>
    <div class="obrow">
      <label>Area<select data-obf="area">${opt("", "none", v.area)}${areaNames.map((a) => opt(a, a, v.area)).join("")}</select></label>
      <label>Mode<select data-obf="mode">${opt("", "none", v.mode)}${opt("compound", "compound", v.mode)}${opt("maintain", "maintain", v.mode)}</select></label>
      <label class="g">Goal<input data-obf="goal" maxlength="200" placeholder="One line: what you want from this project" value="${esc(v.goal)}"></label>
    </div>
    ${v.err ? `<div class="oberr">${esc(v.err)}</div>` : ""}
    <div class="obrow"><button class="primary" data-obsave="1">Save</button><button class="obskip" data-obskip="1">Skip</button></div>
  </div>`;
}
export async function saveOnboard(name, skip) {
  const v = ob[name] || { area: "", mode: "", goal: "" };
  try {
    const p = await invoke("set_project_meta", skip ? { name, area: "", mode: "", goal: "" } : { name, area: v.area, mode: v.mode, goal: v.goal });
    const i = projects.findIndex((x) => x.name === name); if (i >= 0) projects[i] = p;
    delete ob[name]; if (document.activeElement) document.activeElement.blur(); render();
  } catch (err) { v.err = String(err); render(); }
}
export async function addProject() {
  try {
    const p = await invoke("add_project");
    if (!p) return;                       // cancelled
    projects.push(p); setTab(p.name); render();
  } catch (err) { setAddErr(String(err)); setMenuMode("brand"); render(); }   // say why, in the menu itself
}
export const visible = () => projects.filter((p) => !p.archived);
export const isArchived = (name) => !!projects.find((p) => p.name === name)?.archived;
export async function setArchived(name, archived) {
  await invoke("set_archived", { name, archived });
  const p = projects.find((x) => x.name === name); if (p) p.archived = archived;
  if (archived && tab === name) setTab("home");
  if (!archived) setTab(name);
  setMenuMode(null); render();
}
