// Smoke test for the page: load the real app in headless Chrome against a stand-in for the Tauri backend, and
// fail on any uncaught error or if start-up doesn't reach its last steps (attaching terminals, polling requests).
//
//   npm run smoke                 synthetic data, plus this machine's projects, sessions and tmux panes if present
//   npm run smoke -- --synthetic  synthetic data only (what a fresh clone or CI sees)
//
// Why it exists: on 28 Dec a module split passed the build, the type check and the unit tests, then blanked the
// running window. The bug only ran with live terminal panes, which only a loaded page with real-shaped data reaches.
// Needs Google Chrome (or CHROME=/path/to/chrome). Nothing here is written to the repository.
import { createServer } from "vite";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(APP, "..");
const synthetic = process.argv.includes("--synthetic");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(CHROME)) { console.error(`smoke: no Chrome at ${CHROME} (set CHROME=...)`); process.exit(2); }

// ---- data: a synthetic project with two live agent panes, then this machine's own data on top
const sid = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const data = {
  projects: [{ name: "smoke", path: REPO, area: "", mode: "", goal: "" }],
  sessions: [1, 2].map((n) => ({ session_id: sid(n), agent: n === 1 ? "claude" : "codex", cwd: REPO, who: n === 1 ? "me" : "agent",
    reason: n === 1 ? "turn_end" : "tool", since: new Date().toISOString(), last_event_at: new Date().toISOString(),
    title: `smoke session ${n}`, alive: null })),
  tmux_sessions: [1, 2].map((n) => ({ name: `cg-smoke-${n}`, pid: null,
    meta: { agent: n === 1 ? "claude" : "codex", cwd: REPO, label: `smoke session ${n}`, owner: null, project: "smoke", sid: sid(n) } })),
  drivers: readdirSync(join(REPO, "drivers")).filter((f) => f.endsWith(".json")).map((f) => {
    const d = JSON.parse(readFileSync(join(REPO, "drivers", f), "utf8"));
    return { name: d.name, family: d.family, capabilities: d.capabilities || [], picker: typeof d.picker === "string", icon: null };
  }),
};
const home = process.env.CHIROGRAPH_HOME || join(homedir(), ".chirograph");
if (!synthetic && existsSync(join(home, "projects.json"))) {
  data.projects.push(...JSON.parse(readFileSync(join(home, "projects.json"), "utf8")));
  const dir = join(home, "status");
  for (const f of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : []) {
    try { data.sessions.push({ ...JSON.parse(readFileSync(join(dir, f), "utf8")), alive: null }); } catch {}
  }
  try {
    const out = execFileSync("tmux", ["-L", "chirograph", "list-sessions", "-F", "#{session_name}\t#{pane_pid}\t#{@cg_meta}"], { encoding: "utf8" });
    for (const line of out.split("\n").filter(Boolean)) {
      const [name, pid, meta] = line.split("\t");
      let m = null; try { m = JSON.parse(meta); } catch {}
      data.tmux_sessions.push({ name, pid: Number(pid) || null, meta: m });
    }
  } catch {}   // no tmux server: synthetic panes only
}
data.pty_list = data.tmux_sessions.map((t, i) => ({ id: i + 1, pid: t.pid, meta: t.meta || {}, exited: false, code: null, tmux: t.name }));
Object.assign(data, { tmux_titles: {}, load_open: [], load_workstreams: { workstreams: [] }, overview: [], take_requests: [],
  touched_files: [], list_dir: [], default_cwd: REPO, search_prompts: {}, browser_status: { docked: false } });

// ---- the stand-in backend, injected before the app's own script
const stub = `
window.__SMOKE_DATA__ = ${JSON.stringify(data)};
window.addEventListener("error", (e) => console.log("SMOKE-ERROR " + e.message + " at " + e.filename + ":" + e.lineno));
window.addEventListener("unhandledrejection", (e) => console.log("SMOKE-REJECTION " + String(e.reason && (e.reason.stack || e.reason))));
let cb = 0; const seen = new Set();
window.__TAURI_INTERNALS__ = {
  transformCallback: () => ++cb,
  invoke: async (cmd, args) => {
    if (!seen.has(cmd)) { seen.add(cmd); console.log("SMOKE-CALL " + cmd); }
    if (cmd === "tmux_set_meta") console.log("SMOKE-META " + JSON.stringify(args));
    if (cmd.startsWith("plugin:")) return 1;
    const d = window.__SMOKE_DATA__;
    if (cmd in d) return JSON.parse(JSON.stringify(d[cmd]));
    if (cmd === "read_json") throw "no such file";
    if (cmd === "pty_attach") return { b64: "", rows: 24, cols: 80, exited: false, code: null };
    if (cmd === "pty_spawn") return { id: 900 + cb, pid: null, tmux: null };
    return null;
  },
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };`;
const inject = { name: "smoke-stub", transformIndexHtml: (html) => html.replace(/<script type="module"/, `<script>${stub}</script>\n<script type="module"`) };

const server = await createServer({ root: APP, configFile: false, logLevel: "error", plugins: [inject], server: { port: 0, strictPort: false, hmr: false } });
await server.listen();
const url = server.resolvedUrls.local[0];
const profile = mkdtempSync(join(tmpdir(), "chirograph-smoke-"));
const stderr = await new Promise((done) => {
  const p = spawn(CHROME, ["--headless=new", "--disable-gpu", `--user-data-dir=${profile}`, "--enable-logging=stderr", "--v=0",
    "--virtual-time-budget=8000", "--dump-dom", url], { stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; p.stderr.on("data", (b) => (err += b));
  const timer = setTimeout(() => p.kill("SIGKILL"), 60000);
  p.on("close", () => { clearTimeout(timer); done(err); });
});
await server.close();
rmSync(profile, { recursive: true, force: true });

// ---- verdict
const lines = stderr.split("\n").filter((l) => l.includes(":CONSOLE")).map((l) => l.replace(/.*CONSOLE:\d+\] /, "").replace(/, source: .*/, ""));
const calls = new Set(lines.filter((l) => l.includes("SMOKE-CALL")).map((l) => l.match(/SMOKE-CALL (\S+)/)[1].replace(/"$/, "")));
const errors = lines.filter((l) => /SMOKE-ERROR|SMOKE-REJECTION|Uncaught/.test(l));
const required = ["projects", "sessions", "pty_list", "pty_attach", "take_requests"];
const missing = required.filter((c) => !calls.has(c));
if (process.env.SMOKE_VERBOSE) console.log("calls: " + [...calls].sort().join(", "));
if (process.env.SMOKE_VERBOSE) for (const l of lines.filter((l) => l.includes("SMOKE-META"))) console.log("  " + l.slice(0, 220));
console.log(`smoke: ${data.projects.length} projects, ${data.sessions.length} sessions, ${data.pty_list.length} panes; ${calls.size} backend commands called`);
for (const e of errors) console.log("  error: " + e.slice(0, 300));
if (missing.length) console.log("  start-up never reached: " + missing.join(", "));
if (errors.length || missing.length) { console.log("smoke: FAIL"); process.exit(1); }
console.log("smoke: OK");
