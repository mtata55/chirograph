// Requests from `chirograph open` and `chirograph run` (D-026, D-034): find the asking session, act, answer.
import { invoke } from "@tauri-apps/api/core";
import { isAgent, openInBrowser, panes, projectOf, projects, render, selMap, tab } from "./main.js";
import { openAbsolute, sideState, termDriver } from "./files.js";
import { newSession } from "./terminals.js";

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
// Requests from `chirograph run <cmd>` (D-026): an agent asks the user to run a command. It's typed into a new
// terminal beside the asking session, never with Enter. A new terminal each time, so the text can't land in
// whatever program an existing terminal is running.

export const SAFE_CMD = /^[^\x00-\x1f\x7f]{1,2000}$/;

// Returns the answer `chirograph run` waits for: where the command was typed, or why it wasn't.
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
export async function pollRequests() {
  try {
    const requests = await invoke("take_requests", { since: requestStart });
    for (const {kind, payload} of requests) {
      // `chirograph open` and `chirograph run` wait for an answer, so they report what happened instead of assuming.
      if (kind === "run") handleRun(payload).then((a) => answerRequest(payload, a),
        (e) => { console.warn(e); answerRequest(payload, { where: "refused", reason: "error in the app" }); });
      else if (kind === "browse") {
        if (typeof payload.url !== "string") answerRequest(payload, { where: "refused", reason: "missing url" });
        else openInBrowser(payload.url).then(() => answerRequest(payload, { where: "docked" }),
          (e) => { console.warn(e); answerRequest(payload, { where: "refused", reason: String(e) }); });
      }
      else if (typeof payload.path === "string")
        answerRequest(payload, openAbsolute(payload.path, askerOf(payload)) || { where: "refused", reason: "outside the project folders" });
    }
  } catch (e) { console.warn(e); }
  finally { setTimeout(pollRequests, 800); }
}
