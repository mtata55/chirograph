// Workstreams (Phase 1, D-050): which sessions belong together. Pure functions, tested in workstreams.test.js.
//
// Shape of ~/.chirograph/workstreams.json:
//   { workstreams: [ { id, project, title, created, open, sessions: [ { sid, how, added } ] } ] }
// A session with no entry is its own workstream: a plain row. Entries exist only for workstreams the user made,
// by grouping, adding a second agent or continuing in a fresh session. Nothing is filed by guessing.

export const empty = () => ({ workstreams: [] });

export function wsOf(data, sid) {
  if (!sid) return null;
  return data.workstreams.find((w) => w.sessions.some((s) => s.sid === sid)) || null;
}

let seq = 0;
const newId = (now) => `ws_${now.toString(36)}${(seq++).toString(36)}`;

// Put sessions in one workstream. If any is already in one, the others join it; if they are in different ones,
// those merge (the older keeps its id, start time and title). Returns new data; the input is not changed.
export function addSessions(data, project, sids, how, now = Date.now()) {
  const want = [...new Set(sids.filter(Boolean))];
  if (want.length < 2 && !want.some((sid) => wsOf(data, sid))) return data;
  const existing = [...new Set(want.map((sid) => wsOf(data, sid)).filter(Boolean))]
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
  const keep = existing[0]
    ? structuredClone(existing[0])
    : { id: newId(now), project, title: null, created: new Date(now).toISOString(), open: true, sessions: [] };
  for (const other of existing.slice(1)) {
    for (const s of other.sessions) if (!keep.sessions.some((k) => k.sid === s.sid)) keep.sessions.push(s);
    keep.title = keep.title || other.title;
  }
  for (const sid of want)
    if (!keep.sessions.some((s) => s.sid === sid)) keep.sessions.push({ sid, how, added: new Date(now).toISOString() });
  const gone = new Set(existing.map((w) => w.id));
  return { ...data, workstreams: [...data.workstreams.filter((w) => !gone.has(w.id)), keep] };
}

// Take a session out of its workstream. A workstream left with no sessions is dropped; one left with a single
// session stays, so its start time and title survive (the session simply shows as a plain row).
export function removeSession(data, sid) {
  const w = wsOf(data, sid); if (!w) return data;
  const left = w.sessions.filter((s) => s.sid !== sid);
  const rest = data.workstreams.filter((x) => x.id !== w.id);
  return { ...data, workstreams: left.length ? [...rest, { ...w, sessions: left }] : rest };
}

export function setOpen(data, id, open) {
  return { ...data, workstreams: data.workstreams.map((w) => (w.id === id ? { ...w, open } : w)) };
}

// Group the rail's quiet items (already in display order) into plain rows and folders. A workstream becomes a
// folder only while it has two or more live members in the list; it takes the place of its first member.
export function units(items, data, sidOf, live) {
  const count = new Map();
  for (const i of items) { const w = wsOf(data, sidOf(i)); if (w && live(i)) count.set(w.id, (count.get(w.id) || 0) + 1); }
  const out = [], placed = new Set();
  for (const i of items) {
    const w = wsOf(data, sidOf(i));
    if (w && live(i) && count.get(w.id) >= 2) {
      if (placed.has(w.id)) continue;
      placed.add(w.id);
      out.push({ kind: "folder", ws: w, members: items.filter((j) => live(j) && wsOf(data, sidOf(j))?.id === w.id) });
    } else out.push({ kind: "row", item: i, ws: w });
  }
  return out;
}

// A folder's status is its most urgent member's: needs you, then working, then your pick, your move, done.
const ORDER = ["needs", "working", "your_pick", "your_move", "done"];
export function folderState(members, stateOf) {
  const states = members.map(stateOf).filter(Boolean);
  return ORDER.find((s) => states.includes(s)) || null;
}

// When the workstream began: its own start time, which a fresh session never resets.
export function startedAt(w) { return w ? Date.parse(w.created) : null; }
