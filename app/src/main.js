import { sessionKey, nextTransition, stopped, H72, HOT_SECS, STOP_HOT, START_MS, millis, secs, ago, age, setHTML, refreshAges } from "./refresh.js";
import { sessionMatch, agentOf, folders, locate, reconcile, restoreAction, sessionWho, snapshot, stepSession } from "./sessions.js";
import { empty as wsEmpty, wsOf, addSessions, removeSession, setOpen as wsSetOpen, units as wsUnits, folderState, startedAt as wsStarted } from "./workstreams.js";
// Chirograph spike shell, laid out per the design board (Tabs.dc.html):
// top tabs = "Your move" + one tab per project; inside a project, a rail of its sessions,
// the selected session's real terminal in the centre. No persistence, no workstream model (Phase 1).
import { invoke, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { setGpu } from "./gpu.js";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { marked } from "marked";
import DOMPurify from "dompurify";

// Links in terminal output open in the default browser (Rust side allows http/https/mailto/file only).
// file:// links to something inside a project open in Chirograph's viewer; everything else goes out.
const openExt = (uri) => {
  if (/^file:\/\//i.test(uri)) {
    const path = decodeURIComponent(uri.replace(/^file:\/\/(localhost)?/i, "").split("#")[0]);
    if (openAbsolute(path)) return;
  }
  invoke("open_external", { url: uri }).catch((e) => console.warn(e));
};

const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// Status colours, dark enough for text on white in Light, bright enough on graphite in Dark.
const COL_LIGHT = { terminal: "#6C6C71", me: "#B25000", agent: "#0066CC", starting: "#0066CC", dead: "#8E8E93", ended: "#8E8E93", unknown: "#8E8E93" };
const COL_DARK = { terminal: "#A1A1A6", me: "#FFB340", agent: "#64A8FF", starting: "#64A8FF", dead: "#8E8E93", ended: "#8E8E93", unknown: "#8E8E93" };
let COL = COL_LIGHT;
// ---------- appearance: System (follow macOS) / Light / Dark, chosen in View › Appearance ----------
const APPEAR_KEY = "cg-appearance";
let appearPref = (() => { try { return localStorage.getItem(APPEAR_KEY) || "system"; } catch { return "system"; } })();
const darkMQ = matchMedia("(prefers-color-scheme: dark)");
const themeMode = () => appearPref === "system" ? (darkMQ.matches ? "dark" : "light") : appearPref;
const TERM_THEME = {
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
const waitText = (st) => { const w = st?.who === "me" && st?.wait; if (!w) return "";
  return w.tool ? `${w.tool}${w.target ? " · " + w.target : ""}` : (w.message || ""); };
// What a stopped session asks of you, as one line: "Approve · Write main.js", "Answer · which branch?".
const askText = (st) => { const w = st?.wait, verb = st?.reason === "question" ? "Answer" : "Approve";
  if (w?.tool) return `${verb} · ${w.tool}${w.target ? " " + (w.target.length > 48 ? "…" + w.target.slice(-46) : w.target) : ""}`;
  return w?.message ? `${verb} · ${w.message}` : (st?.reason === "question" ? "Answer a question" : "Approve a permission"); };
const waitTip = (st) => { const w = st?.wait; return w ? [w.message, w.tool && w.target ? `${w.tool}: ${w.target}` : ""].filter(Boolean).join("\n") : ""; };
const LBL = { terminal: "Terminal", me: "Finished", agent: "Agent moving", starting: "Starting", dead: "Dead · no SessionEnd", ended: "Ended", unknown: "Unknown" };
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
function titleOf(st, pane) {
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

let projects = [], statuses = [];
let drivers = [{ name: "claude" }];   // installed agent drivers (D-019); refreshed at startup
// Which agent a session belongs to, shown as a small tag. Tinted by the driver's model family, so a new
// driver gets a tag (neutral if its family is unknown) without any change here.
const FAMILY_TINT = { anthropic: "fam-anthropic", openai: "fam-openai", google: "fam-google" };
// A driver with an icon (drivers/icons/*.svg, checked by the Rust side) shows it, like Rex's tabs; one without shows its name.
const agentTag = (name) => { const d = drivers.find((x) => x.name === name);
  // A one-colour icon (currentColor) is inlined so it follows the theme. A coloured one is drawn as an image:
  // its gradients, masks and filters use ids, which would collide when the same icon appears in several tabs.
  if (d?.icon) return `<span class="agicon" title="${esc(name)} session" aria-label="${esc(name)}">${d.icon.includes("currentColor") ? d.icon
    : `<img alt="" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(d.icon)}">`}</span>`;
  const fam = d?.family || (name === "claude" ? "anthropic" : "");
  return `<span class="agtag ${FAMILY_TINT[fam] || ""}" title="${esc(name)} session">${esc(name)}</span>`; };
const caps = (name) => drivers.find((d) => d.name === name)?.capabilities || (name === "claude" ? ["resume", "pid"] : []);
const isAgent = (name) => caps(name).length > 0;   // status files and sessions written before drivers have no agent: Claude
const agentName = (name) => ({ claude: "Claude", codex: "Codex", grok: "Grok" })[name] || (name ? name[0].toUpperCase() + name.slice(1) : "agent");
const endedOpen = (() => { try { return JSON.parse(sessionStorage.getItem("cg-ended-open") || "{}"); } catch { return {}; } })();   // "Recently ended" opened per project
const defaultAgent = (projectName) => projects.find((p) => p.name === projectName)?.agent || drivers[0]?.name || "claude";
let tab = null;                 // "overview" | "home" | project name
const selMap = {};              // project -> item key, or null for the project summary
const panes = new Map();        // pane key -> pane
let paneSeq = 0;

const projectOf = cwd => locate(projects, cwd)?.project;
const BOUND_KEY = "cg-bound";   // { ptyId: sessionId }: survives page reloads (restarts restore sid from open.json)
function boundLoad() { try { return JSON.parse(sessionStorage.getItem(BOUND_KEY) || "{}"); } catch { return {}; } }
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

const itemCache = new Map();
function items(project) {
  if (itemCache.has(project)) return itemCache.get(project);
  const out = [], claimed = new Set();
  for (const st of statuses) {
    if (projectOf(st.cwd) !== project) continue;
    const pane = [...panes.values()].find(p => p.sid && p.sid === st.session_id);
    if (st.who === "ended" && !pane) continue;                 // ended outside the app: drop
    if (pane) claimed.add(pane.key);
    const who = sessionWho(st, pane, caps(agentOf(st)).includes("pid"));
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
const mine = (its) => its.filter((i) => i.who === "me");

function agentMode(agent, { picker, resume }) {
  return picker ? `picker:${agent}` : resume ? `resume:${agent}:${resume}` : `start:${agent}`;
}

// Last size of a visible agent pane, so panes started off-screen (restored sessions) start at a real size.
function lastTermSize() { try { const v = JSON.parse(localStorage.getItem("cg-term-size") || "null"); return v && v.cols > 20 && v.rows > 5 ? v : null; } catch { return null; } }
function saveTermSize(cols, rows) { try { localStorage.setItem("cg-term-size", JSON.stringify({ cols, rows })); } catch {} }

// ---------- terminals ----------
function b64ToBytes(b64) { const s = atob(b64), o = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i); return o; }
function makeWriter(id) {        // one in-flight write per PTY: concurrent invokes can reorder keystrokes
  let pending = "", inflight = null;
  const pump = async () => {
    try {
      while (pending) { const data = pending; pending = ""; await invoke("pty_write", { id, data }); }
    } catch (e) { pending = ""; console.warn(e); }
    finally { inflight = null; }
  };
  return (d) => { pending += d; if (!inflight) inflight = pump(); return inflight; };
}

// attach: a PTY the Rust side already holds (from pty_list after a page reload). Nothing is spawned;
// the pane re-subscribes, replays buffered output, and nudges the size so claude redraws.
async function newSession(projectName, { resume = null, cwd = null, label = null, attach = null, picker = false, agent = null, owner = null, reveal = true, tmux = null, sid = null } = {}) {
  agent = agent || attach?.meta?.agent || defaultAgent(projectName);
  const project = projects.find((p) => p.name === projectName); if (!project) return;
  const isTerm = !isAgent(agent);   // plain terminal: opens in the side panel beside its session, not as a session
  if (attach) owner = attach.meta?.owner ?? null;
  const key = ++paneSeq;
  const el = document.createElement("div"); el.className = "pane"; $(isTerm ? "tpanes" : "panes").appendChild(el);
  const term = new Terminal({
    fontFamily: "'SF Mono', ui-monospace, Menlo, monospace", fontSize: 13, lineHeight: 1.12, cursorBlink: true, macOptionIsMeta: true, macOptionClickForcesSelection: true,
    allowProposedApi: true, scrollback: 10000,
    // OSC 8 hyperlinks (claude prints these for markdown links) and plain URLs both open externally.
    linkHandler: { activate: (_e, uri) => openExt(uri), allowNonHttpProtocols: true },
    theme: TERM_THEME[themeMode()],   // follows View › Appearance (applyTheme swaps it live)
  });
  const fit = new FitAddon(); term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon((_e, uri) => openExt(uri)));
  term.open(el);
  const p = { key, project: project.name, agent, owner, label, tmux: tmux || attach?.tmux || null, sid: resume || sid || (attach && boundLoad()[attach.id]) || attach?.meta?.sid || null, cwd: cwd || project.path, el, term, fit, id: null, pid: null, exited: false, startedAt: Date.now(), write: () => {} };
  panes.set(key, p);
  if (!attach && reveal) {
    tab = project.name;
    if (isTerm) { const ss = sideState(project.name); ss.open = true; ss.active = key; }
    else selMap[project.name] = "pane:" + key;
  }
  render();
  fit.fit();
  // A pane on a tab you aren't viewing has no size, so fitting it gives a default terminal. Starting an agent
  // there makes inline TUIs (Codex) print history at the wrong width, which no later resize can repair.
  // So start at the last real size seen in a visible pane (remembered across launches).
  if (!el.offsetWidth || !el.offsetHeight) { const g = lastTermSize(); if (g) term.resize(g.cols, g.rows); }

  const ch = new Channel();
  ch.onmessage = (ev) => {
    if (ev.t === "Data") { term.write(b64ToBytes(ev.b64)); p.lastOut = Date.now(); }
    else if (isTerm) { p.exited = true; closePane(key); }   // `exit` in a side terminal closes its tab
    else { term.write(`\r\n\x1b[2m[session process exited ${ev.code ?? "?"}]\x1b[0m\r\n`); p.exited = true; render(); }
  };
  if (attach) {
    p.id = attach.id; p.pid = attach.pid; p.write = makeWriter(attach.id);
    const a = await invoke("pty_attach", { id: attach.id, onEvent: ch });
    // The backend sends a snapshot of the screen at the PTY's size (older builds send raw output, no size).
    // Draw it at that size, then fit to the window, which makes the agent redraw at the real size.
    if (a.rows && a.cols) term.resize(a.cols, a.rows);
    await new Promise((res) => term.write(b64ToBytes(a.b64), res));
    if (a.rows && a.cols) fit.fit();
    if (a.exited && isTerm) { p.exited = true; closePane(key); return; }
    if (a.exited) { term.write(`\r\n\x1b[2m[session process exited ${a.code ?? "?"}]\x1b[0m\r\n`); p.exited = true; }
    else {   // same size twice sends no SIGWINCH, so step one column and back to force a full redraw
      await invoke("pty_resize", { id: p.id, cols: Math.max(2, term.cols - 1), rows: term.rows });
      setTimeout(() => invoke("pty_resize", { id: p.id, cols: term.cols, rows: term.rows }), 60);
    }
  } else {
    const meta = { project: project.name, agent, owner, label: label || (picker ? "Resume…" : null), sid: resume, cwd: cwd || project.path };
    if (tmux) meta.sid = sid;
    const sp = await invoke("pty_spawn", { mode: tmux ? "tmux:" + tmux : agentMode(agent, { picker, resume }), cwd: cwd || project.path, cols: term.cols, rows: term.rows, meta, onEvent: ch });
    p.id = sp.id; p.pid = sp.pid; p.tmux = sp.tmux || null; p.write = makeWriter(sp.id);
  }

  term.attachCustomKeyEventHandler((e) => {
    if (e.metaKey && (/^[0-9]$/.test(e.key) || e.key === "t")) return false;   // app shortcuts
    if (isSessionStep(e)) return false;                                          // ⌘↑ / ⌘↓ switch sessions
    if (e.ctrlKey && e.code === "Backquote") return false;                      // ⌃` toggles the side terminal
    if (e.ctrlKey && e.key === "Tab") return false;                               // ⌃Tab / ⌃⇧Tab switch project tabs
    const isEnter = e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter";
    if (isEnter && (e.shiftKey || e.ctrlKey) && !e.metaKey) {                  // newline in claude's prompt
      e.preventDefault(); e.stopPropagation();
      if (e.type === "keydown") p.write("\x1b\r");
      return false;
    }
    return true;
  });
  term.onData((d) => { if (d.includes("\r")) p.lastEnter = Date.now(); p.write(d); });   // Enter time: matches lazily-started sessions to their pane
  term.onResize(({ cols, rows }) => {
    invoke("pty_resize", { id: p.id, cols, rows });
    if (el.offsetWidth && el.offsetHeight && !isTerm) saveTermSize(cols, rows);   // a real, visible agent-pane size
  });
  itemCache.clear();
  if (!attach && reveal) term.focus();
  return p;
}

// ---------- undo close (⌘⇧T), after Rex's client.undo_close ----------
// What you closed, newest last: an archived tab is reopened; an ended agent session is resumed by its id
// (the conversation comes back, the old process doesn't); a side terminal reopens in its folder.
// Kept for this window's life (sessionStorage), at most 20.
const CLOSED_KEY = "cg-closed";
const closedLoad = () => { try { return JSON.parse(sessionStorage.getItem(CLOSED_KEY) || "[]"); } catch { return []; } };
function rememberClosed(entry) {
  const list = closedLoad(); list.push({ ...entry, at: Date.now() });
  try { sessionStorage.setItem(CLOSED_KEY, JSON.stringify(list.slice(-20))); } catch {}
}
function rememberPane(key) {
  const p = panes.get(key); if (!p) return;
  if (isAgent(p.agent)) {
    if (p.sid && caps(p.agent).includes("resume")) rememberClosed({ kind: "session", project: p.project, sid: p.sid, cwd: p.cwd, label: p.label, agent: p.agent });
  } else rememberClosed({ kind: "term", project: p.project, cwd: p.cwd });
}
async function undoClose() {
  const list = closedLoad(); const e = list.pop();
  try { sessionStorage.setItem(CLOSED_KEY, JSON.stringify(list)); } catch {}
  if (!e) return;
  if (e.kind === "archive") { if (isArchived(e.name)) setArchived(e.name, false); return; }
  if (!projects.some((p) => p.name === e.project)) return;
  if (isArchived(e.project)) await setArchived(e.project, false);
  tab = e.project;
  if (e.kind === "session") await newSession(e.project, { resume: e.sid, cwd: e.cwd, label: e.label, agent: e.agent });
  else { const drv = termDriver(); if (drv) newSession(e.project, { agent: drv, cwd: e.cwd }); }
  render();
}

async function closePane(key) {
  const p = panes.get(key); if (!p) return;
  if (!p.exited && p.id) await invoke("pty_kill", { id: p.id }).catch(() => {});
  if (p.id) await invoke("pty_forget", { id: p.id }).catch(() => {});
  setGpu(p, false); p.term.dispose(); p.el.remove(); panes.delete(key); fileSets.delete("pane:" + key);
  if (p.id != null) for (const t of panes.values()) if (t.owner === p.id) t.owner = null;   // never kill a shell with its session
  if (selMap[p.project] === "pane:" + key) selMap[p.project] = null;
  render();
}

async function moveHere(sid, pid, btn) {
  const st = statuses.find((x) => x.session_id === sid); if (!st) return;
  const project = projectOf(st.cwd); if (!project) return;
  btn.disabled = true; btn.textContent = "Moving…";
  try { if (pid) await invoke("end_external", { pid, sessionId: sid }); }
  catch (err) { btn.disabled = false; btn.textContent = "Move here"; const m = document.getElementById("moveerr"); if (m) m.textContent = String(err); return; }
  await newSession(project.name, { resume: sid, cwd: st.cwd, label: titleOf(st), agent: agentOf(st) });
}

// ---------- archive ----------
// A new project tab, from a folder picked in macOS's own dialog (the path never comes from this page).
let addErr = null;
// Optional onboarding card for a project added from the UI (`onboard: true`): area, mode, goal; no inference.
// Values live here, so a redraw keeps what's typed; while a field has focus the summary isn't redrawn.
const ob = {};   // project name -> { area, mode, goal, err }
let areaNames = null;
async function loadAreaNames() {
  try { const a = await invoke("read_json", { rel: "areas.json" }); areaNames = (a?.areas || []).map((x) => x.name).filter(Boolean); }
  catch { areaNames = []; }
  render();
}
function onboardCard(project) {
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
async function saveOnboard(name, skip) {
  const v = ob[name] || { area: "", mode: "", goal: "" };
  try {
    const p = await invoke("set_project_meta", skip ? { name, area: "", mode: "", goal: "" } : { name, area: v.area, mode: v.mode, goal: v.goal });
    const i = projects.findIndex((x) => x.name === name); if (i >= 0) projects[i] = p;
    delete ob[name]; if (document.activeElement) document.activeElement.blur(); render();
  } catch (err) { v.err = String(err); render(); }
}
async function addProject() {
  try {
    const p = await invoke("add_project");
    if (!p) return;                       // cancelled
    projects.push(p); tab = p.name; render();
  } catch (err) { addErr = String(err); menuMode = "brand"; render(); }   // say why, in the menu itself
}
const visible = () => projects.filter((p) => !p.archived);
const isArchived = (name) => !!projects.find((p) => p.name === name)?.archived;
async function setArchived(name, archived) {
  await invoke("set_archived", { name, archived });
  const p = projects.find((x) => x.name === name); if (p) p.archived = archived;
  if (archived && tab === name) tab = "home";
  if (!archived) tab = name;
  menuMode = null; render();
}

// ---------- health & stopped (design board: Tab health / Tabs grouped by state) ----------
let menuMode = null;   // null | "brand" (the Chirograph menu)
let stripOrder = ["home"];   // tab names in the order the strip shows them (set by render)
// ⌘↑ / ⌘↓: previous / next session in this project, in the rail's order. Text fields keep the Mac meaning
// (start / end of text); a terminal's hidden textarea isn't one of those.
let railOrder = [];
let stabShown = null;   // the side-panel tab last scrolled into view
const isSessionStep = (e) => e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown");
const inTextField = (el) => !!el?.closest?.("input, textarea, select, [contenteditable='true']") && !el.classList.contains("xterm-helper-textarea");
function cycleSession(dir) {
  const key = stepSession(railOrder, selMap[tab], dir);
  if (!key) return;
  selMap[tab] = key; menuMode = null; render();
  $("rail").querySelector(".ritem.on")?.scrollIntoView({ block: "nearest" });
  const p = [...panes.values()].find((x) => "pane:" + x.key === key);
  if (p) p.term.focus();
  else document.activeElement?.blur?.();   // a session outside the app has no terminal: don't keep typing into the last one
}
function cycleTab(dir) {
  const order = stripOrder.length ? stripOrder : ["home"];
  const i = order.indexOf(tab);
  tab = order[((i < 0 ? 0 : i) + dir + order.length) % order.length];
  menuMode = null; render();
  requestAnimationFrame(() => { const k = selMap[tab]; const p = k && k.startsWith("pane:") ? panes.get(Number(k.slice(5))) : null; p?.term.focus(); });
}
let idleOpen = (() => { try { return sessionStorage.getItem("cg-idle-open") === "1"; } catch { return false; } })();  // Idle group expanded inline, like a Chrome tab group
// Health clock runs from your last prompt; sessions idle since before the hooks fall back to their last state change.
const touchTs = (i) => i.st?.last_prompt_at || i.st?.since || i.since;
function health(i) {
  if (i.who === "ended" || i.who === "dead" || i.who === "terminal") return null;   // terminals carry no attention signal
  const s = secs(touchTs(i)); return s < H72 ? "g" : s < HOT_SECS ? "a" : "r";
}
const isStopped = (i) => stopped(i.who, i.st?.reason);
// The rail's second line for a quiet session: what it's doing now, or the last thing it did (D-046), from the hook.
// Sessions recorded before the hook wrote these fall back to the plain state.
// A summary counts only for the turn it was written for (summary_for is the state change it saw).
const freshSummary = (st) => st?.summary && st.summary_for === st.since && st.who === "me";
const NEXT_LBL = { your_move: "Your move", your_pick: "Your pick", done: "Done" };
const actionText = (i) => (i.who === "agent" || i.who === "starting") ? (i.st?.doing || i.st?.last_action || "Working")
  : i.who === "me" ? (freshSummary(i.st) ? i.st.summary : i.st?.last_action || "Finished") : LBL[i.who];
function projState(p) {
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
const stopMark = (x) => x.stops.length ? `${pause(secs(x.stopSince))}<span class="pm">${age(x.stopSince)}</span>` : "";
const workMark = (x) => x.working.length && !x.stops.length ? `<span class="wdot live" title="Agent working"></span>` : "";
const healthMark = (x) => x.ageing.length ? `<span class="hp ${x.red ? "r" : "a"}">${x.ageing.length} · ${age(x.oldestTouch)}</span>`
  : (x.open && !x.stops.length ? `<span class="gdot" title="Healthy: touched in the last 72h"></span>` : "");

// ---------- files: rail tree + viewer split (design: Tabs board, Files toggle + inspector) ----------
const railMode = {};          // project -> "sessions" | "files"
const dirCache = new Map();   // "root|rel" -> { at, busy, entries (null until first read) }
const DIR_FRESH = 3000;       // a folder on screen is re-read this often, so changes on disk show up
const openDirs = new Set();   // "project:rel"
const touchedCache = {};      // project -> { at, list }
// A file view is { root, rel }: root is the configured project folder it lives in, not always the tab's own (D-034).
// Files open in the side panel, as tabs. They belong to the session they're beside ("pane:<key>"), or to the
// project when no session is selected ("proj:<name>"). `cur` is the file tab showing; `fresh` marks a file a
// session asked to show that you haven't looked at yet.
const fileSets = new Map();   // owner -> { list: [{ root, rel }], cur: fileKey | null, fresh }
const selPane = (name) => { const k = selMap[name]; return k && k.startsWith("pane:") ? Number(k.slice(5)) : null; };
const fileKey = (f) => f.root + "|" + f.rel;
const ownerOf = (name) => { const p = selPane(name); return p != null ? "pane:" + p : "proj:" + name; };
const fileSet = (owner) => { if (!fileSets.has(owner)) fileSets.set(owner, { list: [], cur: null, fresh: false }); return fileSets.get(owner); };
function addFile(owner, f, fresh = false) {
  const set = fileSet(owner), k = fileKey(f);
  if (!set.list.some((x) => fileKey(x) === k)) set.list.push({ root: f.root, rel: f.rel });
  set.cur = k; if (fresh) set.fresh = true;
}
function closeFile(owner, k) {
  const set = fileSets.get(owner); if (!set) return;
  const i = set.list.findIndex((x) => fileKey(x) === k); if (i < 0) return;
  set.list.splice(i, 1);
  if (set.cur === k) set.cur = set.list.length ? fileKey(set.list[Math.min(i, set.list.length - 1)]) : null;
}
const fileFor = (name) => { const set = fileSets.get(ownerOf(name)); return set?.cur ? set.list.find((x) => fileKey(x) === set.cur) || null : null; };
const isShown = (project, rel, root = project.path) => { const f = fileFor(project.name); return !!f && f.root === root && f.rel === rel; };
let viewer = { key: null, mtime: 0 };   // what #vbody currently shows
const joinRel = (a, b) => (a ? a + "/" + b : b);

// Called for every folder on screen at each render. Shows what's cached and re-reads it once it's old.
function loadDir(project, rel) {
  const k = project.path + "|" + rel;
  const c = dirCache.get(k) || { at: 0, busy: false, entries: null };
  dirCache.set(k, c);
  if (c.busy || Date.now() - c.at < DIR_FRESH) return c.entries;
  c.busy = true;
  const done = (v) => {
    const changed = JSON.stringify(v) !== JSON.stringify(c.entries);
    c.entries = v; c.at = Date.now(); c.busy = false;
    if (changed) render();
  };
  invoke("fs_list", { root: project.path, rel }).then(done, (e) => { console.warn(e); done([]); });
  return c.entries;
}
function loadTouched(project) {
  const t = touchedCache[project.name];
  if (t && Date.now() - t.at < 10000) return;
  touchedCache[project.name] = { at: Date.now(), list: t?.list || [] };
  Promise.all(folders(project).map(async root => {
    const rows = await invoke("touched_files", { root }).catch(e => { console.warn(e); return []; });
    return rows.map(t => ({...t, root}));
  })).then(groups => {
    const list = groups.flat().sort((a, b) => b.last.localeCompare(a.last));
    touchedCache[project.name] = { at: Date.now(), list };
    if (JSON.stringify(t?.list || []) !== JSON.stringify(list)) render();
  })
    .catch((e) => console.warn(e));
}
// The file tree can change without a hook event. Only revisit displayed folders.
const visibleDirs = new Set();
setInterval(() => {
  if (railMode[tab] !== "files") return;
  const project = projects.find(p => p.name === tab);
  if (!project) return;
  for (const rel of visibleDirs) loadDir(project, rel);
  loadTouched(project);
}, DIR_FRESH / 2);

function treeRows(project, rel, depth) {
  visibleDirs.add(rel);
  const entries = loadDir(project, rel);
  if (!entries) return `<div class="trow muted" style="padding-left:${12 + depth * 14}px">…</div>`;
  return entries.map((e) => {
    const r = joinRel(rel, e.name), pad = `padding-left:${8 + depth * 14}px`;
    if (e.dir) {
      const open = openDirs.has(project.name + ":" + r);
      return `<button class="trow" style="${pad}" data-dir="${esc(r)}"><span class="caret">${open ? "▾" : "▸"}</span><span class="tn">${esc(e.name)}/</span></button>`
        + (open ? treeRows(project, r, depth + 1) : "");
    }
    return `<button class="trow ${isShown(project, r) ? "on" : ""}" style="${pad}" data-file="${esc(r)}"><span class="caret"></span><span class="tn">${esc(e.name)}</span></button>`;
  }).join("") || `<div class="trow muted" style="padding-left:${12 + depth * 14}px">empty</div>`;
}
function filesRail(project) {
  visibleDirs.clear();
  loadTouched(project);
  const touched = touchedCache[project.name]?.list || [];
  return `<div class="sect">Touched by agents</div>
    ${touched.slice(0, 12).map((t) => `<button class="trow ${isShown(project, t.rel, t.root) ? "on" : ""}" data-file="${esc(t.rel)}" data-root="${esc(t.root)}" title="${t.edited ? "Edited" : "Read"} by an agent · ${t.count}×">
      <span class="tmark ${t.edited ? "ed" : ""}">${t.edited ? "●" : "○"}</span><span class="tn">${esc(t.rel)}</span><span class="tage">${age(t.last)}</span></button>`).join("")
      || `<div class="trow muted">Nothing yet. Files agents edit or read show up here.</div>`}
    <div class="sect" style="margin-top:10px">${esc(project.path.replace(/^\/Users\/[^/]+/, "~"))}</div>
    ${treeRows(project, "", 0)}`;
}

function openFile(project, rel, root = project.path) {
  addFile(ownerOf(project.name), { root, rel }); viewer = { key: null, mtime: 0 };
  const ss = sideState(project.name); ss.open = true; ss.active = "file";
  render();
}
// ---------- rich files: WebKit renders them from chirofile:// (Rust serves the bytes, confined like fs_read) ----------
const RICH = { pdf: "pdf", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", heic: "image", heif: "image",
  avif: "image", bmp: "image", ico: "image", svg: "image", tif: "image", tiff: "image",
  mp4: "video", m4v: "video", mov: "video", webm: "video", mp3: "audio", m4a: "audio", aac: "audio", wav: "audio", ogg: "audio", flac: "audio",
  html: "html", htm: "html", csv: "csv", tsv: "csv" };
const richKind = (rel) => RICH[(rel.split(".").pop() || "").toLowerCase()] || null;
const b64url = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fileUrl = (root, rel, v) => `chirofile://localhost/${b64url(root)}/${rel.split("/").map(encodeURIComponent).join("/")}?v=${v || 0}`;
const htmlScripts = new Set();   // HTML files you've allowed to run scripts, this window only
// HTML zoom. A page laid out at a fixed width (a 1600-wide SVG, a body of 1200px) is wider than the panel, and
// the sandboxed frame can't be measured from outside, so the width is read from the file's own text.
const htmlZoom = new Map();      // file key -> "fit" | a scale such as 0.75
function declaredWidth(text) {
  let w = 0;
  for (const m of (text || "").slice(0, 20000).matchAll(/(?:\bwidth\s*=\s*["']?|(?:min-)?width\s*:\s*)(\d{3,4})(?:px|["'\s>;])/gi)) {
    if (/max-$/i.test((text || "").slice(Math.max(0, m.index - 4), m.index))) continue;   // a max-width page reflows; it isn't fixed
    const n = Number(m[1]); if (n >= 480 && n <= 4000) w = Math.max(w, n);
  }
  return w;
}
let htmlPage = { key: null, width: 0 };   // the HTML file showing and its declared width
function applyHtmlZoom() {
  const fr = document.querySelector("#vbody iframe.vhtml"); if (!fr) return;
  const box = $("vbody").clientWidth, mode = htmlZoom.get(htmlPage.key) ?? "fit";
  const scale = mode === "fit" ? (htmlPage.width > box ? box / htmlPage.width : 1) : mode;
  Object.assign(fr.style, { width: 100 / scale + "%", height: 100 / scale + "%", transform: `scale(${scale})`, transformOrigin: "0 0" });
  const lab = document.querySelector("[data-hz-label]"); if (lab) lab.textContent = Math.round(scale * 100) + "%" + (mode === "fit" ? " · fit" : "");
}
new ResizeObserver(() => applyHtmlZoom()).observe(document.getElementById("vbody"));
// CSV/TSV as a table: quoted fields, embedded commas and newlines; first 5,000 rows.
function parseDelimited(text, sep) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true; else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; if (rows.length >= 5001) break; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function csvTable(text, sep, truncated) {
  const rows = parseDelimited(text, sep), head = rows[0] || [], more = rows.length > 5001 || truncated;
  return `<div class="vtable"><table><thead><tr><th class="rn"></th>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>`
    + rows.slice(1, 5001).map((r, n) => `<tr><td class="rn">${n + 1}</td>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")
    + `</tbody></table></div>${more ? `<div class="vnote">Showing the first ${Math.min(rows.length - 1, 5000).toLocaleString()} rows.</div>` : ""}`;
}

async function loadViewer(project, scrollTop) {
  const file = fileFor(project.name); if (!file) return;
  const { root, rel } = file, body = $("vbody");
  // The viewer is shared by all tabs, so drop a slow read if you've moved on to something else meanwhile.
  const stale = () => { const now = tab === project.name ? fileFor(tab) : null; return !now || fileKey(now) !== fileKey(file); };
  const kind = richKind(rel);
  if (kind && kind !== "csv") {
    try {
      const f = await invoke("fs_stat", { root, rel });
      if (stale()) return;
      const url = fileUrl(root, rel, f.mtime), key = fileKey(file);
      body.innerHTML = kind === "pdf" ? `<iframe class="vframe" src="${esc(url)}" title="${esc(rel)}"></iframe>`
        : kind === "image" ? `<div class="vimg"><img src="${esc(url)}" alt="${esc(rel.split("/").pop())}"></div>`
        : kind === "video" ? `<div class="vimg"><video class="vmedia" controls preload="metadata" src="${esc(url)}"></video></div>`
        : kind === "audio" ? `<div class="vimg"><audio controls preload="metadata" src="${esc(url)}"></audio></div>`
        : `<div class="vbar">${htmlScripts.has(key) ? "Scripts allowed for this page" : "Scripts off"} · <button data-htmlscripts="${esc(key)}">${htmlScripts.has(key) ? "Turn off" : "Allow scripts"}</button>`
          + `<span class="vzoom"><button data-hz="-" aria-label="Zoom out">−</button><span data-hz-label>100%</span><button data-hz="+" aria-label="Zoom in">+</button><button data-hz="1">100%</button><button data-hz="fit">Fit</button></span></div>`
          + `<div class="vframewrap"><iframe class="vframe vhtml" sandbox="${htmlScripts.has(key) ? "allow-scripts" : ""}" src="${esc(url)}" title="${esc(rel)}"></iframe></div>`;
      if (kind === "html") {
        let width = 0;
        try { width = declaredWidth((await invoke("fs_read", { root, rel })).text); } catch {}
        if (stale()) return;
        htmlPage = { key, width }; applyHtmlZoom();
      }
      body.classList.add("rich");
      viewer = { key, mtime: f.mtime };
      setHTML($("vmeta"), `${(f.size / 1024).toFixed(1)} KB · modified ${age(f.mtime)} ago`);
    } catch (e) { if (stale()) return; body.classList.remove("rich"); body.innerHTML = `<div class="vnote">Can’t open: ${esc(String(e))}</div>`; viewer = { key: fileKey(file), mtime: 0 }; }
    return;
  }
  body.classList.remove("rich");
  try {
    const f = await invoke("fs_read", { root, rel });
    if (stale()) return;
    const keep = scrollTop ? 0 : body.scrollTop;
    const isMd = /\.(md|markdown)$/i.test(rel);
    let html;
    if (f.binary) html = `<div class="vnote">Binary file (${(f.size / 1024).toFixed(0)} KB). Use Open in VS Code, or Finder.</div>`;
    else if (kind === "csv") html = csvTable(f.text, /\.tsv$/i.test(rel) ? "\t" : ",", f.truncated);
    else if (isMd) html = `<article class="md">${DOMPurify.sanitize(marked.parse(f.text, { gfm: true }))}</article>`;
    else {
      const lines = f.text.split("\n").slice(0, 20000);
      html = `<pre class="code">${lines.map((l, i) => `<span class="ln">${i + 1}</span>${esc(l)}`).join("\n")}</pre>`;
    }
    if (f.truncated && kind !== "csv") html = `<div class="vnote">Showing the first 2 MB of ${(f.size / 1048576).toFixed(1)} MB.</div>` + html;
    body.innerHTML = html; body.scrollTop = keep;
    viewer = { key: fileKey(file), mtime: f.mtime };
    setHTML($("vmeta"), `${(f.size / 1024).toFixed(1)} KB · modified ${age(f.mtime)} ago`);
  } catch (e) { if (stale()) return; body.innerHTML = `<div class="vnote">Can’t open: ${esc(String(e))}</div>`; viewer = { key: fileKey(file), mtime: 0 }; }
}
// Show an absolute path in the viewer (D-034). Returns false if it's in no configured project.
// `asker` is the pane that asked: the file waits beside that session, and neither your tab nor your selection
// moves. With no asker (a link you clicked, or a terminal outside the app) it opens in the project tab you're on,
// or else in the file's own tab. Archived tabs stay archived.
function openAbsolute(path, asker = null) {
  const match = locate(projects, path);
  if (!match?.rel) return false;
  const {project: home, root, rel} = match;
  if (asker) {
    addFile("pane:" + asker.key, { root, rel }, true);
    if (tab === asker.project && selPane(tab) === asker.key) viewer = { key: null, mtime: 0 };
    render(); return { where: "beside" };
  }
  const here = projects.find((p) => p.name === tab) || home;
  tab = here.name; menuMode = null;
  openFile(here, rel, root);
  return { where: "tab", project: here.name };
}
// The pane a request came from: by its ancestor pids, else by session id (a sandbox can hide the pids).
function senderOf(r) {
  const live = [...panes.values()].filter((x) => !x.exited), has = (a, v) => Array.isArray(a) && !!v && a.includes(v);
  return live.find((x) => has(r.pids, x.pid)) || live.find((x) => has(r.sids, x.sid)) || null;
}
// The agent session a request came from. A side terminal counts as the session it sits beside.
function askerOf(r) {
  const p = senderOf(r);
  return !p || isAgent(p.agent) ? p || null : [...panes.values()].find((x) => isAgent(x.agent) && x.id != null && x.id === p.owner) || null;
}
// Requests from `chirograph-run <cmd>` (D-026): an agent asks the user to run a command. It's typed into a new
// terminal beside the asking session, never with Enter. A new terminal each time, so the text can't land in
// whatever program an existing terminal is running.

const SAFE_CMD = /^[^\x00-\x1f\x7f]{1,2000}$/;
// ---------- workstreams (Phase 1, D-050) ----------
let wsData = wsEmpty();
const sidOf = (i) => i?.st?.session_id || i?.pane?.sid || null;
function saveWs(next) {
  wsData = next; render();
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
async function spawnBeside(src, agent, how) {
  const projectName = tab, sid = sidOf(src); if (!sid) return;
  const p = await newSession(projectName, { agent, cwd: src.st?.cwd || null });
  if (!p) return;
  p.wsWith = sid; p.wsHow = how;
  typeWhenReady(p, briefFor(src, how));
}
// Group suggestions from topics (D-050), written by chirograph-summarise to suggestions.json. Shown for
// the user to confirm; never filed on their own. "Not these" is remembered in workstreams.json.
let suggestions = {}, sugAt = 0;
const sugOpen = {};
async function loadSuggestions() {
  if (Date.now() - sugAt < 8000) return; sugAt = Date.now();
  try { suggestions = await invoke("read_json", { rel: "suggestions.json" }) || {}; } catch { suggestions = {}; }
}
const sugKey = (ids) => [...ids].sort().join("+");
function suggestionsFor(project, its) {
  const live = new Map(its.filter((i) => i.who !== "ended" && i.who !== "dead" && sidOf(i)).map((i) => [sidOf(i), i]));
  const dismissed = new Set(wsData.dismissed || []);
  return (suggestions[project.name]?.groups || [])
    .map((ids) => ids.filter((sid) => live.has(sid)))
    .filter((ids) => ids.length >= 2 && !dismissed.has(sugKey(ids)))
    .filter((ids) => { const w = ids.map((sid) => wsOf(wsData, sid)?.id); return !(w[0] && w.every((x) => x === w[0])); })
    .map((ids) => ids.map((sid) => live.get(sid)));
}
function joinPendingWorkstreams() {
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
async function pollRequests() {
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
function endedFor(project) {
  const open = new Set([...panes.values()].filter((p) => !p.exited).map((p) => p.sid).filter(Boolean));
  return statuses.filter((st) => st.who === "ended" && projectOf(st.cwd) === project && !open.has(st.session_id)
      && secs(st.last_event_at || st.since) < HOT_SECS)
    .sort((a, b) => (b.last_event_at || "").localeCompare(a.last_event_at || "")).slice(0, 8);
}

// ---------- side panel: the file viewer plus plain terminals (D-019: a driver with no capabilities) ----------
// A terminal belongs to the session it was opened beside (owner = that session's PTY id, stable across page
// reloads) and starts in that session's folder. Opened from the project summary, it belongs to the project.
const side = {};   // project -> { open, active: "file" | pane key | null }
const sideState = (name) => side[name] || (side[name] = { open: false, active: null });
const termDriver = () => drivers.find((d) => !isAgent(d.name))?.name || null;
function selectedItem(name) { const pr = projects.find((p) => p.name === name); return pr ? items(pr).find((i) => i.key === selMap[name]) || null : null; }
function sideOwner(name) { return selectedItem(name)?.pane?.id ?? null; }
function termsHere(name) {
  const owner = sideOwner(name);
  return [...panes.values()].filter((p) => p.project === name && !isAgent(p.agent) && !p.exited && (p.owner ?? null) === owner);
}
function openTerminal(name, fresh = false) {
  const ss = sideState(name), here = termsHere(name);
  if (!fresh && here.length) {
    ss.open = true; if (!here.some((p) => p.key === ss.active)) ss.active = here[here.length - 1].key;
    render(); panes.get(ss.active)?.term.focus(); return;
  }
  const drv = termDriver(); if (!drv) return;
  const sel = selectedItem(name), project = projects.find((p) => p.name === name);
  newSession(name, { agent: drv, owner: sel?.pane?.id ?? null, cwd: sel?.st?.cwd || sel?.pane?.cwd || project.path });
}
// The rail's viewer button: bring back this session's open files, or pick one when there are none.
function openViewer() {
  if (!fileFor(tab)) { swOpen("files"); return; }
  const ss = sideState(tab); ss.open = true; ss.active = "file"; render();
}
function toggleTerminal() {
  if (!tab || tab === "home" || tab === "overview") return;
  const ss = sideState(tab);
  if (ss.open && typeof ss.active === "number" && termsHere(tab).some((p) => p.key === ss.active)) {
    ss.open = false; render();
    const sel = selectedItem(tab); sel?.pane?.term.focus();
  } else openTerminal(tab);
}

// ---------- overview (D-030..D-033): areas, then projects; facts from git and the event log ----------
const ov = { facts: null, areas: null, at: 0, loading: false, open: null, err: null };
async function loadOverview() {
  if (ov.loading) return;
  ov.loading = true;
  try {
    const [facts, areas] = await Promise.all([invoke("overview"), invoke("read_json", { rel: "areas.json" }).catch(() => null)]);
    ov.facts = facts; ov.areas = areas?.areas || []; ov.err = null;
  } catch (e) { ov.err = String(e); console.warn(e); }
  ov.at = Date.now(); ov.loading = false; render();
}
const AREA_COL = { "Earn": "#A26300", "Capital": "#1D63D8", "Optionality": "#7C5CC4", "Health / Self": "#2B7A4B", "Family / Social": "#D9822B" };
const daysAgo = (ms) => Math.floor((Date.now() - ms) / 86400000);
const agoMs = (ms) => (ms ? (daysAgo(ms) < 1 ? "today" : daysAgo(ms) + "d") : "—");
const factOf = (name) => ov.facts?.find((f) => f.name === name);
// A floor is checked only when it has a mechanical source; otherwise it is "not measured", never zero (D-032).
function floorState(a) {
  const fl = a.floor || {};
  if (fl.kind === "state_age") {
    const f = factOf(fl.project);
    if (!f) return { cls: "broken", label: `Broken · ${fl.project} not found` };
    if (!f.state_file) return { cls: "broken", label: `Broken · ${fl.project} has no state file` };
    const d = daysAgo(f.state_mtime_ms);
    return d > fl.max_days ? { cls: "broken", label: `Broken · ${d} days` } : { cls: "ok", label: `Held · ${d < 1 ? "today" : d + " days"}` };
  }
  return { cls: "nm", label: "Not measured: no source yet" };
}
const brokenFloors = () => (ov.areas || []).filter((a) => floorState(a).cls === "broken").length;

function renderOverview() {
  if (!ov.facts) { setHTML($("overview"), `<h1>Overview</h1><p>${ov.err ? "Couldn’t read the overview: " + esc(ov.err) : "Reading git and the event log…"}</p>`); return; }
  const vis = visible();
  const areas = ov.areas || [];
  const broken = brokenFloors();
  const cards = areas.map((a) => {
    const members = vis.filter((p) => p.area === a.name);
    const n = members.reduce((t, p) => t + (factOf(p.name)?.sessions_30d || 0), 0);
    const st = floorState(a);
    const what = [members.map((p) => esc(p.name)).join(" · "), a.also ? esc(a.also) : ""].filter(Boolean).join(" · ");
    return `<div class="acard ${st.cls === "broken" ? "broken" : st.cls === "nm" ? "nm" : ""}">
      <div class="ah"><span class="an">${esc(a.name)}</span><span class="ac">${members.length ? n + " sessions" : "—"}</span></div>
      <div class="am">${what || "nothing assigned"}</div>
      <div class="af"><b>Floor</b>${esc(a.floor?.text || "none set")}${a.floor?.example ? ` <span class="ex">[example, set yours]</span>` : ""}</div>
      <span class="fst ${st.cls}">${esc(st.label)}</span></div>`;
  }).join("");
  // where agent sessions went, by area (last 30 days)
  const by = {}; let total = 0;
  for (const p of vis) { const n = factOf(p.name)?.sessions_30d || 0; if (!n) continue; const k = AREA_COL[p.area] ? p.area : "Not tagged"; by[k] = (by[k] || 0) + n; total += n; }
  const order = [...areas.map((a) => a.name), "Not tagged"].filter((k) => by[k]);
  const untagged = vis.filter((p) => !AREA_COL[p.area] && factOf(p.name)?.sessions_30d).map((p) => p.name);
  const bar = total ? `<div class="abar">${order.map((k) => `<div style="width:${(100 * by[k] / total).toFixed(1)}%;background:${AREA_COL[k] || "#C9C8C1"}" title="${esc(k)} ${by[k]}"></div>`).join("")}</div>
    <div class="alegend">${order.map((k) => `<span><i style="background:${AREA_COL[k] || "#C9C8C1"}"></i>${esc(k)}${k === "Not tagged" ? " (" + untagged.map(esc).join(", ") + ")" : ""} <span class="num">${by[k]}</span></span>`).join("")}</div>` : `<div class="anote">No agent sessions in the last 30 days.</div>`;

  // projects: git repos, oldest real progress first (D-030: progress from commits, never from events)
  const repos = vis.map((p) => ({ p, f: factOf(p.name) })).filter((x) => x.f?.git).sort((a, b) => a.f.last_commit_ms - b.f.last_commit_ms);
  const others = vis.filter((p) => !factOf(p.name)?.git);
  const rows = repos.map(({ p, f }) => {
    const open = ov.open === p.name, waiting = mine(items(p)).length;
    const unc = f.changed + f.untracked, old = daysAgo(f.last_commit_ms) >= 7;
    const stateCell = !f.state_file ? `<span class="sub" style="margin:0">none</span>`
      : `<span class="schip ${f.state_stale ? "stale" : "fresh"}">${f.state_stale ? "stale" : "fresh"}</span><span class="sub">${esc(f.state_file)} · ${agoMs(f.state_mtime_ms)}</span>`;
    const row = `<tr class="prow ${open ? "open" : ""}" data-ovrow="${esc(p.name)}" aria-expanded="${open}">
      <td><b>${esc(p.name)}</b></td>
      <td>${p.area ? esc(p.area) : `<span class="sub" style="margin:0">unassigned</span>`}<br>${p.mode ? `<span class="mchip ${p.mode === "compound" ? "c" : ""}">${esc(p.mode)}</span>` : ""}</td>
      <td><span class="num ${old ? "warn" : ""}">${agoMs(f.last_commit_ms)}</span><span class="sub">${f.commits_30d} commits / 30d</span></td>
      <td>${stateCell}</td>
      <td><span class="num ${unc > 50 ? "warn" : ""}">${unc}</span>${unc ? `<span class="sub">${f.changed} changed · ${f.untracked} new</span>` : ""}</td>
      <td class="num">${f.sessions_30d}</td>
      <td class="num">${waiting}</td>
      <td>${esc(p.goal || "No goal set")}<span class="sub">${p.metric ? esc(p.metric) : "[metric source not wired]"}</span></td></tr>`;
    if (!open) return row;
    return row + `<tr class="drill"><td colspan="8">
      <div class="drillg">
        <div><span class="k">Uncommitted work</span><b>${unc} ${unc === 1 ? "entry" : "entries"}</b>${f.changed} changed, ${f.untracked} new${f.newest_change_ms ? ` · newest ${agoMs(f.newest_change_ms)}` : ""}</div>
        <div><span class="k">State file</span><b>${f.state_file ? agoMs(f.state_mtime_ms) : "none"}</b>${f.state_file ? esc(f.state_file) + (f.state_stale ? " · older than the work since" : " · up to date with the work") : "No STATE.md or HANDOFF.md at the root"}</div>
        <div><span class="k">Last commit</span><b>${agoMs(f.last_commit_ms)}</b>${f.commits_30d} commits in 30 days · ${f.sessions_30d} agent sessions</div>
      </div>
      ${f.state_file ? `<button class="obtn" data-ovstate="${esc(p.name)}" data-file="${esc(f.state_file)}">Open ${esc(f.state_file)}</button>` : ""}
      <button class="obtn dark" data-ovgo="${esc(p.name)}">Go to ${esc(p.name)}</button></td></tr>`;
  }).join("");
  const stamp = new Date(ov.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  setHTML($("overview"), `<h1>${broken ? `${broken} floor${broken === 1 ? " is" : "s are"} broken` : "Every measured floor holds"}</h1>
    <p>General to specific: areas, then projects. Live sessions stay in Your move and the rail. Every cell is a fact from git or the event log, read at ${stamp}.</p>
    <div class="osec"><h2>Areas</h2><span>Each area is held by a floor. A broken floor is the only alarm here.</span></div>
    <div class="acards">${cards || `<div class="empty">No areas yet: add them to ~/.chirograph/areas.json.</div>`}</div>
    ${bar}
    <div class="anote">Agent sessions, last 30 days. Health and Family are mostly not agent work, so this bar will always favour economics; that’s why floors, not shares, drive the alarm.</div>
    <div class="osec"><h2>Projects</h2><span>Oldest real progress first. Progress comes from commits, not session activity. Click a row for detail.</span></div>
    <div style="overflow-x:auto"><table class="ovt" style="min-width:980px"><thead><tr>
      <th scope="col" style="width:13%">Project</th><th scope="col" style="width:12%">Area · mode</th><th scope="col" style="width:12%">Last commit</th>
      <th scope="col" style="width:13%">State file</th><th scope="col" style="width:11%">Uncommitted</th><th scope="col" style="width:8%">Sessions 30d</th>
      <th scope="col" style="width:8%">Your move</th><th scope="col">Goal · metric</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${others.length ? `<div class="anote">Not git repos, so not in the table: ${others.map((p) => esc(p.name) + (p.area ? ` (${esc(p.area)} · ${esc(p.mode || "")})` : "")).join(", ")}. Their sessions show in Your move.</div>` : ""}`);
}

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

function render() {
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
  const NIB = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5 L18 10 L12 21.5 L6 10 Z"/><path d="M12 10.5 V16"/><circle cx="12" cy="10" r="1.3" fill="currentColor"/></svg>`;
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
        <span class="age" style="color:${isStopped(i) ? (secs(i.since) > STOP_HOT ? "var(--st-red)" : "var(--st-amber)") : ({ g: "var(--st-green)", a: "var(--st-amber)", r: "var(--st-red)" })[health(i)] || "var(--mute)"}" title="${isStopped(i) ? "Stopped on you" : "Last touched by you"}">${age(isStopped(i) ? i.since : touchTs(i))}${!isStopped(i) && freshSummary(i.st) && NEXT_LBL[i.st.next] ? `<b class="nxt ${i.st.next}">${NEXT_LBL[i.st.next]}</b>` : ""}</span>
      </button>`;
  // A workstream with two or more live sessions (D-050): a folder. Its state is its most urgent member's,
  // counting members stopped on you (they also stay listed under Needs you).
  const memberState = (i) => isStopped(i) ? "needs" : (i.who === "agent" || i.who === "starting") ? "working" : freshSummary(i.st) ? i.st.next : null;
  const FOLDER_LBL = { needs: "Needs you", working: "Working", your_pick: "Your pick", your_move: "Your move", done: "Done" };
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
    ${termDriver() ? `<button class="rfbtn" data-term="1" title="A shell in the side panel, beside ${sel?.pane ? "this session, in its folder" : "the project summary"}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7.5 10 L10.5 12.5 L7.5 15"/><path d="M12.5 15.5 H16.5"/></svg><span>${termsHere(project.name).length ? "Show terminal" : "Open terminal"}</span><span class="mk">⌃\`</span></button>` : ""}</div>`);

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

// ---------- ⌘K: filter or create (Rex's session picker) ----------
// Live sessions and projects, plus history for nonempty searches. Order is facts only: stopped on you (longest first), then the
// agent moving, then by when you last touched it; projects follow. Typing filters by words; Enter jumps.
// With no match, Enter starts a new session in the current project, named what you typed.
const sw = { el: null, input: null, list: null, rows: [], idx: 0, mode: "go", history: new Map(), request: null, warning: "" };
// ⌘P: open a file from the current project as a tab in the side panel. Open tabs, then files agents touched
// lately, rank first; typing matches the letters in order, file names beating folders.
const fileIndex = {};   // project -> { at, files: [{ root, rel }], loading }
function loadFileIndex(project) {
  const c = fileIndex[project.name];
  if (c && (c.loading || Date.now() - c.at < 30000)) return;
  fileIndex[project.name] = { at: Date.now(), files: c?.files || [], loading: true };
  Promise.all(folders(project).map((root) => invoke("fs_walk", { root }).then((rels) => rels.map((rel) => ({ root, rel })), () => [])))
    .then((groups) => { fileIndex[project.name] = { at: Date.now(), files: groups.flat(), loading: false }; if (sw.mode === "files" && sw.el?.style.display === "flex") swRender(); });
}
function fuzzy(q, rel) {   // letters of q in order; consecutive and file-name matches score higher. -1: no match
  if (!q) return 0;
  const s = rel.toLowerCase(), base = s.slice(s.lastIndexOf("/") + 1), from = s.length - base.length;
  let qi = 0, score = 0, last = -2;
  for (let i = 0; i < s.length && qi < q.length; i++) if (s[i] === q[qi]) { score += i === last + 1 ? 3 : 1; if (i >= from) score += 2; last = i; qi++; }
  if (qi < q.length) return -1;
  if (base.includes(q)) score += 20; if (base.startsWith(q)) score += 15;
  return score - rel.length * 0.01;
}
function fileRows(q) {
  const project = projects.find((p) => p.name === tab); if (!project) return [];
  loadFileIndex(project); loadTouched(project);
  const idx = fileIndex[project.name] || { files: [] }, set = fileSets.get(ownerOf(tab));
  const openKeys = new Set((set?.list || []).map(fileKey));
  const touched = new Map((touchedCache[project.name]?.list || []).map((t, n) => [t.root + "|" + t.rel, n]));
  const qq = q.trim().toLowerCase().replace(/\s+/g, "");
  const rows = [];
  for (const f of idx.files) {
    const k = fileKey(f), sc = fuzzy(qq, f.rel); if (sc < 0) continue;
    const boost = openKeys.has(k) ? 100 : touched.has(k) ? 50 - Math.min(40, touched.get(k)) : 0;
    rows.push({ kind: "file", project, root: f.root, rel: f.rel, open: openKeys.has(k), touched: touched.has(k), score: sc + (qq ? boost / 10 : boost) });
  }
  rows.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  return rows.slice(0, 60);
}
function swRows(q) {
  if (sw.mode === "files") return fileRows(q);
  if (sw.request) return [];
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (txt) => words.every((w) => txt.toLowerCase().includes(w));
  const sess = [], past = [], live = new Set();
  for (const p of projects) for (const i of items(p)) {
    if (i.who === "ended" || i.who === "dead" || i.who === "terminal") continue;
    const sid = i.st?.session_id || i.pane?.sid;
    if (sid) live.add(sid);
    const excerpt = sessionMatch(words, `${i.title} ${p.name} ${agentOf(i.st || i.pane)}`, sw.history.get(sid));
    if (excerpt !== null) sess.push({ kind: "session", p, i, excerpt });
  }
  if (words.length) for (const st of statuses) {
    const sid = st.session_id, agent = agentOf(st), p = projectOf(st.cwd);
    if (!p || live.has(sid) || !caps(agent).includes("resume")) continue;
    if (!["ended", "dead"].includes(sessionWho(st, null, caps(agent).includes("pid")))) continue;
    const excerpt = sessionMatch(words, `${titleOf(st)} ${p.name} ${agent}`, sw.history.get(sid));
    if (excerpt !== null) past.push({ kind: "resume", p, st, excerpt });
  }
  const rank = (r) => isStopped(r.i) ? [0, -secs(r.i.since)] : r.i.who === "agent" || r.i.who === "starting" ? [1, 0] : [2, secs(touchTs(r.i))];
  sess.sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1]; });
  const projs = projects.map((p) => ({ kind: "project", p, text: `${p.name} ${p.goal || ""} ${p.area || ""}` }));
  past.sort((a, b) => (b.st.last_event_at || "").localeCompare(a.st.last_event_at || ""));
  const rows = [...sess, ...projs.filter(r => hit(r.text)), ...past];
  if (words.length) {
    const current = rows.findIndex(r => r.i && r.p.name === tab && r.i.key === selMap[tab]);
    if (current >= 0) {
      const [row] = rows.splice(current, 1);
      rows.push({ ...row, current: true });
    }
  }
  rows.splice(40);
  const here = projects.find((p) => p.name === tab) || projects.find((p) => p.name === selItemProject());
  if (q.trim() && here && !sw.request && !sw.warning) rows.push({ kind: "create", p: here, label: q.trim() });
  return rows;
}
function selItemProject() { return tab && tab !== "home" && tab !== "overview" ? tab : null; }
// Highlight literal words in plain text before inserting escaped fragments.
function swHighlight(text, query) {
  const words = query.trim().split(/\s+/).filter(Boolean).sort((a,b) => b.length - a.length);
  if (!words.length) return esc(text);
  const pattern = words.map(w => w.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
  return text.split(new RegExp(`(${pattern})`, "gi"))
    .map((part, n) => n % 2 ? `<mark>${esc(part)}</mark>` : esc(part)).join("");
}
function swPromptDate(ts) {
  const date = new Date(ts);
  if (!ts || !Number.isFinite(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
function swRender() {
  sw.rows = swRows(sw.input.value); sw.idx = Math.min(sw.idx, Math.max(0, sw.rows.length - 1));
  const notice = sw.mode === "go" && sw.input.value.trim() && (sw.request ? "Searching prompt history…" : sw.warning);
  const buttons = sw.rows.map((r, n) => {
    const on = n === sw.idx ? "on" : "";
    if (r.kind === "file") { const slash = r.rel.lastIndexOf("/"), other = r.root !== r.project.path ? (projectOf(r.root)?.name || r.root.split("/").pop()) + " · " : "";
      return `<button class="swrow ${on}" data-sw="${n}"><span class="swp">${r.open ? "●" : r.touched ? "◦" : ""}</span><span class="swt">${esc(r.rel.slice(slash + 1))}</span><span class="sws">${esc(other + (slash > 0 ? r.rel.slice(0, slash) : ""))}${r.open ? " · open" : r.touched ? " · touched by an agent" : ""}</span></button>`; }
    if (r.kind === "session" || r.kind === "resume") {
      const i = r.i, title = i ? i.title : titleOf(r.st);
      const agent = agentOf(r.st || i.st || i.pane);
      const action = r.current ? "Current session" : i ? "Switch" : "Resume";
      const prompt = r.excerpt.map(({text, ts}) => {
        const date = swPromptDate(ts);
        const when = date ? `<span class="swdate">${esc(date)}</span>` : "";
        return `<span class="swexcerpt">${when}${swHighlight(text, sw.input.value)}</span>`;
      }).join("");
      const context = `${esc(r.p.name)} · ${esc(agentName(agent))}`;
      const heading = swHighlight(title, sw.input.value);
      const content = prompt ? `${prompt}<span class="swmeta">${context} · ${heading}</span>` : heading;
      const info = prompt ? action : i
        ? `${esc(r.p.name)} · ${r.current ? action : esc(isStopped(i) ? (waitText(i.st) || "Waiting on you") : actionText(i))} · ${age(isStopped(i) ? i.since : touchTs(i))}`
        : `${esc(r.p.name)} · Resume · ended ${esc(swPromptDate(r.st.last_event_at))}`;
      return `<button class="swrow ${on}" data-sw="${n}">${agentTag(agent)}<span class="swt">${content}</span><span class="sws">${info}</span></button>`;
    }
    if (r.kind === "project") return `<button class="swrow ${on}" data-sw="${n}"><span class="swp">▦</span><span class="swt">${esc(r.p.name)}</span><span class="sws">${r.p.archived ? "archived · " : ""}project</span></button>`;
    return `<div class="swcreate"><button class="swrow ${on}" data-sw="${n}"><span class="swp">+</span><span class="swt">Start new ${esc(agentName(defaultAgent(r.p.name)))} session “${esc(r.label)}”</span><span class="sws">in ${esc(r.p.name)}</span></button></div>`;
  }).join("");
  const banner = notice ? `<div class="swempty">${notice}</div>` : "";
  setHTML(sw.list, banner + buttons || `<div class="swempty">${sw.mode === "files" ? (projects.some((p) => p.name === tab) ? (fileIndex[tab]?.loading ? "Listing files…" : "No file matches.") : "Open a project tab first: ⌘P searches that project's files.") : "Nothing matches. Open a project tab first to create a session here."}</div>`);
  sw.list.querySelector(".swrow.on")?.scrollIntoView({ block: "nearest" });
}
function resetSearch() {
  clearTimeout(sw.request?.timer);
  sw.request = null;
  sw.history.clear();
  sw.warning = "";
  sw.idx = 0;
}
function swSearch() {
  resetSearch();
  const words = [...new Set(sw.input.value.toLowerCase().split(/\s+/).filter(Boolean))];
  if (sw.mode === "go" && words.length) {
    const request = sw.request = {};
    request.timer = setTimeout(async () => {
      try {
        const hits = await invoke("search_prompts", { words });
        if (request !== sw.request) return;
        sw.history = new Map(Object.entries(hits));
      } catch (error) {
        if (request !== sw.request) return;
        sw.warning = /command.*not found|unknown command/i.test(String(error))
          ? "Restart Chirograph to enable prompt search. Showing titles and projects only."
          : "Prompt search failed. Showing titles and projects only.";
      }
      sw.request = null;
      swRender();
      if (request.enter && !sw.warning) swPick();
    }, 100);
  }
  swRender();
}
function swOpen(mode = "go") {
  resetSearch();
  sw.mode = mode;
  if (!sw.el) {
    sw.el = document.createElement("div"); sw.el.id = "switcher";
    sw.el.innerHTML = `<div class="swbox"><input class="swin" placeholder="Search sessions, prompts and projects, or create…" spellcheck="false" autocomplete="off"><div class="swlist"></div></div>`;
    document.body.appendChild(sw.el);
    sw.input = sw.el.querySelector(".swin"); sw.list = sw.el.querySelector(".swlist");
    sw.input.addEventListener("input", swSearch);
    sw.el.addEventListener("mousedown", (e) => { if (e.target === sw.el) swClose(); });
    sw.list.addEventListener("click", (e) => { const b = e.target.closest("[data-sw]"); if (b) { sw.idx = Number(b.dataset.sw); swPick(); } });
    sw.input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { sw.idx = Math.min(sw.idx + 1, Math.max(0, sw.rows.length - 1)); swRender(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { sw.idx = Math.max(sw.idx - 1, 0); swRender(); e.preventDefault(); }
      else if (e.key === "Enter") { swPick(); e.preventDefault(); }
      else if (e.key === "Escape") { swClose(); e.preventDefault(); }
      e.stopPropagation();
    });
  }
  sw.input.placeholder = mode === "files" ? `Open a file in ${projects.some((p) => p.name === tab) ? tab : "this project"}…` : "Search sessions, prompts and projects, or create…";
  sw.input.value = ""; sw.idx = 0; sw.el.style.display = "flex"; swRender(); sw.input.focus();
}
function swClose() {
  if (!sw.el) return;
  resetSearch();
  sw.rows = [];
  sw.el.style.display = "none";
  setHTML(sw.list, "");
  selectedItem(tab)?.pane?.term.focus();
}
async function swPick() {
  if (sw.request) { sw.request.enter = true; return; }
  const r = sw.rows[sw.idx]; if (!r) return;
  swClose();
  if (r.kind === "resume") {
    if (r.p.archived) await setArchived(r.p.name, false);
    const st = r.st;
    return newSession(r.p.name, { resume: st.session_id, cwd: st.cwd, label: titleOf(st), agent: agentOf(st) });
  }
  if (r.kind === "file") { openFile(r.project, r.rel, r.root); return; }
  if (r.kind === "session") { if (r.p.archived) setArchived(r.p.name, false); tab = r.p.name; selMap[r.p.name] = r.i.key; render(); selectedItem(tab)?.pane?.term.focus(); }
  else if (r.kind === "project") { if (r.p.archived) setArchived(r.p.name, false); else { tab = r.p.name; render(); } }
  else newSession(r.p.name, { label: r.label });
}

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
  } catch (e) { console.warn(e); }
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
setInterval(saveView, 1000);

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
  invoke("set_appearance", { pref: appearPref }).catch(() => {});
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
