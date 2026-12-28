// Overview (D-030..D-033): areas, then projects.
import { setHTML } from "./refresh.js";
import { invoke } from "@tauri-apps/api/core";
import { $, esc, items, mine, projects, render } from "./main.js";
import { visible } from "./tabs.js";

// ---------- overview (D-030..D-033): areas, then projects; facts from git and the event log ----------
export const ov = { facts: null, areas: null, at: 0, loading: false, open: null, err: null };
export async function loadOverview() {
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
export const brokenFloors = () => (ov.areas || []).filter((a) => floorState(a).cls === "broken").length;

export function renderOverview() {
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
