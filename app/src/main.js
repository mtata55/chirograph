import { sessionKey, nextTransition, STOP_HOT, START_MS, secs, ago, age, setHTML, refreshAges } from "./refresh.js";
import { agentOf, locate, reconcile, restoreAction, sessionWho, snapshot, wantsAwake } from "./sessions.js";
import { empty as wsEmpty, wsOf, addSessions, removeSession, setOpen as wsSetOpen, units as wsUnits, folderState, startedAt as wsStarted } from "./workstreams.js";
// Chirograph spike shell, laid out per the design board (Tabs.dc.html):
// top tabs = "Your move" + one tab per project; inside a project, a rail of its sessions,
// the selected session's real terminal in the centre. No persistence, no workstream model (Phase 1).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { setGpu } from "./gpu.js";
import { applyHtmlZoom, closeFile, fileFor, fileKey, fileSets, filesRail, htmlPage, htmlScripts, htmlZoom, loadViewer, openAbsolute, openDirs, openFile, openTerminal, openViewer, ownerOf, railMode, selectedItem, side, sideState, startFiles, termDriver, termsHere, toggleTerminal } from "./files.js";
import { actionText, cycleSession, cycleTab, endedFor, freshSummary, health, healthMark, inTextField, isSessionStep, isStopped, NEXT_LBL, projState, stopMark, touchTs, workMark } from "./health.js";
import { brokenFloors, loadOverview, ov, renderOverview } from "./overview.js";
import { sw, swClose, swOpen } from "./palette.js";
import { addProject, closePane, isArchived, moveHere, ob, onboardCard, rememberClosed, rememberPane, saveOnboard, setArchived, undoClose, visible } from "./tabs.js";
import { newSession } from "./terminals.js";
import { joinPendingWorkstreams, loadSuggestions, saveWs, sidOf, spawnBeside, suggestionsFor, sugKey, sugOpen } from "./ws-ui.js";
import { pollRequests } from "./requests.js";

// Links in terminal output open in the default browser (Rust side allows http/https/mailto/file only).
// file:// links to something inside a project open in Chirograph's viewer; http(s):// links dock in Chrome
// on the right side beside Chirograph (falling back to open_external if Chrome can't dock, e.g. Full Screen).
let browserDocked = false;
export async function openInBrowser(url = null) {
  const st = await invoke("browser_open", { url });
  browserDocked = !!st?.docked;
  render();
  return st;
}
async function toggleBrowser() {
  try {
    const st = await invoke("browser_toggle");
    browserDocked = !!st?.docked;
    render();
  } catch (err) {
    addErr = String(err); menuMode = "brand"; render();
  }
}
export const openExt = (uri) => {
  if (/^file:\/\//i.test(uri)) {
    const path = decodeURIComponent(uri.replace(/^file:\/\/(localhost)?/i, "").split("#")[0]);
    if (openAbsolute(path)) return;
  }
  if (/^https?:\/\//i.test(uri)) {
    openInBrowser(uri).catch((e) => {
      console.warn("docked browser fallback:", e);
      invoke("open_external", { url: uri }).catch((e2) => console.warn(e2));
    });
    return;
  }
  invoke("open_external", { url: uri }).catch((e) => console.warn(e));
};

export const $ = (id) => document.getElementById(id);
export const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// Status colours, dark enough for text on white in Light, bright enough on graphite in Dark.
const COL_LIGHT = { terminal: "#6C6C71", me: "#B25000", agent: "#0066CC", starting: "#0066CC", dead: "#8E8E93", ended: "#8E8E93", unknown: "#8E8E93" };
const COL_DARK = { terminal: "#A1A1A6", me: "#FFB340", agent: "#64A8FF", starting: "#64A8FF", dead: "#8E8E93", ended: "#8E8E93", unknown: "#8E8E93" };
let COL = COL_LIGHT;
// ---------- appearance: System (follow macOS) / Light / Dark, chosen in View › Appearance ----------
const APPEAR_KEY = "cg-appearance";
let appearPref = (() => { try { return localStorage.getItem(APPEAR_KEY) || "system"; } catch { return "system"; } })();
const darkMQ = matchMedia("(prefers-color-scheme: dark)");
export const themeMode = () => appearPref === "system" ? (darkMQ.matches ? "dark" : "light") : appearPref;
export const TERM_THEME = {
  light: { background: "#FFFFFF", foreground: "#1D1D1F", cursor: "#1D1D1F", cursorAccent: "#FFFFFF", selectionBackground: "#B3D7FF",
    black: "#1D1D1F", red: "#D70015", green: "#248A3D", yellow: "#B25000", blue: "#0040DD", magenta: "#8944AB", cyan: "#0071A4", white: "#6C6C71",
    brightBlack: "#8E8E93", brightRed: "#FF3B30", brightGreen: "#1E8E3E", brightYellow: "#C93400", brightBlue: "#007AFF", brightMagenta: "#AF52DE", brightCyan: "#0E7C9E", brightWhite: "#3A3A3C" },
  dark: { background: "#1E1E20", foreground: "#E5E5EA", cursor: "#E5E5EA", cursorAccent: "#1E1E20", selectionBackground: "#3F638B",
    black: "#48484A", red: "#FF453A", green: "#32D74B", yellow: "#FFD60A", blue: "#409CFF", magenta: "#BF5AF2", cyan: "#64D2FF", white: "#E5E5EA",
    brightBlack: "#8E8E93", brightRed: "#FF6961", brightGreen: "#4CE06E", brightYellow: "#FFE45E", brightBlue: "#70B4FF", brightMagenta: "#DA8FFF", brightCyan: "#8CE0FF", brightWhite: "#FFFFFF" },
};
function applyTheme() {
  const mode = themeMode();
  document.documentElement.dataset.theme = mode;
  COL = mode === "dark" ? COL_DARK : COL_LIGHT;
  for (const p of panes.values()) p.term.options.theme = TERM_THEME[mode];
  if (typeof render === "function" && projects.length) render();
}
function setAppearance(pref) {
  appearPref = pref;
  try { localStorage.setItem(APPEAR_KEY, pref); } catch {}
  invoke("set_appearance", { pref }).catch(() => {});   // the window's own look and the menu's checkmarks
  applyTheme();
}
darkMQ.addEventListener("change", () => { if (appearPref === "system") applyTheme(); });
listen("appearance", (e) => setAppearance(e.payload === "toggle" ? (themeMode() === "dark" ? "light" : "dark") : e.payload)).catch(() => {});
listen("browser-docked", (e) => { const next = !!e.payload; if (browserDocked !== next) { browserDocked = next; render(); } }).catch(() => {});
// Finished but not seen (Rex's "done"): the turn ended after you last had the session open. Opening it, with
// the window focused, marks it seen. Kept per session id in localStorage, so it survives reloads.
const SEEN_KEY = "cg-seen";
const seen = (() => { try { return JSON.parse(localStorage.getItem(SEEN_KEY) || "{}"); } catch { return {}; } })();
// First run: everything that finished before now counts as seen, so old sessions don't all light up.
if (!seen.__baseline) { seen.__baseline = Date.now(); try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch {} }
function markSeen(sid) {
  if (!sid || !document.hasFocus() || document.hidden) return;
  const now = Date.now();
  seen[sid] = now;
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch {}
}
const isUnseen = (i) => !!(i?.st && i.who === "me" && !i.st.wait && ["turn_end", "idle", "interrupt"].includes(i.st.reason)
  && (Date.parse(i.st.since) || 0) > Math.max(seen[i.st.session_id] || 0, seen.__baseline));
// What a stopped session waits on (the hook's `wait`: tool and target, plus the agent's own words), as one line.
export const waitText = (st) => { const w = st?.who === "me" && st?.wait; if (!w) return "";
  return w.tool ? `${w.tool}${w.target ? " · " + w.target : ""}` : (w.message || ""); };
// What a stopped session asks of you, as one line: "Approve · Write main.js", "Answer · which branch?".
const askText = (st) => { const w = st?.wait, verb = st?.reason === "question" ? "Answer" : "Approve";
  if (w?.tool) return `${verb} · ${w.tool}${w.target ? " " + (w.target.length > 48 ? "…" + w.target.slice(-46) : w.target) : ""}`;
  return w?.message ? `${verb} · ${w.message}` : (st?.reason === "question" ? "Answer a question" : "Approve a permission"); };
