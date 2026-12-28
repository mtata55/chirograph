// Files: the rail tree, the viewer (text and rich files) and the side panel.
import { ago, age, setHTML } from "./refresh.js";
import { folders, locate } from "./sessions.js";
import { invoke } from "@tauri-apps/api/core";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { $, drivers, esc, isAgent, items, panes, projects, render, selMap, setMenuMode, setTab, setViewer, tab } from "./main.js";
import { swOpen } from "./palette.js";
import { newSession } from "./terminals.js";

// ---------- files: rail tree + viewer split (design: Tabs board, Files toggle + inspector) ----------
export const railMode = {};          // project -> "sessions" | "files"
const dirCache = new Map();   // "root|rel" -> { at, busy, entries (null until first read) }
const DIR_FRESH = 3000;       // a folder on screen is re-read this often, so changes on disk show up
export const openDirs = new Set();   // "project:rel"
export const touchedCache = {};      // project -> { at, list }
// A file view is { root, rel }: root is the configured project folder it lives in, not always the tab's own (D-034).
// Files open in the side panel, as tabs. They belong to the session they're beside ("pane:<key>"), or to the
// project when no session is selected ("proj:<name>"). `cur` is the file tab showing; `fresh` marks a file a
// session asked to show that you haven't looked at yet.
export const fileSets = new Map();   // owner -> { list: [{ root, rel }], cur: fileKey | null, fresh }
const selPane = (name) => { const k = selMap[name]; return k && k.startsWith("pane:") ? Number(k.slice(5)) : null; };
export const fileKey = (f) => f.root + "|" + f.rel;
export const ownerOf = (name) => { const p = selPane(name); return p != null ? "pane:" + p : "proj:" + name; };
const fileSet = (owner) => { if (!fileSets.has(owner)) fileSets.set(owner, { list: [], cur: null, fresh: false }); return fileSets.get(owner); };
function addFile(owner, f, fresh = false) {
  const set = fileSet(owner), k = fileKey(f);
  if (!set.list.some((x) => fileKey(x) === k)) set.list.push({ root: f.root, rel: f.rel });
  set.cur = k; if (fresh) set.fresh = true;
}
export function closeFile(owner, k) {
  const set = fileSets.get(owner); if (!set) return;
  const i = set.list.findIndex((x) => fileKey(x) === k); if (i < 0) return;
  set.list.splice(i, 1);
  if (set.cur === k) set.cur = set.list.length ? fileKey(set.list[Math.min(i, set.list.length - 1)]) : null;
}
export const fileFor = (name) => { const set = fileSets.get(ownerOf(name)); return set?.cur ? set.list.find((x) => fileKey(x) === set.cur) || null : null; };
const isShown = (project, rel, root = project.path) => { const f = fileFor(project.name); return !!f && f.root === root && f.rel === rel; };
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
export function loadTouched(project) {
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
export function filesRail(project) {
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

export function openFile(project, rel, root = project.path) {
  addFile(ownerOf(project.name), { root, rel }); setViewer({ key: null, mtime: 0 });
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
export const htmlScripts = new Set();   // HTML files you've allowed to run scripts, this window only
// HTML zoom. A page laid out at a fixed width (a 1600-wide SVG, a body of 1200px) is wider than the panel, and
// the sandboxed frame can't be measured from outside, so the width is read from the file's own text.
export const htmlZoom = new Map();      // file key -> "fit" | a scale such as 0.75
function declaredWidth(text) {
  let w = 0;
  for (const m of (text || "").slice(0, 20000).matchAll(/(?:\bwidth\s*=\s*["']?|(?:min-)?width\s*:\s*)(\d{3,4})(?:px|["'\s>;])/gi)) {
    if (/max-$/i.test((text || "").slice(Math.max(0, m.index - 4), m.index))) continue;   // a max-width page reflows; it isn't fixed
    const n = Number(m[1]); if (n >= 480 && n <= 4000) w = Math.max(w, n);
  }
  return w;
}
export let htmlPage = { key: null, width: 0 };   // the HTML file showing and its declared width
export function applyHtmlZoom() {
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

export async function loadViewer(project, scrollTop) {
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
      setViewer({ key, mtime: f.mtime });
      setHTML($("vmeta"), `${(f.size / 1024).toFixed(1)} KB · modified ${age(f.mtime)} ago`);
    } catch (e) { if (stale()) return; body.classList.remove("rich"); body.innerHTML = `<div class="vnote">Can’t open: ${esc(String(e))}</div>`; setViewer({ key: fileKey(file), mtime: 0 }); }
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
    setViewer({ key: fileKey(file), mtime: f.mtime });
    setHTML($("vmeta"), `${(f.size / 1024).toFixed(1)} KB · modified ${age(f.mtime)} ago`);
  } catch (e) { if (stale()) return; body.innerHTML = `<div class="vnote">Can’t open: ${esc(String(e))}</div>`; setViewer({ key: fileKey(file), mtime: 0 }); }
}
// Show an absolute path in the viewer (D-034). Returns false if it's in no configured project.
// `asker` is the pane that asked: the file waits beside that session, and neither your tab nor your selection
// moves. With no asker (a link you clicked, or a terminal outside the app) it opens in the project tab you're on,
// or else in the file's own tab. Archived tabs stay archived.
export function openAbsolute(path, asker = null) {
  const match = locate(projects, path);
  if (!match?.rel) return false;
  const {project: home, root, rel} = match;
  if (asker) {
    addFile("pane:" + asker.key, { root, rel }, true);
    if (tab === asker.project && selPane(tab) === asker.key) setViewer({ key: null, mtime: 0 });
    render(); return { where: "beside" };
  }
  const here = projects.find((p) => p.name === tab) || home;
  setTab(here.name); setMenuMode(null);
  openFile(here, rel, root);
  return { where: "tab", project: here.name };
}
// The pane a request came from: by its ancestor pids, else by session id (a sandbox can hide the pids).
export function senderOf(r) {
  const live = [...panes.values()].filter((x) => !x.exited), has = (a, v) => Array.isArray(a) && !!v && a.includes(v);
  return live.find((x) => has(r.pids, x.pid)) || live.find((x) => has(r.sids, x.sid)) || null;
}
// The agent session a request came from. A side terminal counts as the session it sits beside.
export function askerOf(r) {
  const p = senderOf(r);
  return !p || isAgent(p.agent) ? p || null : [...panes.values()].find((x) => isAgent(x.agent) && x.id != null && x.id === p.owner) || null;
}
// Requests from `chirograph-run <cmd>` (D-026): an agent asks the user to run a command. It's typed into a new
// terminal beside the asking session, never with Enter. A new terminal each time, so the text can't land in
// whatever program an existing terminal is running.

export const SAFE_CMD = /^[^\x00-\x1f\x7f]{1,2000}$/;
// ---------- side panel: the file viewer plus plain terminals (D-019: a driver with no capabilities) ----------
// A terminal belongs to the session it was opened beside (owner = that session's PTY id, stable across page
// reloads) and starts in that session's folder. Opened from the project summary, it belongs to the project.
export const side = {};   // project -> { open, active: "file" | pane key | null }
export const sideState = (name) => side[name] || (side[name] = { open: false, active: null });
export const termDriver = () => drivers.find((d) => !isAgent(d.name))?.name || null;
export function selectedItem(name) { const pr = projects.find((p) => p.name === name); return pr ? items(pr).find((i) => i.key === selMap[name]) || null : null; }
function sideOwner(name) { return selectedItem(name)?.pane?.id ?? null; }
export function termsHere(name) {
  const owner = sideOwner(name);
  return [...panes.values()].filter((p) => p.project === name && !isAgent(p.agent) && !p.exited && (p.owner ?? null) === owner);
}
export function openTerminal(name, fresh = false) {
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
export function openViewer() {
  if (!fileFor(tab)) { swOpen("files"); return; }
  const ss = sideState(tab); ss.open = true; ss.active = "file"; render();
}
export function toggleTerminal() {
  if (!tab || tab === "home" || tab === "overview") return;
  const ss = sideState(tab);
  if (ss.open && typeof ss.active === "number" && termsHere(tab).some((p) => p.key === ss.active)) {
    ss.open = false; render();
    const sel = selectedItem(tab); sel?.pane?.term.focus();
  } else openTerminal(tab);
}
