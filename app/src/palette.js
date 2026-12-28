// ⌘K: filter or create.
import { secs, age, setHTML } from "./refresh.js";
import { sessionMatch, agentOf, folders, sessionWho } from "./sessions.js";
import { invoke } from "@tauri-apps/api/core";
import { fileKey, fileSets, loadTouched, openFile, ownerOf, selectedItem, touchedCache } from "./files.js";
import { actionText, isStopped, touchTs } from "./health.js";
import { agentName, agentTag, caps, defaultAgent, esc, items, projectOf, projects, render, selMap, setTab, statuses, tab, titleOf, waitText } from "./main.js";
import { setArchived } from "./tabs.js";
import { newSession } from "./terminals.js";

// ---------- ⌘K: filter or create (Rex's session picker) ----------
// Live sessions and projects, plus history for nonempty searches. Order is facts only: stopped on you (longest first), then the
// agent moving, then by when you last touched it; projects follow. Typing filters by words; Enter jumps.
// With no match, Enter starts a new session in the current project, named what you typed.
export const sw = { el: null, input: null, list: null, rows: [], idx: 0, mode: "go", history: new Map(), request: null, warning: "" };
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
    if (!["ended", "dead"].includes(sessionWho(st, null, caps(agent).includes("pid"), caps(agent).includes("session_end")))) continue;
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
export function swOpen(mode = "go") {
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
export function swClose() {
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
  if (r.kind === "session") { if (r.p.archived) setArchived(r.p.name, false); setTab(r.p.name); selMap[r.p.name] = r.i.key; render(); selectedItem(tab)?.pane?.term.focus(); }
  else if (r.kind === "project") { if (r.p.archived) setArchived(r.p.name, false); else { setTab(r.p.name); render(); } }
  else newSession(r.p.name, { label: r.label });
}
