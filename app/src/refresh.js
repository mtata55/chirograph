// IPC returns fresh objects. Compare their contents, independent of directory
// enumeration order. Live tool timestamps alone don't change the display.
export function sessionKey(statuses, titles) {
  const rows = statuses.map(({ last_event, last_event_at, transcript_path, ...st }) => {
    if (st.who === "ended") st.last_event_at = last_event_at;
    return st;
  });
  rows.sort((a, b) => String(a.session_id).localeCompare(String(b.session_id)));
  return JSON.stringify([rows, titles]);
}

export const H72 = 72 * 3600, HOT_SECS = 14 * 86400, STOP_HOT = 15 * 60;
export const START_MS = 5000;
export const stopped = (who, reason) => who === "me" && /^(permission|question)/.test(reason || "");
export const millis = ts => typeof ts === "number" ? ts : Date.parse(ts);
export const secs = ts => Math.max(0, Math.floor((Date.now() - millis(ts)) / 1000));
export function ago(ts) {
  const s = secs(ts);
  if (!Number.isFinite(s)) return "—";
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}

// Only these clock boundaries change session grouping, colour or membership.
export function nextTransition(statuses, panes, now = Date.now()) {
  let next = Infinity;
  function consider(at) { if (at > now && at < next) next = at; }
  function health(at) {
    consider(at + H72 * 1000);
    consider(at + HOT_SECS * 1000);
  }
  for (const st of statuses) {
    if (st.who === "ended") {
      consider(millis(st.last_event_at || st.since) + HOT_SECS * 1000);
      continue;
    }
    health(millis(st.last_prompt_at || st.since));
    if (stopped(st.who, st.reason))
      consider(millis(st.since) + (STOP_HOT + 1) * 1000);
  }
  for (const p of panes) if (!p.exited && !p.sid) {
    consider(p.startedAt + START_MS);
    health(p.startedAt);
  }
  return next;
}

// Keep changing text out of the HTML used for comparison.
export const age = ts => `<time data-age="${millis(ts)}"></time>`;
export function refreshAges(root) {
  for (const el of root.querySelectorAll("time[data-age]")) {
    const value = ago(Number(el.dataset.age));
    if (el.textContent !== value) el.textContent = value;
  }
}

const previous = new WeakMap();
export function setHTML(el, html) {
  if (previous.get(el) === html) return;
  el.innerHTML = html;
  previous.set(el, html);
  refreshAges(el);
}
