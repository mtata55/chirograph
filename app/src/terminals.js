// Terminals: xterm.js panes attached to the app's PTYs.
import { invoke, Channel } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { sideState } from "./files.js";
import { isSessionStep } from "./health.js";
import { $, TERM_THEME, agentMode, boundLoad, defaultAgent, isAgent, itemCache, lastTermSize, openExt, panes, projects, render, saveTermSize, selMap, setTab, themeMode } from "./main.js";
import { closePane } from "./tabs.js";

// ---------- terminals ----------
let paneSeq = 0;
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
export async function newSession(projectName, { resume = null, cwd = null, label = null, attach = null, picker = false, agent = null, owner = null, reveal = true, tmux = null, sid = null } = {}) {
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
    setTab(project.name);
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
    // `exit` in a side terminal closes its tab. So does an agent session that ends: it moves to Recently ended, the one
    // place to resume it. A pane that never got a session stays, so a failed start shows its error.
    else if (isTerm || p.sid) { p.exited = true; closePane(key); }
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
    if (a.exited && (isTerm || p.sid)) { p.exited = true; closePane(key); return; }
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
    if (e.metaKey && (/^[0-9]$/.test(e.key) || e.key === "t" || (e.key.toLowerCase() === "b" && !e.shiftKey && !e.altKey))) return false;   // app shortcuts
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
