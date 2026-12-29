export const agentOf = (x) => x?.agent || "claude";
export const folders = (p) => [p.path, ...(Array.isArray(p.also) ? p.also : [])];

export function locate(projects, path) {
  if (!path) return null;
  let best = null;
  for (const project of projects) for (const root of folders(project)) {
    if (root && (!best || root.length > best.root.length) && (path === root || path.startsWith(root + "/")))
      best = { project, root, rel: path.slice(root.length + 1) };
  }
  return best;
}

// `reportsEnd`: the agent's driver declares session_end. For one that does, a dead process without an end event is
// a crash worth showing ("dead"); for one that doesn't (Antigravity), a dead process is simply how its sessions end.
export function sessionWho(st, pane, hasPid, reportsEnd = true) {
  const alive = hasPid ? st.alive : pane ? !pane.exited : null;
  return st.who === "ended" ? "ended" : alive === false ? (reportsEnd ? "dead" : "ended") : st.who;
}

// Keep the Mac awake (D-056) while any session's move is the agent's and it has shown activity (a hook event or
// terminal output) within AWAKE_MS: a hung session that only looks busy must not hold the Mac awake all night.
export const AWAKE_MS = 20 * 60e3;
export function wantsAwake(sessions, now = Date.now()) {
  return sessions.some(({ who, lastEvent, lastOut }) => who === "agent"
    && now - Math.max(Date.parse(lastEvent || "") || 0, lastOut || 0) < AWAKE_MS);
}

// Return changes only. A live PID supersedes an ended binding after /clear, and for agents that report a PID a
// newer session in the pane's own process supersedes the bound one even if it never ended: one process holds one
// conversation at a time, and some agents (Antigravity) report no session end when a new conversation starts.
// For agents without PIDs only accept an unambiguous match in both directions.
export function reconcile(panes, statuses, caps, projectOf) {
  const live = panes.filter(p => !p.exited && p.id != null && caps(p.agent).length);
  const bySid = new Map(statuses.map(st => [st.session_id, st]));
  const bound = new Set(live.map(p => p.sid).filter(Boolean));
  const changes = new Map();
  const proposals = new Map();
  for (const st of statuses) {
    if (st.who === "ended" || bound.has(st.session_id)) continue;
    const agent = agentOf(st), pid = caps(agent).includes("pid");
    const started = Date.parse(st.started_at || st.since || "");
    const candidates = live.filter(p => {
      if (p.agent !== agent) return false;
      const cur = p.sid && bySid.get(p.sid);
      if (pid) return st.alive !== false && st.pid && p.pid === st.pid
        && (!cur || cur.who === "ended" || Date.parse(cur.started_at || cur.since || "") < started);
      if (p.sid && cur?.who !== "ended") return false;
      return projectOf(st.cwd)?.name === p.project && p.startedAt <= started + 2000
        && (!p.sid || started >= Date.parse(bySid.get(p.sid).last_event_at));
    });
    const recent = candidates.filter(p => p.lastEnter && p.lastEnter <= started + 2000 && started - p.lastEnter < 15000);
    const matches = recent.length ? recent : candidates;
    if (matches.length !== 1) continue;
    const p = matches[0];
    proposals.set(p, proposals.has(p) ? null : st.session_id);
  }
  for (const [p, sid] of proposals) if (sid) changes.set(p, sid);
  return changes;
}

// ⌘↑/⌘↓: the next open row in the rail's displayed order, wrapping. Ended and dead rows are skipped.
// With no selection, down starts at the top and up at the bottom.
export function stepSession(rows, key, dir) {
  const n = rows.length, at = rows.findIndex(r => r.key === key);
  const from = at < 0 ? (dir > 0 ? -1 : n) : at;
  for (let k = 1; k <= n; k++) {
    const r = rows[(((from + dir * k) % n) + n) % n];
    if (r.who !== "ended" && r.who !== "dead") return r.key;
  }
  return null;
}

export function snapshot(panes, statuses, titleOf) {
  const bySid = new Map(statuses.map(st => [st.session_id, st]));
  const list = [];
  for (const p of panes) {
    if (p.exited || !p.sid) continue;
    const st = bySid.get(p.sid);
    list.push({ session_id: p.sid, cwd: st?.cwd || p.cwd, project: p.project, agent: p.agent, label: st ? titleOf(st) : p.label });
  }
  return list;
}

// Recover a missing tmux binding only when both sides are unique. If an
// already attached pane took over an old PID after /clear, discard its stale save.
export function restoreAction(saved, list, panes, statuses, caps) {
  const agent = agentOf(saved);
  const st = statuses.find(x => x.session_id === saved.session_id);
  if (panes.some(p => p.sid === saved.session_id)) return "skip";
  if (st?.who === "ended" && st.pid && caps(agent).includes("pid") &&
      panes.some(p => !p.exited && p.agent === agent && p.pid === st.pid && p.sid)) return "skip";
  if (st?.alive && st.who !== "ended") return "defer";
  const same = x => x.project === saved.project && agentOf(x) === agent;
  const unbound = panes.filter(p => same(p) && p.tmux && !p.exited && !p.sid);
  if (!unbound.length) return "resume";
  const missing = list.filter(x => same(x) && !panes.some(p => p.sid === x.session_id));
  return unbound.length === 1 && missing.length === 1 ? unbound[0] : "defer";
}

// One hit per session. Words can span prompts, but never sessions. Prefer a
// single matching excerpt over several fragments from the same conversation.
export function sessionMatch(words, metadata, excerpts = []) {
  const title = metadata.toLowerCase();
  const missing = words.filter(w => !title.includes(w));
  if (!missing.length) return [];
  const remaining = new Set(missing), parts = [];
  for (const excerpt of excerpts) {
    const hits = new Set(excerpt.words); // literal hits from grep
    if (missing.every(w => hits.has(w))) return [excerpt];
    const found = [...remaining].filter(w => hits.has(w));
    if (found.length) {
      parts.push(excerpt);
      for (const w of found) remaining.delete(w);
    }
  }
  return remaining.size ? null : parts;
}