const waitTip = (st) => { const w = st?.wait; return w ? [w.message, w.tool && w.target ? `${w.tool}: ${w.target}` : ""].filter(Boolean).join("\n") : ""; };
export const LBL = { terminal: "Terminal", me: "Finished", agent: "Agent moving", starting: "Starting", dead: "Dead · no SessionEnd", ended: "Ended", unknown: "Unknown" };
const AUTO_NAME = /^[a-z0-9-]+-[0-9a-f]{2}$/;   // Claude's placeholder names, e.g. "my-app-54"
// A session's name: one you gave it, else the title its agent set for the terminal (as Rex's tabs do),
// else its first prompt. Spinner glyphs go; a bare program name or the default "Claude Code" isn't a title.
let tmuxTitles = {};   // tmux session name -> pane title, refreshed with each poll
const NOT_A_TITLE = /^(zsh|bash|sh|fish|login|tmux|claude|claude code|codex|grok|opencode|agent-host.*|[\w.-]+@[\w.-]+.*|[~/].*)$/i;
function agentTitle(pane) {
  const t = pane?.tmux && tmuxTitles[pane.tmux];
  if (!t || /^\s*[~/]/.test(t)) return "";   // a path, not a title
  const clean = t.replace(/^[^\p{L}\p{N}"'(\[]+/u, "").trim();
  return clean && !NOT_A_TITLE.test(clean) ? clean : "";
}
// The summariser's topic (D-049) is what the session is about now; agents' own names are fixed at the start.
function startedAs(st, pane) {
  if (st.cc_name && !AUTO_NAME.test(st.cc_name)) return st.cc_name;
  return trimTitle((st.who !== "ended" && agentTitle(pane)) || st.title || st.cc_name || "Session " + st.session_id.slice(0, 8), pane?.project || projectOf(st.cwd)?.name);
}
export function titleOf(st, pane) {
  if (st.topic) return st.topic;
  if (st.cc_name && !AUTO_NAME.test(st.cc_name)) return st.cc_name;
  return trimTitle((st.who !== "ended" && agentTitle(pane)) || st.title || st.cc_name || "Session " + st.session_id.slice(0, 8), pane?.project || projectOf(st.cwd)?.name);
}
// Agents append the project or their own name to terminal titles ("Audit codebase | chirograph", "… - grok"); the
// rail already says both, so drop them.
function trimTitle(t, project) {
  const names = [project, ...drivers.map((d) => d.name)].filter(Boolean).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return names.length ? t.replace(new RegExp(`\\s+[|–—-]\\s+(${names.join("|")})\\s*$`, "i"), "").trim() || t : t;
}
const ccWho = (c) => (c === "busy" || c === "shell" ? "agent" : c === "idle" || c === "waiting" ? "me" : null);
function disagree(st) { const c = ccWho(st?.cc_status); return st && st.source === "hooks" && c && (st.who === "me" || st.who === "agent") && c !== st.who ? c : null; }

export let projects = [], statuses = [];
export let drivers = [{ name: "claude" }];   // installed agent drivers (D-019); refreshed at startup
// Which agent a session belongs to, shown as a small tag. Tinted by the driver's model family, so a new
// driver gets a tag (neutral if its family is unknown) without any change here.
const FAMILY_TINT = { anthropic: "fam-anthropic", openai: "fam-openai", google: "fam-google" };
// A driver with an icon (drivers/icons/*.svg, checked by the Rust side) shows it, like Rex's tabs; one without shows its name.
export const agentTag = (name) => { const d = drivers.find((x) => x.name === name);
  // A one-colour icon (currentColor) is inlined so it follows the theme. A coloured one is drawn as an image:
  // its gradients, masks and filters use ids, which would collide when the same icon appears in several tabs.
  if (d?.icon) return `<span class="agicon" title="${esc(name)} session" aria-label="${esc(name)}">${d.icon.includes("currentColor") ? d.icon
    : `<img alt="" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(d.icon)}">`}</span>`;
  const fam = d?.family || (name === "claude" ? "anthropic" : "");
  return `<span class="agtag ${FAMILY_TINT[fam] || ""}" title="${esc(name)} session">${esc(name)}</span>`; };
export const caps = (name) => drivers.find((d) => d.name === name)?.capabilities || (name === "claude" ? ["resume", "pid"] : []);
export const isAgent = (name) => caps(name).length > 0;   // status files and sessions written before drivers have no agent: Claude
export const agentName = (name) => ({ claude: "Claude", codex: "Codex", grok: "Grok" })[name] || (name ? name[0].toUpperCase() + name.slice(1) : "agent");
const endedOpen = (() => { try { return JSON.parse(sessionStorage.getItem("cg-ended-open") || "{}"); } catch { return {}; } })();   // "Recently ended" opened per project
export const defaultAgent = (projectName) => projects.find((p) => p.name === projectName)?.agent || drivers[0]?.name || "claude";
export let tab = null;                 // "overview" | "home" | project name
export const selMap = {};              // project -> item key, or null for the project summary
export const panes = new Map();        // pane key -> pane

export const projectOf = cwd => locate(projects, cwd)?.project;
const BOUND_KEY = "cg-bound";   // { ptyId: sessionId }: survives page reloads (restarts restore sid from open.json)
export function boundLoad() { try { return JSON.parse(sessionStorage.getItem(BOUND_KEY) || "{}"); } catch { return {}; } }
function bindPane(p, sid) {
  p.sid = sid;
  if (p.tmux) invoke("tmux_set_meta", { name: p.tmux, meta: { project: p.project, agent: p.agent, label: p.label, cwd: p.cwd, sid } }).catch(() => {});
  if (p.id == null) return;
  const b = boundLoad(); b[p.id] = sid;
  try { sessionStorage.setItem(BOUND_KEY, JSON.stringify(b)); } catch {}
}
function reconcileSessions() {
  const changes = reconcile([...panes.values()], statuses, caps, projectOf);
  for (const [p, sid] of changes) bindPane(p, sid);
  return changes.size > 0;
}

export const itemCache = new Map();
export function items(project) {
  if (itemCache.has(project)) return itemCache.get(project);
  const out = [], claimed = new Set();
  // A session whose process now runs a newer session in one of our panes is over, even if its agent never said so
  // (Antigravity reports no session end when a new conversation starts): reconcile() gave the pane to the newer one.
  const bound = [...panes.values()].filter(p => !p.exited && p.pid && p.sid);
  const startOf = (st) => Date.parse(st?.started_at || st?.since || "");
  const superseded = (st) => caps(agentOf(st)).includes("pid") && st.pid && bound.some(p => p.pid === st.pid
    && p.sid !== st.session_id && startOf(statuses.find(s => s.session_id === p.sid)) > startOf(st));
  for (const st of statuses) {
    if (projectOf(st.cwd) !== project) continue;
    const pane = [...panes.values()].find(p => p.sid && p.sid === st.session_id);
    const c = caps(agentOf(st));
    const who = sessionWho(st, pane, c.includes("pid"), c.includes("session_end"));
    if (who === "ended" && !pane) continue;                    // ended outside the app: drop
    if (!pane && superseded(st)) continue;                     // replaced in its own process: drop
    if (pane) claimed.add(pane.key);
    out.push({ key: pane ? "pane:" + pane.key : "sid:" + st.session_id, st, pane, who, since: st.since, title: titleOf(st, pane) });
  }
  for (const p of panes.values()) {
    if (p.project !== project.name || claimed.has(p.key) || !isAgent(p.agent)) continue;   // plain terminals live in the side panel
    // A live agent pane with no session: some agents (Codex) only start a session at the first prompt,
    // and after /new or /clear the old one has ended while the program keeps running.
    const fresh = Date.now() - p.startedAt < START_MS;
    const waiting = !p.exited && !fresh;   // nothing is running: it's your move, not "agent working"
    out.push({ key: "pane:" + p.key, pane: p, who: p.exited ? "ended" : waiting ? "me" : "starting", since: p.startedAt,
      title: agentTitle(p) || p.label || "New session", waiting });
  }
  const rank = { me: 0, agent: 1, starting: 1, unknown: 2, dead: 2, terminal: 2.5, ended: 3 };
  out.sort((a, b) => rank[a.who] - rank[b.who] || secs(b.since) - secs(a.since));
  itemCache.set(project, out);
  return out;
}
export const mine = (its) => its.filter((i) => i.who === "me");

export function agentMode(agent, { picker, resume }) {
  return picker ? `picker:${agent}` : resume ? `resume:${agent}:${resume}` : `start:${agent}`;
}

// Last size of a visible agent pane, so panes started off-screen (restored sessions) start at a real size.
export function lastTermSize() { try { const v = JSON.parse(localStorage.getItem("cg-term-size") || "null"); return v && v.cols > 20 && v.rows > 5 ? v : null; } catch { return null; } }
export function saveTermSize(cols, rows) { try { localStorage.setItem("cg-term-size", JSON.stringify({ cols, rows })); } catch {} }

// ---------- terminals: in terminals.js ----------
// ---------- undo close: in tabs.js ----------
// ---------- archive: in tabs.js ----------
let addErr = null;
// ---------- health & stopped: in health.js ----------
let menuMode = null;   // null | "brand" (the Chirograph menu)
export let stripOrder = ["home"];   // tab names in the order the strip shows them (set by render)
export let railOrder = [];
let stabShown = null;   // the side-panel tab last scrolled into view
let idleOpen = (() => { try { return sessionStorage.getItem("cg-idle-open") === "1"; } catch { return false; } })();  // Idle group expanded inline, like a Chrome tab group
// ---------- files: in files.js ----------
export let viewer = { key: null, mtime: 0 };   // what #vbody currently shows
// ---------- rich files: in files.js ----------
// ---------- workstreams: in ws-ui.js ----------
export let wsData = wsEmpty();
// ---------- side panel: in files.js ----------
// ---------- overview: in overview.js ----------
// ---------- render ----------
function showPane(p, on) { p.el.classList.toggle("on", on); setGpu(p, on); }   // only on-screen terminals hold a WebGL context

// Only scroll when selection changes, preserving manual scrolling.
let revealedTab = null;
function revealTab() {
  if (revealedTab === tab) return;
  const s = $("strip"), t = s.querySelector("[data-tab].on"); if (!t) return;
  revealedTab = tab;
  if (t.closest(".pins") || t.closest(".statuspins")) return;   // always in sight
  const a = s.getBoundingClientRect(), b = t.getBoundingClientRect(), m = 60;
  const left = s.querySelector(".pins").getBoundingClientRect().right + m;   // tabs left of this are under the pins
  if (b.left < left) s.scrollLeft -= left - b.left;
  else if (b.right > a.right - m) s.scrollLeft += b.right - (a.right - m);
}

// Format elapsed times when the tooltip opens.
function tabTip(x, key) {   // first line is the name, the rest are details
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  return [x.p.name,
    x.stops.length && `${n(x.stops.length, "agent", "agents")} stopped on you · longest ${ago(x.stopSince)}`,
    x.working.length && `${n(x.working.length, "agent", "agents")} working`,
    x.ageing.length && `${n(x.ageing.length, "session", "sessions")} ageing · oldest ${ago(x.oldestTouch)}`,
    key].filter(Boolean).join("\n");
}
let tipTimer = null, tipTab = null;
function hideTip() { clearTimeout(tipTimer); tipTab = null; $("tabtip").style.display = "none"; }
function showTip(name) {
  const t = [...$("strip").querySelectorAll("[data-tip]")].find((e) => e.dataset.tab === name); if (!t) return;
  const project = projects.find(p => p.name === name);
  const tip = project ? tabTip(projState(project), t.dataset.tip)
    : t.dataset.since ? t.dataset.tip.replace("{age}", ago(Number(t.dataset.since))) : t.dataset.tip;
  const [head, ...rest] = tip.split("\n"), el = $("tabtip"), b = t.getBoundingClientRect();
  el.innerHTML = `<b>${esc(head)}</b>` + rest.map((r) => `<span>${esc(r)}</span>`).join("");
  el.style.display = "block"; el.style.top = b.bottom + 6 + "px";
  el.style.left = Math.max(8, Math.min(b.left, window.innerWidth - el.offsetWidth - 8)) + "px";
}
$("strip").addEventListener("mouseover", (e) => {
  const t = e.target.closest("[data-tip]"); if (!t) { hideTip(); return; }
  if (t.dataset.tab === tipTab) return;                     // same tab, redrawn under the pointer
  const open = $("tabtip").style.display === "block";       // already showing: move along at once
  hideTip(); tipTab = t.dataset.tab; const name = tipTab;
  tipTimer = setTimeout(() => showTip(name), open ? 0 : 400);
});
$("strip").addEventListener("mouseleave", hideTip);
$("strip").addEventListener("scroll", hideTip);
document.addEventListener("mousedown", hideTip, true);

let transitionAt = Infinity;
// The "+ ▾" menu beside a project's name: every agent, resuming an older session, a terminal.
function newSessionMenu() {
  const name = tab, def = defaultAgent(name), kbd = (k) => `<span class="mk">${k}</span>`;
  const agents = drivers.filter((d) => isAgent(d.name));
  const resumable = drivers.filter((d) => caps(d.name).includes("resume") && d.picker !== false);
  return agents.map((d) => `<button class="mi" data-new="${esc(name)}" data-agent="${esc(d.name)}"><span>New ${esc(agentName(d.name))} session</span>${d.name === def ? kbd("⌘T") : ""}</button>`).join("")
    + (resumable.length ? `<div class="msep"></div>` + resumable.map((d) => `<button class="mi" data-picker="${esc(name)}" data-agent="${esc(d.name)}"><span>Resume an older ${esc(agentName(d.name))} session…</span></button>`).join("") : "")
    + (termDriver() ? `<div class="msep"></div><button class="mi" data-term="1"><span>Open terminal</span>${kbd("⌃`")}</button>` : "");
}
// The "⋯" menu in a session's header: the details that used to be chips, and End.
function sessionMenu() {
  const pr = projects.find((p) => p.name === tab), sel = pr ? selectedItem(tab) : null, st = sel?.st;
  if (!sel) return `<div class="mh mnone">No session selected.</div>`;
  const c = st?.ctx || null, rows = [];
  if (st?.session_id) rows.push(`<button class="mi" data-copy="${esc(st.session_id)}"><span>Copy session id</span><span class="mk">${esc(st.session_id.slice(0, 8))}</span></button>`);
  const ctx = ctxText(st); if (ctx) rows.push(`<div class="mh mnone">${esc(ctx)}</div>`);
  if (st?.reason) rows.push(`<div class="mh mnone">Last event: ${esc(st.reason)}</div>`);
  if (disagree(st)) rows.push(`<div class="mh merr">Hooks say ${esc(LBL[st.who])}; Claude's file says ${esc(LBL[disagree(st)])}</div>`);
  if (st?.source === "claude-file") rows.push(`<div class="mh mnone">State from Claude's session file (no hook event yet)</div>`);
  const sid = sidOf(sel), here = agentOf(st || sel.pane);
  if (sid && st?.who !== "ended") {
    const w = wsOf(wsData, sid);
    rows.push(`<div class="msep"></div><div class="mh">Second agent on this</div>`
      + drivers.filter((d) => isAgent(d.name)).map((d) => `<button class="mi" data-second="${esc(d.name)}"><span>${agentTag(d.name)} ${esc(agentName(d.name))}</span>${d.name === here ? `<span class="mk">another</span>` : ""}</button>`).join("")
      + `<button class="mi" data-continue="1"><span>Continue in fresh session</span></button>`);
    const others = items(pr).filter((i) => sidOf(i) && sidOf(i) !== sid && i.who !== "ended" && i.who !== "dead" && wsOf(wsData, sidOf(i))?.id !== w?.id).slice(0, 8);
    if (others.length) rows.push(`<div class="mh">Group with</div>` + others.map((i) => `<button class="mi" data-groupwith="${esc(sidOf(i))}"><span>${agentTag(agentOf(i.st || i.pane))} ${esc(i.title)}</span></button>`).join(""));
    if (w && w.sessions.length > 1) rows.push(`<button class="mi" data-wsremove="${esc(sid)}"><span>Take out of “${esc(w.title || st?.topic || "this workstream")}”</span></button>`);
  }
  if (sel.pane) rows.push(`<div class="msep"></div><button class="mi danger" data-close="${sel.pane.key}"><span>End session</span><span class="mk">⌘⇧T reopens</span></button>`);
  return rows.join("") || `<div class="mh mnone">Nothing more about this session.</div>`;
}

export function render() {
  itemCache.clear();
  transitionAt = nextTransition(statuses, panes.values());
  // Clear the unread marker before drawing both the strip and the rail.
  const current = selectedItem(tab);
  if (isUnseen(current)) markSeen(current.st.session_id);
  // tabs: row 3 of the Groups board. Waiting on you (agents stopped on you) reorders by urgency;
  // Idle keeps a fixed order, collapsed into one chip that carries Idle's worst health.
  const vis = visible();
  const keyOf = (name) => { const i = vis.findIndex((p) => p.name === name); return i >= 0 && i < 8 ? "⌘" + (i + 2) : ""; };
  const states = vis.map(projState);
  // Active: agents stopped on you first (longest wait first), then by the session you touched most recently.
  // Idle: fixed order.
  const active = states.filter((x) => x.active).sort((a, b) => {
    const sa = a.stops.length > 0, sb = b.stops.length > 0;
    if (sa !== sb) return sa ? -1 : 1;
    if (sa) return a.stopSince - b.stopSince;
    return a.lastTouch - b.lastTouch;
  });
  const idle = states.filter((x) => !x.active);
  const totalStops = states.reduce((n, x) => n + x.stops.length, 0);
  const firstStop = states.reduce((m, x) => Math.min(m, x.stopSince), Infinity);
  const projTab = (x, extraCls) => {
    const on = tab === x.p.name;
    const btn = `<button class="ptab ${on ? "on" : ""} ${extraCls || ""}" data-tab="${esc(x.p.name)}" data-tip="${esc(keyOf(x.p.name))}"><span>${esc(x.p.name)}</span>${stopMark(x)}${workMark(x)}${x.active ? (x.ageing.length ? healthMark(x) : "") : healthMark(x)}</button>`;
    return `<span class="ptabwrap ${on ? "on" : ""}">${btn}<button class="tabx" data-archive="${esc(x.p.name)}" title="Archive this tab. Its items stay in Your move. ⌘⇧T reopens it." aria-label="Archive ${esc(x.p.name)}">×</button></span>`;
  };
  // Your move is a status item on the right, like a menu-bar extra: how many sessions are stopped on you.
  const moveCls = totalStops ? (secs(firstStop) > STOP_HOT ? "hot" : "wait") : "clear";
  const homeBtn = `<button class="movepill ${moveCls} ${tab === "home" ? "on" : ""}" data-tab="home" data-since="${firstStop}" data-tip="Your move\n${totalStops ? `${totalStops} stopped on you, longest {age}` : "Nothing is waiting on you"} · ⌘1"><span class="mdot"></span>${totalStops ? `${totalStops} waiting` : "All clear"}</button>`;
  const reds = idle.filter((x) => x.red), ageingIdle = idle.filter((x) => x.ageing.length);
  const worst = idle.reduce((m, x) => Math.min(m, x.oldestTouch), Infinity);
  const idleWorst = reds.length ? `<span class="hp r">${reds.length} red · ${age(worst)}</span>`
    : ageingIdle.length ? `<span class="hp a">${ageingIdle.length} ageing · ${age(worst)}</span>`
    : (idle.some((x) => x.open) ? `<span class="gdot"></span>` : "");
  const activeIdle = idle.find((x) => x.p.name === tab);
  // Displayed order, for ⌃Tab / ⌃⇧Tab: collapsed Idle tabs are skipped (like Chrome), the open one isn't.
  stripOrder = ["overview", "home", ...active.map((x) => x.p.name), ...(idleOpen ? idle.map((x) => x.p.name) : activeIdle ? [activeIdle.p.name] : [])];
  const ovBroken = ov.facts ? brokenFloors() : 0;
  // Chirograph's own "Apple menu": the mark opens the Overview (⌘0); the chevron opens the app-level menu.
  // The Chirograph mark (Counterpart Nib · Breather C, app/src-tauri/icons/source.svg), one colour: the nib with
  // its cut, straight down, a C bulging left, straight down.
  const NIB = `<svg width="17" height="17" viewBox="0 0 100 100" aria-hidden="true"><defs><mask id="cg-nib-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"><rect width="100" height="100" fill="white"/><path d="M 50 0 V 43 A 11 11 0 0 0 50 65 V 100" fill="none" stroke="black" stroke-width="5" stroke-linejoin="round"/></mask></defs><path mask="url(#cg-nib-cut)" fill="currentColor" d="M 34 83 H 66 L 78 55 L 51.6 16.8 Q 50 14.6 48.4 16.8 L 22 55 Z"/></svg>`;
  const ovBtn = `<span class="brand ${tab === "overview" ? "on" : ""} ${menuMode === "brand" ? "open" : ""}"><button class="bmark" data-tab="overview" data-tip="Overview\nAreas and projects · ⌘0" aria-label="Overview">${NIB}${ovBroken ? `<span class="fdot" title="${ovBroken} floor${ovBroken === 1 ? "" : "s"} broken"></span>` : ""}</button><button class="bcaret" data-brandmenu="1" aria-label="Chirograph menu" aria-haspopup="menu" aria-expanded="${menuMode === "brand"}"><svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 3.5 L5 6.5 L8 3.5"/></svg></button></span>`;
  setHTML($("strip"), `<span class="pins" data-tauri-drag-region>${ovBtn}</span>`
    + (active.length ? `<span class="gsep"></span>` + active.map((x) => projTab(x, "actv")).join("") : "")
    + (idle.length ? `<span class="gsep"></span><button class="ptab idlechip ${idleOpen ? "on" : ""}" data-idle="1" aria-expanded="${idleOpen}" title="Not touched in 72h and nothing running. Click to ${idleOpen ? "collapse" : "expand"}."><span class="caret">${idleOpen ? "▾" : "▸"}</span>Idle · ${idle.length}${idleOpen ? "" : idleWorst}</button>` : "")
    + (idleOpen ? idle.map((x) => projTab(x, "ingroup")).join("") + `<span class="gend"></span>` : (activeIdle ? projTab(activeIdle, "pinned") : ""))
    + `<button class="ptab plus" data-addproject="1" title="Add a folder as a project" aria-label="Add a folder as a project">+</button>`
    + `<span class="statuspins" data-tauri-drag-region>${homeBtn}</span>`);
  revealTab();

  const menu = $("archmenu");
  if (menuMode) {
    const anchorEl = document.querySelector({ brand: ".brand", newsess: "[data-newmenu]", sess: "[data-sessmenu]" }[menuMode]);
    if (!anchorEl) { menuMode = null; menu.style.display = "none"; }
    else {
    const anchor = anchorEl.getBoundingClientRect(), rightAligned = menuMode === "sess";
    menu.style.left = Math.max(8, Math.min(rightAligned ? anchor.right - 280 : anchor.left, window.innerWidth - 300)) + "px"; menu.style.top = anchor.bottom + 6 + "px";
    if (menuMode === "newsess") setHTML(menu, newSessionMenu());
    else if (menuMode === "sess") setHTML(menu, sessionMenu());
    else {
      const archived = projects.filter((p) => p.archived);
      const kbd = (k) => `<span class="mk">${k}</span>`;
      setHTML(menu, (addErr ? `<div class="mh merr">${esc(addErr)}</div>` : "")
        + `<button class="mi" data-tab="overview"><span>Overview</span>${kbd("⌘0")}</button>`
        + `<button class="mi" data-tab="home"><span>Your move</span>${kbd("⌘1")}</button>`
        + `<div class="msep"></div>`
        + `<button class="mi" data-addproject="1" title="Pick a folder; it gets its own tab"><span>Add a folder…</span></button>`
        + `<div class="mh">Archived projects${archived.length ? " · " + archived.length : ""}</div>`
        + (archived.map((p) => {
          const x = projState(p);
          return `<button class="mi" data-unarchive="${esc(p.name)}"><span style="flex:1">${esc(p.name)}</span>${stopMark(x)}${healthMark(x)}</button>`;
        }).join("") || `<div class="mh mnone">Nothing archived. Hover a tab and click × to archive it.</div>`)
        + `<div class="msep"></div>`
        + `<button class="mi" data-search="1"><span>Search sessions</span>${kbd("⌘K")}</button>`
        + `<button class="mi" data-openfile="1"><span>Open file…</span>${kbd("⌘P")}</button>`
        + `<button class="mi" data-browser="1"><span>${browserDocked ? "Undock Chrome" : "Dock Chrome beside"}</span>${kbd("⌘B")}</button>`
        + `<button class="mi" data-undo="1"><span>Reopen last closed</span>${kbd("⌘⇧T")}</button>`);
    }
    menu.style.display = "flex";
    }
  } else menu.style.display = "none";

  const isHome = tab === "home", isOv = tab === "overview";
  $("home").style.display = isHome ? "block" : "none";
  $("overview").style.display = isOv ? "block" : "none";
  $("rail").style.display = isHome || isOv ? "none" : "flex";
  $("railgrip").style.display = isHome || isOv ? "none" : "";
  $("main").style.display = isHome || isOv ? "none" : "flex";

  if (isOv) {
    renderOverview();
    crumb("Overview", "areas and projects", "");
    for (const p of panes.values()) showPane(p, false);
    return;
  }

  if (isHome) {
    const groups = projects.map(projState);
    const rows = key => groups.flatMap(x => x[key].map(i => ({...i, project: x.p.name})));
    const stops = rows("stops").sort((a,b) => secs(b.since) - secs(a.since));
    const ageing = rows("ageing").sort((a,b) => secs(touchTs(b)) - secs(touchTs(a)));
    setHTML($("home"), `<h1>${stops.length ? `${stops.length} agent${stops.length === 1 ? " is" : "s are"} stopped on you` : "Nothing is blocked on you"}</h1>
      <p>Agents stopped on you first, longest wait first. Below them, work you haven’t touched in over 3 days.</p>
      ${stops.length ? `<div class="hsect" style="color:var(--st-red)">Stopped on you · ${stops.length}</div>` + stops.map((i) => card(i, i.project, "stop")).join("") : ""}
      ${ageing.length ? `<div class="hsect">Idle but ageing · ${ageing.length}</div>` + ageing.map((i) => card(i, i.project, "age")).join("") : ""}
      ${!stops.length && !ageing.length ? `<div class="empty">Everything open has been touched in the last 3 days.</div>` : ""}`);
    crumb("Your move", "", "");
    for (const p of panes.values()) showPane(p, false);
    return;
  }

  const project = projects.find((p) => p.name === tab);
  const its = items(project);
  const sel = its.find((i) => i.key === selMap[tab]) || null;
  if (selMap[tab] && !sel) selMap[tab] = null;

  // rail: what needs you (a permission or a question, principle 1) above everything that's quiet
  // Needs you: longest wait first (alarm order). Sessions: most recently touched by you first (your last prompt,
  // else when it started), so what you haven't touched sinks on its own; ended and dead ones always last.
  const gone = (i) => i.who === "ended" || i.who === "dead";
  const needs = its.filter(isStopped).sort((a, b) => secs(b.since) - secs(a.since));
  const quiet = its.filter((i) => !isStopped(i)).sort((a, b) => (gone(a) - gone(b)) || (secs(touchTs(a)) - secs(touchTs(b))));
  railOrder = [...needs, ...quiet];   // what ⌘↑ / ⌘↓ step through
  // Principle 1 in the rail: colour only for what needs you (amber, red past STOP_HOT). Working is a hollow ring and
  // unread a solid blue dot, so they differ by shape, not only by motion. A finished turn you've seen gets no dot.
  const dotKind = (i) => isStopped(i) ? (secs(i.since) > STOP_HOT ? "needs hot" : "needs")
    : (i.who === "agent" || i.who === "starting") ? "work" : isUnseen(i) ? "unseen" : gone(i) ? "gone" : "none";
  const railRow = (i) => `<button class="ritem ${sel && sel.key === i.key ? "on" : ""} ${isUnseen(i) ? "new" : ""} ${isStopped(i) ? "needs" : ""}" data-item="${esc(i.key)}" title="${esc(i.st?.topic ? "Started as: " + startedAs(i.st, i.pane) : (i.st?.last_prompt || i.title))}">
        <span class="dot ${dotKind(i)}" title="${{ "needs": "Stopped on you", "needs hot": "Stopped on you", work: "Agent working", unseen: "Finished, not seen yet", gone: LBL[i.who], none: "" }[dotKind(i)]}"></span>
        <span class="nm"><span class="tl">${agentTag(agentOf(i.st || i.pane))}<span class="t">${esc(i.title)}</span></span><span class="s ${isStopped(i) ? "ask" : ""}" title="${esc(waitTip(i.st))}">${i.waiting ? "Waiting for your first prompt" : isStopped(i) ? esc(askText(i.st)) : esc(actionText(i))}${i.pane ? "" : " · outside app"}${disagree(i.st) ? " · ⚠" : ""}</span></span>
        <span class="age" style="color:${isStopped(i) ? (secs(i.since) > STOP_HOT ? "var(--st-red)" : "var(--st-amber)") : ({ g: "var(--st-green)", a: "var(--st-amber)", r: "var(--st-red)" })[health(i)] || "var(--mute)"}" title="${isStopped(i) ? "Stopped on you" : "Last touched by you"}">${age(isStopped(i) ? i.since : touchTs(i))}${!isStopped(i) && freshSummary(i.st) && Object.hasOwn(NEXT_LBL, i.st.next) ? `<b class="nxt ${i.st.next}">${NEXT_LBL[i.st.next]}</b>` : ""}</span>
      </button>`;
  // A workstream with two or more live sessions (D-050): a folder. Its state is its most urgent member's,
  // counting members stopped on you (they also stay listed under Needs you).
  const FOLDER_LBL = { needs: "Needs you", working: "Working", your_pick: "Your pick", your_move: "Your move", done: "Done" };
  // `next` comes from a status file, which anything on this Mac can write: only a known value reaches the HTML (D-058).
  const memberState = (i) => isStopped(i) ? "needs" : (i.who === "agent" || i.who === "starting") ? "working"
    : freshSummary(i.st) && Object.hasOwn(FOLDER_LBL, i.st.next) ? i.st.next : null;
  const folderUnit = (u) => {
    const w = u.ws, lead = u.members[0], stoppedHere = needs.filter((i) => wsOf(wsData, sidOf(i))?.id === w.id);
    const state = folderState([...stoppedHere, ...u.members], memberState);
    const title = w.title || lead.st?.topic || lead.title, n = u.members.length + stoppedHere.length;
    const line = (i) => isStopped(i) ? askText(i.st) : actionText(i);
    const head = `<button class="ritem fh" data-wsfold="${esc(w.id)}" aria-expanded="${!!w.open}" title="Workstream started ${ago(wsStarted(w))} ago">
        <svg class="chev ${w.open ? "o" : ""}" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2 L7 5 L3.5 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span class="nm"><span class="tl"><span class="t">${esc(title)}</span><span class="cnt">${n}</span></span>
          ${w.open ? "" : `<span class="vs">${u.members.map((i) => `<span class="v">${agentTag(agentOf(i.st || i.pane))}<span>${esc(line(i))}</span></span>`).join("")}</span>`}</span>
        <span class="age">${age(touchTs(lead))}${state ? `<b class="nxt ${state}">${FOLDER_LBL[state]}</b>` : ""}</span></button>`;
    if (!w.open) return `<div class="fold">${head}</div>`;
    const kid = (i) => `<button class="ritem child ${sel && sel.key === i.key ? "on" : ""} ${isUnseen(i) ? "new" : ""}" data-item="${esc(i.key)}" title="${esc(i.title)}">
        <span class="dot ${dotKind(i)}"></span><span class="nm"><span class="tl">${agentTag(agentOf(i.st || i.pane))}<span class="s strong">${esc(line(i))}</span></span></span>
        <span class="age">${age(touchTs(i))}${memberState(i) && memberState(i) !== "working" ? `<b class="nxt ${memberState(i)}">${FOLDER_LBL[memberState(i)]}</b>` : ""}</span></button>`;
    return `<div class="fold">${head}<div class="kids">${u.members.map(kid).join("")}</div></div>`;
  };
  const defA = defaultAgent(project.name);
  setHTML($("rail"), `<div class="phead"><div class="pname" data-summary="1" title="${esc(project.goal || project.path)}">${esc(project.name)}</div>
      <span class="padd"><button class="padd-new" data-new="${esc(project.name)}" title="New ${esc(agentName(defA))} session · ⌘T" aria-label="New ${esc(agentName(defA))} session">+</button><button class="padd-menu ${menuMode === "newsess" ? "open" : ""}" data-newmenu="1" aria-label="More ways to start a session" aria-haspopup="menu" aria-expanded="${menuMode === "newsess"}"><svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 3.5 L5 6.5 L8 3.5"/></svg></button></span></div>
    <div class="seg" role="tablist"><button role="tab" class="${(railMode[tab] || "sessions") === "sessions" ? "on" : ""}" data-rail="sessions">Sessions</button><button role="tab" class="${railMode[tab] === "files" ? "on" : ""}" data-rail="files">Files</button></div>
    ${railMode[tab] === "files" ? filesRail(project) : `${needs.length ? `<div class="sect needs">Needs you</div>` + needs.map(railRow).join("") : ""}
    <div class="sect">Sessions</div>
    ${(() => { const sg = suggestionsFor(project, its); if (!sg.length) return "";
      const bar = `<button class="sugbar" data-sugopen="1" aria-expanded="${!!sugOpen[tab]}">${sg.length} group${sg.length === 1 ? "" : "s"} suggested · ${sugOpen[tab] ? "Hide" : "Review"}</button>`;
      if (!sugOpen[tab]) return bar;
      return bar + sg.map((grp, n) => `<div class="sugblock"><div class="sughead">Same piece of work? <span class="sugbtns"><button class="ok" data-sugok="${n}">Group</button><button data-sugno="${n}">Not these</button></span></div>`
        + grp.map((i) => `<div class="sugrow">${agentTag(agentOf(i.st || i.pane))}<span>${esc(i.title)}</span></div>`).join("") + `</div>`).join(""); })()}
    ${wsUnits(quiet, wsData, sidOf, (i) => !gone(i)).map((u) => u.kind === "folder" ? folderUnit(u, needs) : railRow(u.item)).join("") || `<div class="goal">${needs.length ? "Nothing else open." : "No live sessions."}</div>`}
    ${(() => { const ended = endedFor(project); if (!ended.length) return ""; const open = !!endedOpen[project.name];
      return `<div class="rdiv"></div><button class="sect stoggle" data-endedtoggle="1" aria-expanded="${open}"><span class="caret">${open ? "▾" : "›"}</span>Recently ended (${ended.length})</button>`
        + (open ? ended.map((st) => `<div class="erow" title="${esc(st.last_prompt || "")}"><span class="nm"><span class="tl">${agentTag(agentOf(st))}<span class="t">${esc(titleOf(st))}</span></span><span class="s">ended ${age(st.last_event_at || st.since)} ago</span></span>
        <button class="rbtn" data-resume="${esc(st.session_id)}">Resume</button></div>`).join("") : ""); })()}`}
    <div class="railfoot"><button class="rfbtn" data-viewer="1" title="${fileFor(tab) ? "Show the files open beside this session" : "Pick a file to read beside this session"}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 H14 L19 8.5 V20.5 H6 Z"/><path d="M14 3.5 V8.5 H19"/><path d="M9 13 H16 M9 16.5 H14"/></svg><span>${fileFor(tab) ? "Show viewer" : "Open viewer"}</span>${fileFor(tab) ? "" : `<span class="mk">⌘P</span>`}</button>
    ${termDriver() ? `<button class="rfbtn" data-term="1" title="A shell in the side panel, beside ${sel?.pane ? "this session, in its folder" : "the project summary"}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7.5 10 L10.5 12.5 L7.5 15"/><path d="M12.5 15.5 H16.5"/></svg><span>${termsHere(project.name).length ? "Show terminal" : "Open terminal"}</span><span class="mk">⌃<span class="tick">\`</span></span></button>` : ""}
    <button class="rfbtn" data-browser="1" title="${browserDocked ? "Restore Chirograph to full width (keeps Chrome tabs open)" : "Dock Google Chrome on the right half beside Chirograph"}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.8 12 H20.2"/><path d="M12 3.5 C14.6 6 14.6 18 12 20.5 C9.4 18 9.4 6 12 3.5 Z"/></svg><span>${browserDocked ? "Undock Chrome" : "Dock Chrome"}</span><span class="mk">⌘B</span></button></div>`);

  // side panel: file viewer + this session's terminals, as tabs
  const ss = sideState(tab), terms = termsHere(tab), vf = fileFor(tab), vrel = vf?.rel, fset = fileSets.get(ownerOf(tab));
  if (fset?.fresh) { fset.fresh = false; ss.open = true; ss.active = "file"; }   // first look at a file this session asked to show
  let act = ss.active;
  if (act === "file" && !vrel) act = null;
  if (typeof act === "number" && !terms.some((p) => p.key === act)) act = null;
  if (act == null) act = vrel && ss.open ? "file" : terms[0]?.key ?? (vrel ? "file" : null);
  ss.active = act;
  const vOpen = ss.open && act != null;
  if ($("viewer").classList.contains("open") !== vOpen) $("viewer").classList.toggle("open", vOpen);
  $("viewgrip").style.display = vOpen ? "block" : "none";
  if (vOpen) {
    const oldTabs = $("stabs").querySelector(".stabscroll"), tabsX = oldTabs?.scrollLeft || 0;
    // tabs scroll inside the panel; + and Hide stay put
    setHTML($("stabs"), `<div class="stabscroll">` + (fset?.list || []).map((f) => { const k = fileKey(f), on = act === "file" && fset.cur === k;
        return `<button class="stab ${on ? "on" : ""}" data-sfile="${esc(k)}" title="${esc(f.root + "/" + f.rel)}"><span class="sn">${esc(f.rel.split("/").pop())}</span><span class="sx" data-sfclose="${esc(k)}" title="Close this file">×</span></button>`; }).join("")
      + terms.map((p, n) => `<button class="stab ${act === p.key ? "on" : ""}" data-stab="${p.key}" title="${esc(p.cwd)}"><span class="sn">${p.label ? esc(p.label) : "Terminal" + (terms.length > 1 ? " " + (n + 1) : "")}</span><span class="sx" data-tkill="${p.key}" title="End this terminal">×</span></button>`).join("") + `</div>`
      + (termDriver() ? `<button class="stab plus" data-tnew="1" title="New terminal ${sel?.pane ? "beside this session" : "in this project"}">+</button>` : "")
      + `<button class="stab" id="shide" data-shide="1" title="Hide the panel. Terminals keep running. ⌃\`">Hide ⟩</button>`);
    const tabsEl = $("stabs").querySelector(".stabscroll"), actKey = tab + "|" + (act === "file" ? fileKey(vf) : act);
    if (tabsEl !== oldTabs) tabsEl.scrollLeft = tabsX;   // a re-render keeps the scroll position
    if (stabShown !== actKey) { stabShown = actKey; tabsEl.querySelector(".stab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }
    $("vfile").style.display = act === "file" ? "flex" : "none";
    $("tpanes").style.display = typeof act === "number" ? "block" : "none";
  }
  if (vOpen && act === "file") {
    $("vpath").textContent = "\u200e" + vrel;   // the path is cut from the left (rtl); the mark keeps a leading dot in place
    const from = vf.root === project.path ? "" : projectOf(vf.root)?.name || vf.root;
    $("vfrom").textContent = from; $("vfrom").style.display = from ? "" : "none"; $("vpath").title = vf.root + "/" + vrel;
    if (viewer.key !== fileKey(vf)) { viewer.key = fileKey(vf); loadViewer(project, true); }
  }

  // main
  $("summary").style.display = sel ? "none" : "block";
  $("session").style.display = sel ? "flex" : "none";
  for (const p of panes.values()) showPane(p, isAgent(p.agent) ? !!(sel && sel.pane === p) : vOpen && p.key === act);
  requestAnimationFrame(() => { if (vOpen && typeof act === "number") panes.get(act)?.fit.fit(); });

  if (!sel) {
    const x = projState(project), a = its.filter((i) => i.who === "agent" || i.who === "starting");
    const healthy = x.its.filter((i) => !isStopped(i) && health(i) === "g");
    if (document.activeElement?.closest?.("#summary .onboard")) { crumb(project.name, "summary", ""); return; }   // typing in the card
    setHTML($("summary"), `<h2>${esc(project.name)}</h2><div class="sub">${esc(project.goal || "")}</div>${onboardCard(project)}
      <div class="stats">
        <div class="stat"><b style="color:var(--st-red)">${x.stops.length}</b><span>stopped on you${x.stops.length ? " · longest " + age(x.stopSince) : ""}</span></div>
        <div class="stat"><b style="color:${x.red ? "var(--st-red)" : "var(--st-amber)"}">${x.ageing.length}</b><span>idle, ageing${x.ageing.length ? " · oldest " + age(x.oldestTouch) : ""}</span></div>
        <div class="stat"><b style="color:var(--st-green)">${healthy.length}</b><span>healthy</span></div>
        <div class="stat"><b style="color:${COL.agent}">${a.length}</b><span>agent moving</span></div>
      </div>
      ${x.stops.map((i) => card(i, project.name, "stop")).join("")}
      ${x.its.filter((i) => !isStopped(i)).sort((p, q) => secs(touchTs(q)) - secs(touchTs(p))).map((i) => card(i, project.name, "age")).join("") || (x.stops.length ? "" : `<div class="empty">No live sessions in this project.</div>`)}
      <button class="primary" data-new="${esc(project.name)}">New session in ${esc(project.name)}</button>`);
    crumb(project.name, "summary", "");
    return;
  }

  const st = sel.st;
  // Header: what it is and where it stands, in words; details live in the ⋯ menu.
  const stopped = isStopped(sel), pct = st?.ctx?.used_percentage;
  // Words are escaped; age() is a live <time> element that refresh.js keeps current between redraws.
  const status = sel.waiting ? "Waiting for your first prompt"
    : stopped ? `${esc(askText(st))} · ${age(sel.since)}`
    : sel.who === "agent" || sel.who === "starting" ? `${esc(st?.doing || "Working")} · ${age(sel.since)}`
    : sel.who === "me" ? `${esc(st?.last_action || "Finished")} · ${age(sel.since)} ago`
    : `${esc(LBL[sel.who])}${sel.since ? " · " + age(sel.since) + " ago" : ""}`;
  setHTML($("shead"), `${agentTag(agentOf(st || sel.pane))}<span class="title" title="${esc(st?.last_prompt || "")}">${esc(sel.title)}</span>
    ${pct >= 80 ? ctxChip(st) : ""}
    <span class="hstate ${stopped ? "needs" : sel.who === "agent" || sel.who === "starting" ? "busy" : ""}" title="${esc(waitTip(st))}">${status}</span>
    <button class="hmore ${menuMode === "sess" ? "open" : ""}" data-sessmenu="1" aria-label="Session details and End" aria-haspopup="menu" aria-expanded="${menuMode === "sess"}"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>`);
  $("panes").style.display = sel.pane ? "block" : "none";
  $("outside").style.display = sel.pane ? "none" : "flex";
  if (!sel.pane) {
    setHTML($("outside"), `<span class="k">Running outside Chirograph</span>
      <span class="h">This session lives in another terminal (VS Code or Terminal), pid ${esc(st?.pid ?? "?")}.</span>
      <span>Chirograph can't attach to a terminal it didn't start. <b>Move here</b> ends this session's process in that terminal (the conversation is kept) and resumes it inside Chirograph with <code>claude --resume</code>.</span>
      ${st?.pid && st.alive !== false ? `<span><button class="primary" data-move="${esc(st.session_id)}" data-pid="${esc(st.pid)}">Move here</button> <span id="moveerr" style="color:var(--st-warn)"></span></span>`
        : st ? `<span><button class="primary" data-move="${esc(st.session_id)}" data-pid="0">Resume here</button> <span id="moveerr" style="color:var(--st-warn)"></span></span>` : ""}`);
  } else {
    requestAnimationFrame(() => { sel.pane.fit.fit(); });
  }
  crumb(project.name, sel.title, st ? st.session_id.slice(0, 8) : "starting");
}

// Context-window usage from the status line wrapper. Amber past 60%, red past 80%.
function ctxChip(st) {
  const c = st?.ctx; if (!c || c.used_percentage == null) return "";
  const pct = Math.round(c.used_percentage);
  const col = pct >= 80 ? "var(--st-warn)" : pct >= 60 ? "var(--st-amber)" : "var(--mute)";
  const size = c.context_window_size >= 1e6 ? (c.context_window_size / 1e6) + "M" : Math.round(c.context_window_size / 1e3) + "k";
  const tip = `${(c.total_input_tokens ?? 0).toLocaleString()} of ${c.context_window_size?.toLocaleString()} tokens${c.model ? " · " + c.model : ""} · as of ${c.ts?.slice(11, 16)} UTC`;
  return `<span class="chip" style="color:${col}" title="${esc(tip)}">${pct}% of ${size} context</span>`;
}

function ctxText(st) {
  const c = st?.ctx; if (!c || c.used_percentage == null) return "";
  const size = c.context_window_size >= 1e6 ? (c.context_window_size / 1e6) + "M" : Math.round(c.context_window_size / 1e3) + "k";
  return `Context: ${Math.round(c.used_percentage)}% of ${size} used${c.model ? " · " + c.model : ""}`;
}

function card(i, projectName, kind) {
  const ageTs = kind === "age" ? touchTs(i) : i.since;
  const col = kind === "stop" ? (secs(i.since) > STOP_HOT ? "var(--st-red)" : "var(--st-gold)")
    : kind === "age" ? (health(i) === "r" ? "var(--st-red)" : "var(--st-amber)")
    : (i.who === "me" ? "var(--st-gold)" : COL[i.who]);
  return `<button class="card" data-go="${esc(projectName)}" data-item="${esc(i.key)}">
    <span class="big" style="color:${col}">${age(ageTs)}</span>
    <span><span class="meta">${agentTag(agentOf(i.st || i.pane))} ${esc(projectName)}${isArchived(projectName) ? " (archived)" : ""} · ${isStopped(i) ? `Waiting on you${waitText(i.st) ? " · " + esc(waitText(i.st)) : ""}` : esc(actionText(i))}${i.pane ? "" : " · outside app"}</span>
    <span class="ttl">${esc(i.st?.last_prompt || i.title)}</span></span></button>`;
}
function crumb(a, b, c) {
  for (const [el, value] of [[$("c1"), a], [$("c2"), b], [$("c3"), c]])
    if (el.textContent !== value) el.textContent = value;
}

// ---------- events ----------
// Onboarding card fields: keep values in `ob` as they change.
const obInput = (e) => {
  const f = e.target.closest?.("[data-obf]"); if (!f) return;
  const card = f.closest("[data-ob]"); const v = ob[card.dataset.ob]; if (!v) return;
  v[f.dataset.obf] = f.value; v.err = null;
};
document.addEventListener("input", obInput);
document.addEventListener("change", obInput);
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.closest?.("[data-obf]")) { saveOnboard(e.target.closest("[data-ob]").dataset.ob, false); e.preventDefault(); }
});
document.addEventListener("click", (e) => {
  const obs = e.target.closest("[data-obsave],[data-obskip]");
  if (obs) { saveOnboard(obs.closest("[data-ob]").dataset.ob, !!obs.dataset.obskip); return; }
  const ar = e.target.closest("[data-archive]"); if (ar) { rememberClosed({ kind: "archive", name: ar.dataset.archive }); setArchived(ar.dataset.archive, true); return; }
  const un = e.target.closest("[data-unarchive]"); if (un) { setArchived(un.dataset.unarchive, false); return; }
  if (e.target.closest("[data-addproject]")) { addErr = null; menuMode = null; render(); addProject(); return; }
  const bm = e.target.closest("[data-brandmenu]"); if (bm) { addErr = null; menuMode = menuMode === "brand" ? null : "brand"; render(); return; }
  if (e.target.closest("[data-newmenu]")) { menuMode = menuMode === "newsess" ? null : "newsess"; render(); return; }
  if (e.target.closest("[data-sessmenu]")) { menuMode = menuMode === "sess" ? null : "sess"; render(); return; }
  if (e.target.closest("#archmenu .mi")) menuMode = null;   // choosing an item closes the menu; its own handler runs below
  const hz = e.target.closest("[data-hz]");
  if (hz) { const k = htmlPage.key, box = $("vbody").clientWidth, cur = htmlZoom.get(k) ?? "fit";
    const now = cur === "fit" ? (htmlPage.width > box ? box / htmlPage.width : 1) : cur, v = hz.dataset.hz;
    htmlZoom.set(k, v === "fit" ? "fit" : v === "1" ? 1 : Math.min(3, Math.max(0.2, Math.round((now + (v === "+" ? 0.1 : -0.1)) * 10) / 10)));
    applyHtmlZoom(); return; }
  const hs = e.target.closest("[data-htmlscripts]");
  if (hs) { const k = hs.dataset.htmlscripts; htmlScripts.has(k) ? htmlScripts.delete(k) : htmlScripts.add(k); viewer = { key: null, mtime: 0 }; render(); return; }
  const cp = e.target.closest("[data-copy]"); if (cp) { navigator.clipboard?.writeText(cp.dataset.copy).catch(() => {}); render(); return; }
  const et = e.target.closest("[data-endedtoggle]"); if (et) { endedOpen[tab] = !endedOpen[tab]; try { sessionStorage.setItem("cg-ended-open", JSON.stringify(endedOpen)); } catch {} render(); return; }
  if (e.target.closest("[data-search]")) { menuMode = null; render(); swOpen("go"); return; }
  if (e.target.closest("[data-openfile]")) { menuMode = null; render(); swOpen("files"); return; }
  if (e.target.closest("[data-undo]")) { menuMode = null; render(); undoClose(); return; }
  const ic = e.target.closest("[data-idle]"); if (ic) { idleOpen = !idleOpen; try { sessionStorage.setItem("cg-idle-open", idleOpen ? "1" : "0"); } catch {} render(); return; }
  const t = e.target.closest("[data-tab]"); if (t) { tab = t.dataset.tab; menuMode = null; render(); return; }
  if (menuMode && !e.target.closest("#archmenu")) { menuMode = null; render(); }
  const os = e.target.closest("[data-ovstate]");
  if (os) { const pr = projects.find((p) => p.name === os.dataset.ovstate); if (pr) { tab = pr.name; openFile(pr, os.dataset.file); } return; }
  const og = e.target.closest("[data-ovgo]"); if (og) { tab = og.dataset.ovgo; render(); return; }
  const orow = e.target.closest("[data-ovrow]"); if (orow) { ov.open = ov.open === orow.dataset.ovrow ? null : orow.dataset.ovrow; render(); return; }
  const tk = e.target.closest("[data-tkill]"); if (tk) { rememberPane(Number(tk.dataset.tkill)); closePane(Number(tk.dataset.tkill)); return; }
  if (e.target.closest("[data-tnew]")) { openTerminal(tab, true); return; }
  if (e.target.closest("[data-viewer]")) { openViewer(); return; }
  if (e.target.closest("[data-term]")) { openTerminal(tab); return; }
  if (e.target.closest("[data-browser]")) { addErr = null; menuMode = null; toggleBrowser(); return; }
  if (e.target.closest("[data-shide]")) { sideState(tab).open = false; render(); return; }
  const sb = e.target.closest("[data-stab]");
  if (sb) { const ss = sideState(tab); ss.open = true; ss.active = sb.dataset.stab === "file" ? "file" : Number(sb.dataset.stab); render();
    if (typeof ss.active === "number") panes.get(ss.active)?.term.focus(); return; }
  const n = e.target.closest("[data-new]"); if (n) { newSession(n.dataset.new, { agent: n.dataset.agent || null }); return; }
  if (e.target.closest("[data-sugopen]")) { sugOpen[tab] = !sugOpen[tab]; render(); return; }
  const so = e.target.closest("[data-sugok]"), sn = e.target.closest("[data-sugno]");
  if (so || sn) { const pr = projects.find((p) => p.name === tab), grp = pr && suggestionsFor(pr, items(pr))[Number((so || sn).dataset.sugok ?? (so || sn).dataset.sugno)];
    if (grp) { const ids = grp.map(sidOf);
      saveWs(so ? addSessions(wsData, tab, ids, "suggested") : { ...wsData, dismissed: [...(wsData.dismissed || []), sugKey(ids)] }); }
    return; }
  const wf = e.target.closest("[data-wsfold]"); if (wf) { const w = wsData.workstreams.find((x) => x.id === wf.dataset.wsfold); if (w) saveWs(wsSetOpen(wsData, w.id, !w.open)); return; }
  const sa = e.target.closest("[data-second]"); if (sa) { const src = selectedItem(tab); menuMode = null; if (src) spawnBeside(src, sa.dataset.second, "second_agent"); render(); return; }
  const co = e.target.closest("[data-continue]"); if (co) { const src = selectedItem(tab); menuMode = null; if (src) spawnBeside(src, agentOf(src.st || src.pane), "continued"); render(); return; }
  const gw = e.target.closest("[data-groupwith]"); if (gw) { const src = selectedItem(tab); menuMode = null; if (src && sidOf(src)) saveWs(addSessions(wsData, tab, [sidOf(src), gw.dataset.groupwith], "grouped")); else render(); return; }
  const wr = e.target.closest("[data-wsremove]"); if (wr) { menuMode = null; saveWs(removeSession(wsData, wr.dataset.wsremove)); return; }
  const c = e.target.closest("[data-close]"); if (c) { rememberPane(Number(c.dataset.close)); closePane(Number(c.dataset.close)); return; }
  const mv = e.target.closest("[data-move]"); if (mv) { moveHere(mv.dataset.move, Number(mv.dataset.pid), mv); return; }
  const rs = e.target.closest("[data-resume]");
  if (rs) { const st = statuses.find((x) => x.session_id === rs.dataset.resume); const pr = st && projectOf(st.cwd);
    if (pr) newSession(pr.name, { resume: st.session_id, cwd: st.cwd, label: titleOf(st), agent: agentOf(st) }); return; }
  const pk = e.target.closest("[data-picker]"); if (pk) { newSession(pk.dataset.picker, { picker: true, agent: pk.dataset.agent || null }); return; }
  const rm = e.target.closest("[data-rail]"); if (rm) { railMode[tab] = rm.dataset.rail; render(); return; }
  const dr = e.target.closest("[data-dir]"); if (dr) { const k = tab + ":" + dr.dataset.dir; openDirs.has(k) ? openDirs.delete(k) : openDirs.add(k); render(); return; }
  const fl = e.target.closest("[data-file]"); if (fl) { const pr = projects.find((p) => p.name === tab); if (pr) openFile(pr, fl.dataset.file, fl.dataset.root); return; }
  if (e.target.closest("#vclose")) { const set = fileSets.get(ownerOf(tab)); if (set?.cur) closeFile(ownerOf(tab), set.cur); viewer = { key: null, mtime: 0 }; render(); return; }
  const sfc = e.target.closest("[data-sfclose]"); if (sfc) { closeFile(ownerOf(tab), sfc.dataset.sfclose); viewer = { key: null, mtime: 0 }; render(); return; }
  const sf = e.target.closest("[data-sfile]"); if (sf) { const set = fileSets.get(ownerOf(tab)); if (set) set.cur = sf.dataset.sfile; const ss = sideState(tab); ss.open = true; ss.active = "file"; render(); return; }
  if (e.target.closest("#vcode")) { const f = fileFor(tab); if (f) invoke("open_in_editor", { root: f.root, rel: f.rel }).catch((er) => console.warn(er)); return; }
  const va = e.target.closest("#vbody a[href]");
  if (va) {
    e.preventDefault();
    const href = va.getAttribute("href");
    if (/^(https?:|mailto:)/i.test(href)) { openExt(href); return; }
    if (href.startsWith("#")) { document.getElementById(href.slice(1))?.scrollIntoView(); return; }
    const pr = projects.find((p) => p.name === tab); if (!pr) return;
    const f = fileFor(tab); if (!f) return;
    const base = f.rel.split("/").slice(0, -1);
    for (const part of decodeURIComponent(href.split("#")[0]).split("/")) { if (part === "..") base.pop(); else if (part && part !== ".") base.push(part); }
    openFile(pr, base.join("/"), f.root);
    return;
  }
  const s = e.target.closest("[data-summary]"); if (s) { selMap[tab] = null; render(); return; }
  const it = e.target.closest("[data-item]");
  if (it) {
    if (it.dataset.go) { if (isArchived(it.dataset.go)) { setArchived(it.dataset.go, false); } tab = it.dataset.go; }
    selMap[tab] = it.dataset.item; render();
    const p = [...panes.values()].find((x) => "pane:" + x.key === it.dataset.item); p?.term.focus();
  }
});
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") { cycleTab(e.shiftKey ? -1 : 1); e.preventDefault(); return; }   // ⌃Tab / ⌃⇧Tab
  if (e.ctrlKey && !e.metaKey && e.code === "Backquote") { toggleTerminal(); e.preventDefault(); return; }
  if (!e.metaKey) return;
  if (isSessionStep(e)) {
    if (sw.el?.style.display === "flex" || inTextField(e.target) || !projects.some((p) => p.name === tab)) return;
    cycleSession(e.key === "ArrowDown" ? 1 : -1); e.preventDefault(); e.stopPropagation(); return;
  }
  if (e.code === "KeyT" && e.shiftKey && !e.altKey) { undoClose(); e.preventDefault(); e.stopPropagation(); return; }
  if (e.key === "k" && !e.shiftKey && !e.altKey) { if (sw.el?.style.display === "flex" && sw.mode === "go") swClose(); else swOpen("go"); e.preventDefault(); e.stopPropagation(); return; }
  if (e.key === "p" && !e.shiftKey && !e.altKey) { if (sw.el?.style.display === "flex" && sw.mode === "files") swClose(); else swOpen("files"); e.preventDefault(); e.stopPropagation(); return; }
  if (e.key.toLowerCase() === "b" && !e.shiftKey && !e.altKey) { addErr = null; menuMode = null; toggleBrowser(); e.preventDefault(); e.stopPropagation(); return; }
  if (e.key === "0") { tab = "overview"; menuMode = null; render(); e.preventDefault(); return; }
  if (/^[1-9]$/.test(e.key)) {
    const names = ["home", ...visible().map((p) => p.name)], t = names[Number(e.key) - 1];
    if (t) { tab = t; render(); e.preventDefault(); }
  } else if (e.key === "t" && tab && tab !== "home" && tab !== "overview") { newSession(tab); e.preventDefault(); }
}, true);
// Full screen hides the window's traffic lights, so the strip gives their space back.
const markFullscreen = () => document.documentElement.classList.toggle("fullscreen", window.innerWidth === screen.width && window.innerHeight === screen.height);
markFullscreen();
window.addEventListener("resize", markFullscreen);
window.addEventListener("resize", () => { for (const p of panes.values()) if (p.el.classList.contains("on")) p.fit.fit(); });

// ---------- the sidebar's width: drag its edge (200–480 px, remembered), double-click to reset, drag nearly
// shut or ⌃⌘S to hide it. Visible terminals refit as it moves. ----------
const RAIL_KEY = "cg-rail", RAIL_DEFAULT = 250, RAIL_MIN = 200, RAIL_MAX = 480;
const railPref = (() => { try { return JSON.parse(localStorage.getItem(RAIL_KEY) || "{}"); } catch { return {}; } })();
const refitVisible = () => { for (const p of panes.values()) if (p.el.classList.contains("on")) p.fit.fit(); };
function applyRail() {
  document.documentElement.style.setProperty("--railw", (railPref.w || RAIL_DEFAULT) + "px");
  document.documentElement.classList.toggle("railhidden", !!railPref.hidden);
  try { localStorage.setItem(RAIL_KEY, JSON.stringify(railPref)); } catch {}
  requestAnimationFrame(refitVisible);
}
applyRail();
$("railgrip").addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const grip = e.currentTarget, x0 = e.clientX, w0 = $("rail").getBoundingClientRect().width;
  grip.setPointerCapture(e.pointerId); grip.classList.add("dragging"); document.body.classList.add("resizing");
  let frame = 0;
  const move = (ev) => {
    const w = w0 + ev.clientX - x0;
    if (w < RAIL_MIN - 60) { railPref.hidden = true; }
    else { railPref.hidden = false; railPref.w = Math.max(RAIL_MIN, Math.min(RAIL_MAX, Math.round(w))); }
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; applyRail(); });
  };
  const up = () => { grip.removeEventListener("pointermove", move); grip.classList.remove("dragging"); document.body.classList.remove("resizing"); applyRail(); };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", up, { once: true });
  grip.addEventListener("pointercancel", up, { once: true });
});
// The side panel's width, the same way: drag its left edge (the session keeps at least 320 px), double-click
// to reset to half, drag it nearly shut to hide the panel (as its "Hide ⟩" does).
const VIEW_KEY = "cg-viewer", VIEW_MIN = 320, CENTER_MIN = 320;
const viewPref = (() => { try { return JSON.parse(localStorage.getItem(VIEW_KEY) || "{}"); } catch { return {}; } })();
function applyView() {
  if (viewPref.w) document.documentElement.style.setProperty("--viewerw", viewPref.w + "px");
  else document.documentElement.style.removeProperty("--viewerw");
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(viewPref)); } catch {}
  requestAnimationFrame(refitVisible);
}
applyView();
$("viewgrip").addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const grip = e.currentTarget, x0 = e.clientX, w0 = $("viewer").getBoundingClientRect().width, room = $("main").getBoundingClientRect().width;
  grip.setPointerCapture(e.pointerId); grip.classList.add("dragging"); document.body.classList.add("resizing");
  let frame = 0, hide = false;
  const move = (ev) => {
    const w = w0 - (ev.clientX - x0);
    hide = w < VIEW_MIN - 80;
    if (!hide) viewPref.w = Math.round(Math.max(VIEW_MIN, Math.min(room - CENTER_MIN, w)));
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; applyView(); });
  };
  const up = () => {
    grip.removeEventListener("pointermove", move); grip.classList.remove("dragging"); document.body.classList.remove("resizing");
    if (hide && tab && tab !== "home" && tab !== "overview") { sideState(tab).open = false; render(); }
    applyView();
  };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", up, { once: true });
  grip.addEventListener("pointercancel", up, { once: true });
});
$("viewgrip").addEventListener("dblclick", () => { delete viewPref.w; applyView(); });
$("railgrip").addEventListener("dblclick", () => { railPref.w = RAIL_DEFAULT; railPref.hidden = false; applyRail(); });
window.addEventListener("keydown", (e) => {   // ⌃⌘S: Show/Hide Sidebar, the macOS convention
  if (e.ctrlKey && e.metaKey && !e.altKey && e.code === "KeyS") { railPref.hidden = !railPref.hidden; applyRail(); e.preventDefault(); e.stopPropagation(); }
}, true);

// ---------- ⌘K: in palette.js ----------
// ---------- survive relaunch: remember open sessions, resume them on start ----------
let restored = false, lastSaved = "";
let deferred = [];                // saved sessions skipped at start because they were running elsewhere
async function persistOpen() {
  if (!restored) return;                       // never overwrite the list before it has been restored
  const list = snapshot(panes.values(), statuses, titleOf);
  // Keep deferred entries until they are open here, so a later launch can still resume them.
  deferred = deferred.filter((d) => !list.some((x) => x.session_id === d.session_id));
  list.push(...deferred);
  const json = JSON.stringify(list);
  if (json !== lastSaved) { await invoke("save_open", { list }); lastSaved = json; }
}

let lastPollKey;
async function poll() {
  try {
    const [next, titles] = await Promise.all([invoke("sessions"), invoke("tmux_titles").catch(() => tmuxTitles)]);
    statuses = next;
    tmuxTitles = titles;
    const rebound = reconcileSessions();
    joinPendingWorkstreams();
    await loadSuggestions();
    // Compare cleaned titles for attached panes only. Raw titles include spinner frames.
    const key = sessionKey(statuses, [...panes.values()].map(agentTitle));
    if (rebound || key !== lastPollKey || Date.now() >= transitionAt) {
      render();
      lastPollKey = key;
    }
    await persistOpen();
    keepAwake();
  } catch (e) { console.warn(e); }
}

// D-056: hold the Mac awake while an agent works. Renewed every poll while wanted (the backend's lock is a lease),
// released once when no longer wanted.
let awake = false;
function keepAwake() {
  const live = [...panes.values()];
  const want = wantsAwake(statuses.map((st) => {
    const pane = live.find((p) => p.sid && p.sid === st.session_id), c = caps(agentOf(st));
    return { who: sessionWho(st, pane, c.includes("pid"), c.includes("session_end")), lastEvent: st.last_event_at, lastOut: pane?.lastOut };
  }));
  if (want || awake) invoke("keep_awake", { on: want }).then((held) => { awake = !!held; }).catch(() => {});
}

function refreshClock() {
  for (const id of ["strip", "archmenu", "rail", "summary", "home", "shead", "vmeta"]) refreshAges($(id));
  if (sw.el?.style.display === "flex") refreshAges(sw.list);
  if (tipTab && $("tabtip").style.display === "block") showTip(tipTab);
}

function onReturn() {
  if (document.hidden || !document.hasFocus()) return;
  if (isUnseen(selectedItem(tab)) || Date.now() >= transitionAt) render();
  refreshClock();
}

async function restoreOpen() {
  const list = await invoke("load_open");
  let first = null;
  for (const o of list) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(o.session_id || "") || !caps(agentOf(o)).includes("resume") || !projects.some((p) => p.name === o.project)) continue;
    const action = restoreAction(o, list, [...panes.values()], statuses, caps);
    if (action === "skip") continue;
    if (action === "defer") { deferred.push(o); continue; }
    if (action !== "resume") { bindPane(action, o.session_id); continue; }
    await newSession(o.project, { resume: o.session_id, cwd: o.cwd, label: o.label, agent: agentOf(o) });
    first = first || o.project;
  }
  if (first) { tab = first; render(); }
  restored = true;
}

// Page reloads (dev hot reload) keep the tab and selection; PTYs survive in the Rust process.
// Pane keys are renumbered on reload, so selections are saved by PTY id, which is stable.
function saveView() {
  const sel = {};
  for (const [proj, k] of Object.entries(selMap)) {
    const p = k && k.startsWith("pane:") ? panes.get(Number(k.slice(5))) : null;
    sel[proj] = p ? "pty:" + p.id : k;
  }
  const sd = {};
  for (const [proj, v] of Object.entries(side)) sd[proj] = { open: v.open, active: typeof v.active === "number" ? (panes.get(v.active) ? "pty:" + panes.get(v.active).id : null) : v.active };
  try { sessionStorage.setItem("cg-view", JSON.stringify({ tab, sel, side: sd })); } catch {}
}
function loadView() {
  let v = null; try { v = JSON.parse(sessionStorage.getItem("cg-view") || "null"); } catch {}
  if (!v) return null;
  const sel = {};
  for (const [proj, k] of Object.entries(v.sel || {})) {
    if (k && k.startsWith("pty:")) { const p = [...panes.values()].find((x) => x.id === Number(k.slice(4))); sel[proj] = p ? "pane:" + p.key : null; }
    else sel[proj] = k;
  }
  const sd = {};
  for (const [proj, x] of Object.entries(v.side || {})) {
    let a = x.active;
    if (typeof a === "string" && a.startsWith("pty:")) a = [...panes.values()].find((p) => p.id === Number(a.slice(4)))?.key ?? null;
    sd[proj] = { open: !!x.open, active: a };
  }
  return { tab: v.tab, selMap: sel, side: sd };
}

// Agents hosted in tmux outlive the app (D-029). After a restart, attach a viewer to each one still running;
// only sessions that aren't running anywhere get resumed (restoreOpen).
async function tmuxReattach() {
  let live = [];
  try { live = await invoke("tmux_sessions"); } catch (e) { console.warn(e); return; }
  for (const s of live) {
    if ([...panes.values()].some((p) => p.tmux === s.name)) continue;   // already attached (page reload)
    const m = s.meta || {};
    if (!m.project || !projects.some((p) => p.name === m.project)) continue;
    await newSession(m.project, { tmux: s.name, agent: m.agent || null, label: m.label || null, cwd: m.cwd || null, sid: m.sid || null, reveal: false });
  }
}

async function attachExisting() {
  const live = await invoke("pty_list");
  for (const info of live) {
    const proj = info.meta?.project && projects.some((p) => p.name === info.meta.project) ? info.meta.project : null;
    if (!proj) continue;
    await newSession(proj, { attach: info, label: info.meta.label, cwd: info.meta.cwd });
  }
  return live.length;
}

(async () => {
  setInterval(saveView, 1000);
  startFiles();
  invoke("set_appearance", { pref: appearPref }).catch(() => {});
  invoke("browser_status").then((st) => { if (st?.docked) { browserDocked = true; render(); } }).catch(() => {});
  applyTheme();
  projects = await invoke("projects");
  try { wsData = await invoke("load_workstreams"); } catch (e) { console.warn("workstreams need the newer backend; restart the app", e); }
  try { const ds = await invoke("drivers"); if (ds.length) drivers = ds; } catch (e) { console.warn(e); }
  tab = projects.find((p) => !p.archived)?.name ?? "home";
  await poll();
  await attachExisting();
  await tmuxReattach();
  reconcileSessions();
  const view = loadView();
  if (view) { tab = view.tab; Object.assign(selMap, view.selMap || {}); Object.assign(side, view.side || {}); render(); }
  await restoreOpen();   // skips sessions just re-attached; resumes or defers the rest
  render();
  pollRequests();
  window.addEventListener("focus", onReturn);
  document.addEventListener("visibilitychange", onReturn);
  setInterval(refreshClock, 15000);
  setTimeout(async function refresh() { await poll(); setTimeout(refresh, 1500); }, 1500);
  loadOverview();
  setInterval(loadOverview, 300000);
})();


// Setters for state that the modules assign (an imported binding is read-only).
export function setTab(v) { tab = v; }
export function setViewer(v) { viewer = v; }
export function setMenuMode(v) { menuMode = v; }
export function setAddErr(v) { addErr = v; }
export function setWsData(v) { wsData = v; }
