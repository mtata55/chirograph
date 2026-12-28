// Chirograph spike: real `claude` in an embedded PTY + xterm.js inside Tauri.
// PTYs live in the Rust process, not the webview: each keeps a ring buffer of recent output and an
// optional subscriber, so a reloaded page (dev hot reload) re-attaches to live sessions instead of killing them.

mod events;
mod requests;

use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::State;

/// Output state shared between the reader thread and attach calls. Processing and sending happen
/// under this one lock, as do snapshot-and-subscribe, so a re-attach sees no gap and no duplicate.
/// `vt` is a terminal emulator kept in step with the PTY (like tmux): a re-attaching page gets a snapshot
/// of the actual screen, not a replay of raw output. Replay breaks inline TUIs (Codex), whose
/// cursor-relative redraws land in the wrong place in a fresh terminal of a different width.
struct Shared {
    vt: vt100::Parser,
    sub: Option<Channel<PtyEvent>>,
    exited: Option<Option<u32>>,
}

/// Escape codes that recreate the PTY's current screen, cursor, colours, input modes and title in a
/// fresh terminal of the same size.
fn screen_snapshot(vt: &vt100::Parser) -> Vec<u8> {
    let screen = vt.screen();
    let mut out = Vec::new();
    if screen.alternate_screen() { out.extend_from_slice(b"\x1b[?1049h"); }   // full-screen apps (Claude) live here
    out.extend_from_slice(&screen.state_formatted());
    out
}

struct Pty {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Box<dyn MasterPty + Send>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    pid: Option<u32>,
    meta: serde_json::Value,
    shared: Arc<Mutex<Shared>>,
    /// tmux session hosting the agent (D-029). The PTY is only a viewer attached to it.
    tmux: Option<String>,
}

#[derive(Default)]
struct Ptys {
    next: AtomicU32,
    map: Arc<Mutex<HashMap<u32, Pty>>>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "t")]
enum PtyEvent {
    Data { b64: String },
    Exit { code: Option<u32> },
}

#[tauri::command]
fn default_cwd() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".into())
}

/// mode: "claude" | "resume:<session id>" | "shell" | "selftest:<nbytes>"
/// meta: opaque frontend data (project, label, session id) handed back by pty_list after a reload.
#[tauri::command]
fn pty_spawn(
    state: State<Ptys>,
    mode: String,
    cwd: String,
    cols: u16,
    rows: u16,
    meta: Option<serde_json::Value>,
    on_event: Channel<PtyEvent>,
) -> Result<Spawned, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    // Login shell so PATH etc. match a normal terminal even when launched from Finder.
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut tmux_name: Option<String> = None;
    let mut cmd = CommandBuilder::new(&shell);
    if let Some(name) = mode.strip_prefix("tmux:") {
        // Re-attach a viewer to an agent session that kept running in tmux (after an app restart).
        if !valid_tmux_name(name) { return Err("bad tmux session name".into()) }
        tmux(&["has-session", "-t", name])?;
        cmd = tmux_attach_cmd(name)?;
        tmux_name = Some(name.to_string());
    } else if let Some(launch) = build_agent_command(&mode, &load_driver)? {
        // Agent sessions: the command comes from the agent's driver file (D-019/D-020).
        let agent_cmd = launch.command;
        if tmux_bin().is_some() && launch.hosted {
            // Host the agent in tmux so it outlives the app (D-029); this PTY is just a viewer.
            let name = format!("cg-{}-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0), state.next.load(Ordering::SeqCst) + 1);
            let lang = std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".into());
            let inner = format!("exec {agent_cmd}");
            let (c, r) = (cols.to_string(), rows.to_string());
            tmux(&["new-session", "-d", "-s", &name, "-x", &c, "-y", &r, "-c", &cwd,
                   "/usr/bin/env", "TERM_PROGRAM=Chirograph", "COLORTERM=truecolor", &format!("LANG={lang}"),
                   &shell, "-l", "-c", &inner])?;
            let m = meta.clone().unwrap_or(serde_json::Value::Null).to_string();
            let _ = tmux(&["set-option", "-t", &name, "@cg_meta", &m]);
            cmd = tmux_attach_cmd(&name)?;
            tmux_name = Some(name);
        } else {
            cmd.args(["-l", "-c", &format!("exec {agent_cmd}")]);
        }
    } else if let Some(n) = mode.strip_prefix("selftest:") {
        let n: u64 = n.parse().map_err(|_| "bad selftest size")?;
        // Raw mode: no canonical line limit, no echo. Hash exactly n bytes of input.
        cmd.args(["-c", &format!("stty raw -echo; head -c {n} | shasum -a 256; stty sane")]);
    } else {
        cmd.arg("-l");
    }
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Chirograph");
    if std::env::var("LANG").is_err() {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    // `exec claude` keeps the PID, so this is the claude PID the hook records: the pane<->session join key.
    // In tmux, the agent is tmux's pane process, not our viewer, so ask tmux for it.
    let pid = match &tmux_name { Some(n) => tmux_pane_pid(n), None => child.process_id() };
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let child = Arc::new(Mutex::new(child));
    let shared = Arc::new(Mutex::new(Shared { vt: vt100::Parser::new(rows, cols, 0), sub: Some(on_event), exited: None }));
    let id = state.next.fetch_add(1, Ordering::SeqCst) + 1;
    state.map.lock().unwrap().insert(id, Pty {
        writer: Arc::new(Mutex::new(writer)), master: pair.master, child: child.clone(), pid, meta: meta.unwrap_or(serde_json::Value::Null), shared: shared.clone(),
        tmux: tmux_name.clone(),
    });

    std::thread::spawn(move || {
        // Keep reading even with no page attached: an unread PTY would eventually block claude.
        let mut chunk = [0u8; 65536];
        let b64 = base64::engine::general_purpose::STANDARD;
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut sh = shared.lock().unwrap();
                    sh.vt.process(&chunk[..n]);
                    if let Some(ch) = &sh.sub {
                        if ch.send(PtyEvent::Data { b64: b64.encode(&chunk[..n]) }).is_err() { sh.sub = None; }
                    }
                }
            }
        }
        // Entry stays in the map (marked exited) so a reloaded page can still show its last output.
        // EOF can precede process exit. Keep kill available even in that interval.
        let code = loop {
            let status = child.lock().unwrap().try_wait();
            match status {
                Ok(Some(exit)) => break Some(exit.exit_code()),
                Err(_) => break None,
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
            }
        };
        let mut sh = shared.lock().unwrap();
        sh.exited = Some(code);
        if let Some(ch) = &sh.sub { let _ = ch.send(PtyEvent::Exit { code }); }
    });

    Ok(Spawned { id, pid, tmux: tmux_name })
}

#[derive(Serialize)]
struct PtyInfo { id: u32, pid: Option<u32>, meta: serde_json::Value, exited: bool, code: Option<u32>, tmux: Option<String> }

/// Every PTY this process holds, for a page that just (re)loaded.
#[tauri::command]
fn pty_list(state: State<Ptys>) -> Vec<PtyInfo> {
    let map = state.map.lock().unwrap();
    let mut out: Vec<PtyInfo> = map.iter().map(|(id, p)| {
        let ex = p.shared.lock().unwrap().exited;
        PtyInfo { id: *id, pid: p.pid, meta: p.meta.clone(), exited: ex.is_some(), code: ex.flatten(), tmux: p.tmux.clone() }
    }).collect();
    out.sort_by_key(|p| p.id);
    out
}

#[derive(Serialize)]
struct Attached { b64: String, rows: u16, cols: u16, exited: bool, code: Option<u32> }

/// Re-attach a page to a live PTY: returns the buffered output and makes `on_event` the subscriber.
#[tauri::command]
fn pty_attach(state: State<Ptys>, id: u32, on_event: Channel<PtyEvent>) -> Result<Attached, String> {
    let shared = state.map.lock().unwrap().get(&id).ok_or("no such pty")?.shared.clone();
    let mut sh = shared.lock().unwrap();
    let b64 = base64::engine::general_purpose::STANDARD.encode(screen_snapshot(&sh.vt));
    let (rows, cols) = sh.vt.screen().size();
    let ex = sh.exited;
    sh.sub = Some(on_event);
    Ok(Attached { b64, rows, cols, exited: ex.is_some(), code: ex.flatten() })
}

/// Drop a PTY entry (after it exited or was killed) so pty_list stops returning it.
#[tauri::command]
fn pty_forget(state: State<Ptys>, id: u32) {
    state.map.lock().unwrap().remove(&id);
}

#[derive(Serialize)]
struct Spawned { id: u32, pid: Option<u32>, tmux: Option<String> }

// ---------- tmux host (D-029): agent sessions live in tmux, so quitting or restarting the app never kills them ----------

#[cfg(not(test))]
const TMUX_SOCKET: &str = "chirograph";
#[cfg(test)]
const TMUX_SOCKET: &str = "chirograph-tests";
const TMUX_CONF: &str = "# Written by Chirograph at launch (D-029). Agent sessions run here so they outlive the app.
# tmux stays invisible: no status bar, no prefix key (it never steals a keystroke), no Esc delay.
set -g prefix None
set -g prefix2 None
unbind-key C-b
set -g status off
set -s escape-time 0
set -g history-limit 50000
set -g mouse on
set -g focus-events on
set -s extended-keys on
set -g allow-passthrough on
set -g window-size latest
set -g aggressive-resize on
set -g default-terminal tmux-256color
set -as terminal-features ',xterm-256color:RGB:hyperlinks:clipboard:extkeys'
set -g exit-empty on
# A mouse selection is copied to the Mac clipboard.
bind -T copy-mode MouseDragEnd1Pane send -X copy-pipe-and-cancel pbcopy
bind -T copy-mode-vi MouseDragEnd1Pane send -X copy-pipe-and-cancel pbcopy
";

fn tmux_bin() -> Option<&'static str> {
    ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux"].into_iter().find(|p| std::path::Path::new(p).exists())
}

fn tmux_conf() -> std::path::PathBuf {
    #[cfg(test)]
    let f = std::env::temp_dir().join(format!("cg-tmux-{}.conf", std::process::id()));
    #[cfg(not(test))]
    let f = wb_home().join("tmux.conf");
    if std::fs::read_to_string(&f).ok().as_deref() != Some(TMUX_CONF) {
        let _ = std::fs::create_dir_all(f.parent().unwrap());
        let _ = std::fs::write(&f, TMUX_CONF);
    }
    f
}

/// Run a tmux command against Chirograph's private server.
fn tmux(args: &[&str]) -> Result<String, String> {
    let bin = tmux_bin().ok_or("tmux is not installed")?;
    let conf = tmux_conf();
    let out = std::process::Command::new(bin).args(["-L", TMUX_SOCKET, "-f"]).arg(&conf).args(args)
        .output().map_err(|e| e.to_string())?;
    if !out.status.success() { return Err(String::from_utf8_lossy(&out.stderr).trim().to_string()) }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn tmux_attach_cmd(name: &str) -> Result<CommandBuilder, String> {
    let bin = tmux_bin().ok_or("tmux is not installed")?;
    let mut c = CommandBuilder::new(bin);
    c.arg("-L"); c.arg(TMUX_SOCKET); c.arg("-f"); c.arg(tmux_conf()); c.args(["attach-session", "-t", name]);
    Ok(c)
}

fn tmux_pane_pid(name: &str) -> Option<u32> {
    tmux(&["display-message", "-p", "-t", name, "#{pane_pid}"]).ok().and_then(|s| s.trim().parse().ok())
}

fn valid_tmux_name(n: &str) -> bool {
    n.starts_with("cg-") && n.len() < 80 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Agent sessions still running in tmux, for re-attaching after an app restart.
#[tauri::command(async)]
fn tmux_sessions() -> Vec<serde_json::Value> {
    let Ok(out) = tmux(&["list-sessions", "-F", "#{session_name}\t#{pane_pid}\t#{@cg_meta}"]) else { return vec![] };
    out.lines().filter_map(|l| {
        let mut f = l.splitn(3, '\t');
        let (name, pid, meta) = (f.next()?, f.next()?, f.next().unwrap_or(""));
        if !valid_tmux_name(name) { return None }
        Some(serde_json::json!({ "name": name, "pid": pid.parse::<u32>().ok(),
            "meta": serde_json::from_str::<serde_json::Value>(meta).unwrap_or(serde_json::Value::Null) }))
    }).collect()
}

/// The title each agent pane has set for itself (OSC 0/2, kept by tmux as pane_title), by tmux session name.
/// One tmux call; polled with the session list so the rail can name sessions the way the agent does.
#[tauri::command(async)]
fn tmux_titles() -> std::collections::HashMap<String, String> {
    let Ok(out) = tmux(&["list-panes", "-a", "-F", "#{session_name}\t#{pane_title}\t#{host}\t#{host_short}"]) else { return Default::default() };
    out.lines().filter_map(|l| {
        let mut f = l.split('\t');
        let (name, title, host, short) = (f.next()?, f.next()?, f.next().unwrap_or(""), f.next().unwrap_or(""));
        (valid_tmux_name(name) && is_title(title, host, short)).then(|| (name.to_string(), title.chars().take(200).collect()))
    }).collect()
}

/// A pane title the agent set. tmux starts every pane titled with the host name, so an agent that never sets a
/// title (Antigravity) would otherwise be named after the machine.
fn is_title(title: &str, host: &str, short: &str) -> bool {
    let t = title.trim();
    !t.is_empty() && t != host && t != short
}

/// Keep a tmux session's metadata current (e.g. the agent's session id once it's known).
#[tauri::command]
fn tmux_set_meta(name: String, meta: serde_json::Value) -> Result<(), String> {
    if !valid_tmux_name(&name) { return Err("bad tmux session name".into()) }
    tmux(&["set-option", "-t", &name, "@cg_meta", &meta.to_string()]).map(|_| ())
}

// ---------- agent drivers (docs/agent-drivers.md) ----------

/// CHIROGRAPH_DRIVERS if set, else the drivers in the source tree this app was built from (D-051), so a clone
/// works wherever it lives.
fn drivers_dir() -> std::path::PathBuf {
    if let Ok(d) = std::env::var("CHIROGRAPH_DRIVERS") { return d.into() }
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks/drivers")
}

fn load_driver(name: &str) -> Result<serde_json::Value, String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
        return Err(format!("bad agent name: {name}"));
    }
    let t = std::fs::read_to_string(drivers_dir().join(format!("{name}.json"))).map_err(|_| format!("no driver for agent '{name}'"))?;
    serde_json::from_str(&t).map_err(|e| format!("driver {name}: {e}"))
}

struct Launch { command: String, hosted: bool }

/// Pure: build the shell command for a mode from a driver's templates.
///   start:<agent> · resume:<agent>:<session_id> · picker:<agent>
///   legacy (Claude-only callers): "claude" · "resume:<uuid>" · "resume-picker"
/// Returns Ok(None) for modes that aren't agent sessions (shell, selftest).
fn build_agent_command(mode: &str, driver_for: &dyn Fn(&str) -> Result<serde_json::Value, String>) -> Result<Option<Launch>, String> {
    let (agent, kind, sid) = if mode == "claude" { ("claude", "start", None) }
        else if mode == "resume-picker" { ("claude", "picker", None) }
        else if let Some(rest) = mode.strip_prefix("start:") { (rest, "start", None) }
        else if let Some(rest) = mode.strip_prefix("picker:") { (rest, "picker", None) }
        else if let Some(rest) = mode.strip_prefix("resume:") {
            match rest.split_once(':') { Some((a, id)) => (a, "resume", Some(id)), None => ("claude", "resume", Some(rest)) }
        } else { return Ok(None) };
    let d = driver_for(agent)?;
    let tpl = d[kind].as_str().ok_or(format!("driver {agent} has no '{kind}' command"))?;
    let command = if let Some(id) = sid {
        // Session ids are interpolated into a shell command: allow only id-shaped strings.
        if id.is_empty() || id.len() > 80 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err("bad session id".into());
        }
        tpl.replace("{session_id}", id)
    } else { tpl.to_string() };
    let hosted = d["capabilities"].as_array().is_some_and(|a| !a.is_empty());
    Ok(Some(Launch { command, hosted }))
}

/// Installed drivers, for the UI: name, family, capabilities, and whether the agent has its own session picker.
#[tauri::command(async)]
fn drivers() -> Vec<serde_json::Value> {
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(drivers_dir()) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().to_string();
        let Some(name) = n.strip_suffix(".json") else { continue };
        if let Ok(d) = load_driver(name) {
            let icon = d["icon"].as_str().and_then(|rel| driver_icon(&drivers_dir(), rel));
            out.push(serde_json::json!({ "name": d["name"], "family": d["family"], "capabilities": d["capabilities"], "picker": d["picker"].is_string(), "icon": icon }));
        }
    }
    out.sort_by(|a, b| (a["name"] != "claude").cmp(&(b["name"] != "claude")).then(a["name"].as_str().cmp(&b["name"].as_str())));
    out
}

/// A driver's icon: an SVG file under `<drivers>/icons/`, returned as markup for the UI to inline.
/// Only plain drawings pass: svg, g, path, circle, rect, title, nothing that runs or links. Anything else is
/// None, and the UI falls back to the agent's name as a text tag.
fn driver_icon(dir: &std::path::Path, rel: &str) -> Option<String> {
    let name = rel.strip_prefix("icons/")?;
    if name.is_empty() || !name.ends_with(".svg") || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') || name.contains("..") { return None }
    let svg = std::fs::read_to_string(dir.join("icons").join(name)).ok()?;
    if svg.len() > 16_000 { return None }
    let lower = svg.to_ascii_lowercase();
    if ["script", "href", "javascript:", "foreignobject", "<style", "<!"].iter().any(|b| lower.contains(b)) { return None }
    // Coloured logos reference their own gradients, masks and filters; any other url() could load something.
    if lower.split("url(").skip(1).any(|rest| !rest.trim_start_matches(['"', '\'']).starts_with('#')) { return None }
    let tags_ok = lower.split('<').skip(1).all(|t| {
        let tag: String = t.trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        ["svg", "g", "path", "circle", "rect", "title", "defs", "lineargradient", "radialgradient", "stop", "mask",
         "filter", "feblend", "feflood", "fegaussianblur"].contains(&tag.as_str())
    });
    let attrs_ok = !lower.split(|c: char| c.is_whitespace()).any(|w| w.starts_with("on"));
    (tags_ok && attrs_ok && lower.trim_start().starts_with("<svg")).then_some(svg)
}

fn wb_home() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    std::env::var("CHIROGRAPH_HOME").map(Into::into).unwrap_or_else(|_| std::path::Path::new(&home).join(".chirograph"))
}

/// Projects from ~/.chirograph/projects.json, the user's own list (D-041: user data never ships in the repo).
/// First run starts empty; folders are added from the Chirograph menu or "+".
#[tauri::command(async)]
fn projects() -> Result<serde_json::Value, String> {
    let f = wb_home().join("projects.json");
    if !f.exists() {
        let seed = serde_json::json!([]);
        std::fs::create_dir_all(wb_home()).map_err(|e| e.to_string())?;
        std::fs::write(&f, serde_json::to_string_pretty(&seed).unwrap()).map_err(|e| e.to_string())?;
    }
    read_cached(&f)
}

/// projects.json is read on every poll and every file request (resolve_in_project), so it's parsed once and kept
/// until the file's modification time or size changes. Any writer, the app's or a hand edit, invalidates it.
fn read_cached(f: &std::path::Path) -> Result<serde_json::Value, String> {
    static CACHE: Mutex<Option<(std::path::PathBuf, std::time::SystemTime, u64, serde_json::Value)>> = Mutex::new(None);
    let md = std::fs::metadata(f).map_err(|e| e.to_string())?;
    let (mtime, len) = (md.modified().map_err(|e| e.to_string())?, md.len());
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((p, m, l, v)) = cache.as_ref() {
        if p == f && *m == mtime && *l == len { return Ok(v.clone()) }
    }
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(f).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    *cache = Some((f.to_path_buf(), mtime, len, v.clone()));
    Ok(v)
}

/// Read a JSON file under ~/.chirograph so new data features need only a frontend change (hot reload),
/// not a Rust restart. Only `.json`, only inside that folder: no absolute paths, no `..`.
#[tauri::command(async)]
fn read_json(rel: String) -> Result<serde_json::Value, String> {
    let ok = !rel.is_empty() && rel.ends_with(".json") && !rel.starts_with('/')
        && rel.split('/').all(|seg| !seg.is_empty() && seg != ".." && seg != ".")
        && rel.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c));
    if !ok { return Err(format!("refused path: {rel}")) }
    let t = std::fs::read_to_string(wb_home().join(&rel)).map_err(|e| e.to_string())?;
    serde_json::from_str(&t).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn take_requests(since: u64) -> Result<Vec<serde_json::Value>, String> {
    requests::pending(since)
}

#[tauri::command(async)]
fn answer_request(token: String, answer: serde_json::Value) -> Result<(), String> {
    requests::answer(&token, &answer)
}

/// List file names (not contents) in a folder under ~/.chirograph, same path rules.
#[tauri::command(async)]
fn list_dir(rel: String) -> Result<Vec<String>, String> {
    let ok = !rel.starts_with('/') && rel.split('/').all(|seg| !seg.is_empty() && seg != ".." && seg != ".")
        && rel.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c));
    if !ok { return Err(format!("refused path: {rel}")) }
    let rd = std::fs::read_dir(wb_home().join(&rel)).map_err(|e| e.to_string())?;
    let mut v: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    v.sort();
    Ok(v)
}

// ---------- files: read-only, confined to a configured project folder ----------

fn roots(project: &serde_json::Value) -> impl Iterator<Item = &str> {
    project["path"].as_str().into_iter().chain(project["also"].as_array().into_iter().flatten().filter_map(|r| r.as_str()))
        .filter(|r| std::path::Path::new(r).is_absolute())
}

/// Resolve `rel` inside the project folder `root`. `root` must be a path from projects.json, and the
/// canonical result must stay inside it (so `..` and symlinks pointing outside are refused).
fn resolve_in_project(root: &str, rel: &str) -> Result<std::path::PathBuf, String> {
    let projects = projects()?;
    let known = projects.as_array().map(|a| a.iter().any(|p| roots(p).any(|r| r == root))).unwrap_or(false);
    if !known { return Err("not a configured project".into()) }
    let base = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let rel = rel.trim_start_matches('/');
    let full = std::fs::canonicalize(base.join(rel)).map_err(|e| e.to_string())?;
    if !full.starts_with(&base) { return Err("path is outside the project".into()) }
    Ok(full)
}

const SKIP_DIRS: &[&str] = &[".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target", "dist", ".next", ".DS_Store", ".idea",
    ".cache", ".tox", ".turbo", ".parcel-cache", ".svelte-kit", ".yarn", ".pnpm-store", ".npm", ".gradle", ".terraform", ".godot", ".Trash"];

#[derive(Serialize)]
struct Entry { name: String, dir: bool, size: u64 }

#[tauri::command(async)]
fn fs_list(root: String, rel: String) -> Result<Vec<Entry>, String> {
    let dir = resolve_in_project(&root, &rel)?;
    let mut out: Vec<Entry> = std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().to_string();
        if SKIP_DIRS.contains(&name.as_str()) { return None }
        let md = e.metadata().ok()?;
        Some(Entry { name, dir: md.is_dir(), size: md.len() })
    }).collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
struct FileView { text: String, size: u64, mtime: u64, truncated: bool, binary: bool }

const MAX_VIEW: u64 = 2 << 20;

fn mtime_ms(md: &std::fs::Metadata) -> u64 {
    md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[tauri::command(async)]
fn fs_read(root: String, rel: String) -> Result<FileView, String> {
    let f = resolve_in_project(&root, &rel)?;
    let md = std::fs::metadata(&f).map_err(|e| e.to_string())?;
    if md.is_dir() { return Err("is a directory".into()) }
    let mut buf = Vec::new();
    std::fs::File::open(&f).map_err(|e| e.to_string())?.take(MAX_VIEW).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let binary = buf.iter().take(8192).any(|b| *b == 0);
    let text = if binary { String::new() } else { String::from_utf8_lossy(&buf).to_string() };
    Ok(FileView { text, size: md.len(), mtime: mtime_ms(&md), truncated: md.len() > MAX_VIEW, binary })
}

// ---------- chirofile:// — file bytes for the viewer's WebKit renderers (PDF, images, media, CSV, HTML) ----------
// URL: chirofile://localhost/<base64url(project root)>/<path inside it, percent-encoded>. Relative links in an
// HTML file therefore stay inside the same project. Every request goes through resolve_in_project, the same
// tested confinement as fs_read: read-only, configured roots only, no .. or symlink escapes.
const FILE_SCHEME: &str = "chirofile";
const MAX_SERVE: u64 = 512 << 20;

/// Content type for the formats the viewer renders. Anything else isn't served.
fn served_type(rel: &str) -> Option<&'static str> {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    Some(match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
        "heic" => "image/heic", "heif" => "image/heif", "avif" => "image/avif", "bmp" => "image/bmp",
        "ico" => "image/x-icon", "svg" => "image/svg+xml", "tif" | "tiff" => "image/tiff",
        "mp4" => "video/mp4", "m4v" => "video/x-m4v", "mov" => "video/quicktime", "webm" => "video/webm",
        "mp3" => "audio/mpeg", "m4a" => "audio/mp4", "aac" => "audio/aac", "wav" => "audio/wav", "ogg" => "audio/ogg", "flac" => "audio/flac",
        "html" | "htm" => "text/html; charset=utf-8", "css" => "text/css; charset=utf-8",
        "csv" => "text/csv; charset=utf-8", "tsv" => "text/tab-separated-values; charset=utf-8",
        "txt" => "text/plain; charset=utf-8", "json" => "application/json",
        "woff" => "font/woff", "woff2" => "font/woff2",
        _ => return None,
    })
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes(); let mut out = Vec::with_capacity(b.len()); let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(v); i += 3; continue; }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Pure: (status, headers, body) for a chirofile:// path and an optional Range header.
fn serve_file(path: &str, range: Option<&str>) -> (u16, Vec<(&'static str, String)>, Vec<u8>) {
    use std::io::{Seek, SeekFrom};
    let fail = |code: u16, msg: &str| (code, vec![("Content-Type", "text/plain; charset=utf-8".to_string()), ("Cache-Control", "no-store".to_string())], msg.as_bytes().to_vec());
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let (Some(b64root), Some(relenc)) = (parts.next(), parts.next()) else { return fail(400, "bad path") };
    let Ok(rootb) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(b64root) else { return fail(400, "bad root") };
    let root = String::from_utf8_lossy(&rootb).into_owned();
    let rel: String = relenc.split('/').map(pct_decode).collect::<Vec<_>>().join("/");
    let Some(ctype) = served_type(&rel) else { return fail(415, "not a format the viewer renders") };
    let file = match resolve_in_project(&root, &rel) { Ok(f) => f, Err(e) => return fail(403, &e) };
    let Ok(md) = std::fs::metadata(&file) else { return fail(404, "not found") };
    if md.is_dir() { return fail(404, "is a directory") }
    let size = md.len();
    let mut headers = vec![("Content-Type", ctype.to_string()), ("Accept-Ranges", "bytes".to_string()),
        ("Cache-Control", "no-store".to_string()), ("X-Content-Type-Options", "nosniff".to_string())];
    // An HTML file runs sandboxed: never same-origin with Chirograph, so it can't reach the app. Scripts are
    // further switched off by the viewer's iframe unless the user allows them for that file.
    if ctype.starts_with("text/html") { headers.push(("Content-Security-Policy", "sandbox allow-scripts".to_string())); }
    let (start, end) = match range.and_then(|r| r.strip_prefix("bytes=")) {
        None => (0, size.saturating_sub(1)),
        Some(r) => {
            let (a, b) = r.split_once('-').unwrap_or((r, ""));
            let (s0, e0) = match (a.trim().parse::<u64>().ok(), b.trim().parse::<u64>().ok()) {
                (Some(s), Some(e)) => (s, e.min(size.saturating_sub(1))),
                (Some(s), None) => (s, size.saturating_sub(1)),
                (None, Some(n)) => (size.saturating_sub(n), size.saturating_sub(1)),
                _ => return fail(416, "bad range"),
            };
            if size == 0 || s0 > e0 || s0 >= size { return (416, vec![("Content-Range", format!("bytes */{size}"))], vec![]) }
            (s0, e0)
        }
    };
    let len = if size == 0 { 0 } else { end - start + 1 };
    if len > MAX_SERVE { return fail(413, "too large to show") }
    let mut body = vec![0u8; len as usize];
    if len > 0 {
        let Ok(mut fh) = std::fs::File::open(&file) else { return fail(404, "can't open") };
        if fh.seek(SeekFrom::Start(start)).is_err() || fh.read_exact(&mut body).is_err() { return fail(500, "read failed") }
    }
    headers.push(("Content-Length", len.to_string()));
    if range.is_some() {
        headers.push(("Content-Range", format!("bytes {start}-{end}/{size}")));
        return (206, headers, body);
    }
    (200, headers, body)
}

#[tauri::command(async)]
fn fs_stat(root: String, rel: String) -> Result<serde_json::Value, String> {
    let f = resolve_in_project(&root, &rel)?;
    let md = std::fs::metadata(&f).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "size": md.len(), "mtime": mtime_ms(&md), "dir": md.is_dir() }))
}

#[tauri::command(async)]
fn fs_mtime(root: String, rel: String) -> Result<u64, String> {
    let f = resolve_in_project(&root, &rel)?;
    Ok(mtime_ms(&std::fs::metadata(&f).map_err(|e| e.to_string())?))
}

/// Every file under a project folder, as paths relative to it, for ⌘P. Same confinement as fs_list; skips
/// SKIP_DIRS (VCS, dependency and cache folders) but not other hidden folders such as .chirograph or .claude,
/// never follows a symlink, stops at 20,000 files and 16 levels.
#[tauri::command]
async fn fs_walk(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || walk_project(&root)).await.map_err(|e| e.to_string())?
}
fn walk_project(root: &str) -> Result<Vec<String>, String> {
    let base = resolve_in_project(root, "")?;
    let mut out = Vec::new(); let mut stack = vec![(base.clone(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() { continue }
            if ft.is_dir() {
                if depth < 16 && !SKIP_DIRS.contains(&name.as_str()) { stack.push((e.path(), depth + 1)); }
            } else if ft.is_file() && name != ".DS_Store" {
                if let Ok(rel) = e.path().strip_prefix(&base) { out.push(rel.to_string_lossy().to_string()); }
                if out.len() >= 20_000 { out.sort(); return Ok(out) }
            }
        }
    }
    out.sort();
    Ok(out)
}

#[tauri::command]
async fn touched_files(root: String) -> Result<Vec<events::Touched>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = resolve_in_project(&root, "")?;
        events::touched(std::path::Path::new(&root), &base)
    }).await.map_err(|e| e.to_string())?
}

// ---------- overview (D-030..D-033): facts per project for the slow clocks ----------

#[derive(Serialize)]
struct ProjFacts {
    name: String,
    git: bool,
    last_commit_ms: u64,        // 0 = no commits / not a repo
    commits_30d: u32,
    changed: u32,               // tracked files with uncommitted changes
    untracked: u32,             // untracked entries, as `git status` lists them (a new folder counts once)
    newest_change_ms: u64,      // newest mtime among uncommitted paths
    state_file: Option<String>, // STATE.md, else HANDOFF.md, at the project root
    state_mtime_ms: u64,
    state_stale: bool,
    sessions_30d: u32,          // distinct agent sessions in the event log, last 30 days
}

const DAY_MS: u64 = 86_400_000;

/// A state file is stale when the work moved on more than a day after it was last written:
/// a later commit, or uncommitted changes newer than it.
fn state_stale(state_ms: u64, last_commit_ms: u64, newest_change_ms: u64) -> bool {
    state_ms > 0 && state_ms + DAY_MS < last_commit_ms.max(newest_change_ms)
}

/// Read-only git: `--no-optional-locks` keeps `git status` from refreshing the index.
fn git_out(dir: &std::path::Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git").arg("-C").arg(dir).arg("--no-optional-locks").args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).to_string())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn project_facts(name: &str, root: &std::path::Path, sessions_30d: u32) -> ProjFacts {
    let mut f = ProjFacts { name: name.into(), git: root.join(".git").exists(), last_commit_ms: 0, commits_30d: 0, changed: 0, untracked: 0,
        newest_change_ms: 0, state_file: None, state_mtime_ms: 0, state_stale: false, sessions_30d };
    if f.git {
        f.last_commit_ms = git_out(root, &["log", "-1", "--format=%ct"]).and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(0) * 1000;
        f.commits_30d = git_out(root, &["rev-list", "--count", "--since=30.days", "HEAD"]).and_then(|s| s.trim().parse().ok()).unwrap_or(0);
        for line in git_out(root, &["status", "--porcelain"]).unwrap_or_default().lines().take(5000) {
            if line.len() < 4 { continue }
            if line.starts_with("??") { f.untracked += 1 } else { f.changed += 1 }
            let path = line[3..].rsplit(" -> ").next().unwrap_or("").trim_matches('"');
            if let Ok(md) = std::fs::metadata(root.join(path)) { f.newest_change_ms = f.newest_change_ms.max(mtime_ms(&md)) }
        }
    }
    for cand in ["STATE.md", "HANDOFF.md"] {
        if let Ok(md) = std::fs::metadata(root.join(cand)) { f.state_file = Some(cand.into()); f.state_mtime_ms = mtime_ms(&md); break }
    }
    f.state_stale = state_stale(f.state_mtime_ms, f.last_commit_ms, f.newest_change_ms);
    f
}

/// Facts for every configured project. Reads git and the event log; writes nothing.
#[tauri::command]
async fn overview() -> Result<Vec<ProjFacts>, String> { tauri::async_runtime::spawn_blocking(overview_facts).await.map_err(|e| e.to_string())? }

fn overview_facts() -> Result<Vec<ProjFacts>, String> {
    let projects = projects()?;
    let list = projects.as_array().ok_or("projects.json is not a list")?;
    let mut folders = Vec::new();
    for project in list {
        if let Some(name) = project["name"].as_str() {
            folders.extend(roots(project).map(|root| (name,root)));
        }
    }
    let since = chrono_like(now_ms().saturating_sub(30 * DAY_MS) as i64);
    let counts = events::counts(&folders, &since)?;
    Ok(list.iter().filter_map(|p| {
        let name = p["name"].as_str()?;
        Some(project_facts(name, std::path::Path::new(p["path"].as_str()?), counts.get(name).copied().unwrap_or(0)))
    }).collect())
}

/// Hand a file to VS Code for real editing.
#[tauri::command]
fn open_in_editor(root: String, rel: String) -> Result<(), String> {
    let f = resolve_in_project(&root, &rel)?;
    let code = ["/usr/local/bin/code", "/opt/homebrew/bin/code"].into_iter().find(|c| std::path::Path::new(c).exists());
    let mut cmd = match code {
        Some(c) => { let mut c = std::process::Command::new(c); c.arg("--goto").arg(&f); c }
        None => { let mut c = std::process::Command::new("/usr/bin/open"); c.args(["-a", "Visual Studio Code"]).arg(&f); c }
    };
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Pure: may `picked` (a folder the user chose) become a project? Returns (name, canonical path).
/// Inside the home folder but not the home folder itself, no hidden folder on the way (~/.ssh, ~/.aws),
/// a real directory, and not a folder that is already a project. File access follows projects.json,
/// so this is the gate that widens it.
fn check_new_project(picked: &std::path::Path, home: &std::path::Path, existing: &[serde_json::Value]) -> Result<(String, String), String> {
    let path = std::fs::canonicalize(picked).map_err(|e| format!("can't open that folder: {e}"))?;
    let home = std::fs::canonicalize(home).map_err(|e| e.to_string())?;
    if !path.is_dir() { return Err("not a folder".into()) }
    let rel = path.strip_prefix(&home).map_err(|_| "pick a folder inside your home folder".to_string())?;
    if rel.as_os_str().is_empty() { return Err("pick a folder inside your home folder, not the home folder itself".into()) }
    if rel.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')) { return Err("hidden folders can't be projects".into()) }
    let ps = path.to_string_lossy().to_string();
    if let Some(p) = existing.iter().find(|p| roots(p).any(|r| r == ps)) {
        return Err(format!("already a project: {}", p["name"].as_str().unwrap_or("?")));
    }
    let base = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "project".into());
    let taken = |n: &str| existing.iter().any(|p| p["name"].as_str() == Some(n));
    let mut name = base.clone(); let mut i = 2;
    while taken(&name) { name = format!("{base} {i}"); i += 1; }
    Ok((name, ps))
}

/// Add a project from a folder the user picks in macOS's own folder dialog. The path never comes from the
/// page, so the page can't widen file access by itself. Ok(None) when the dialog is cancelled.
#[tauri::command]
async fn add_project() -> Result<Option<serde_json::Value>, String> {
    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let start = std::path::Path::new(&home).join("Code");
    let start = if start.is_dir() { start } else { std::path::PathBuf::from(&home) };
    let script = format!(r#"POSIX path of (choose folder with prompt "Add a folder to Chirograph as a project" default location (POSIX file "{}"))"#,
        start.to_string_lossy().replace('\\', "").replace('"', ""));
    let out = std::process::Command::new("/usr/bin/osascript").args(["-e", &script]).output().map_err(|e| e.to_string())?;
    if !out.status.success() { return Ok(None) }   // cancelled (error -128) or no dialog
    let picked = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
    if picked.is_empty() { return Ok(None) }
    update_projects(|arr| {
        let (name, path) = check_new_project(std::path::Path::new(&picked), std::path::Path::new(&home), arr)?;
        let entry = serde_json::json!({ "name": name, "path": path, "onboard": true });
        arr.push(entry.clone());
        Ok(Some(entry))
    })
}

fn update_projects<T>(edit: impl FnOnce(&mut Vec<serde_json::Value>) -> Result<T, String>) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap();
    let mut list = projects()?;
    let result = edit(list.as_array_mut().ok_or("projects.json is not a list")?)?;
    let tmp = wb_home().join("projects.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&list).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, wb_home().join("projects.json")).map_err(|e| e.to_string())?;
    Ok(result)
}

fn update_project(name: &str, edit: impl FnOnce(&mut serde_json::Value) -> Result<(), String>) -> Result<serde_json::Value, String> {
    update_projects(|arr| {
        let p = arr.iter_mut().find(|p| p["name"] == name).ok_or("no such project")?;
        edit(p)?;
        Ok(p.clone())
    })
}

/// Pure: set a project's area, mode and goal from the onboarding card; an empty value removes the field.
/// Area must be one of areas.json's names, mode compound or maintain, goal one line of at most 200 characters.
/// Always clears `onboard`, so Skip is this with nothing set.
fn apply_meta(p: &mut serde_json::Value, area: &str, mode: &str, goal: &str, area_names: &[String]) -> Result<(), String> {
    let (area, mode, goal) = (area.trim(), mode.trim(), goal.trim());
    if !area.is_empty() && !area_names.iter().any(|a| a == area) { return Err(format!("unknown area: {area}")) }
    if !mode.is_empty() && mode != "compound" && mode != "maintain" { return Err("mode is compound or maintain".into()) }
    if goal.contains('\n') || goal.chars().count() > 200 { return Err("goal is one line, at most 200 characters".into()) }
    let o = p.as_object_mut().ok_or("bad project entry")?;
    for (k, v) in [("area", area), ("mode", mode), ("goal", goal)] {
        if v.is_empty() { o.remove(k); } else { o.insert(k.into(), serde_json::json!(v)); }
    }
    o.remove("onboard");
    Ok(())
}

/// Save (or skip) the onboarding card for one project.
#[tauri::command]
fn set_project_meta(name: String, area: String, mode: String, goal: String) -> Result<serde_json::Value, String> {
    let areas: serde_json::Value = std::fs::read_to_string(wb_home().join("areas.json")).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(serde_json::json!({}));
    let names: Vec<String> = areas["areas"].as_array().map(|a| a.iter().filter_map(|x| x["name"].as_str().map(String::from)).collect()).unwrap_or_default();
    update_project(&name, |p| apply_meta(p, &area, &mode, &goal, &names))
}

#[tauri::command]
fn set_archived(name: String, archived: bool) -> Result<(), String> {
    update_project(&name, |p| {
        p["archived"] = serde_json::json!(archived);
        Ok(())
    }).map(|_| ())
}

/// Search only recorded prompt excerpts from configured roots.
#[tauri::command]
async fn search_prompts(words: Vec<String>) -> Result<std::collections::HashMap<String, Vec<events::Prompt>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let config = projects()?;
        let list = config.as_array().ok_or("projects.json is not a list")?;
        events::prompts(&list.iter().flat_map(roots).collect::<Vec<_>>(), words)
    }).await.map_err(|e| e.to_string())?
}

/// All hook status files, each annotated with `alive` (pid liveness; null if no pid recorded).
#[tauri::command(async)]
fn sessions() -> Vec<serde_json::Value> {
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(wb_home().join("status")) else { return out };
    for e in rd.flatten() {
        if e.path().extension().and_then(|x| x.to_str()) != Some("json") { continue }
        let Ok(txt) = std::fs::read_to_string(e.path()) else { continue };
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        let alive = v["pid"].as_i64().map(pid_alive);
        v["alive"] = serde_json::json!(alive);
        v["source"] = serde_json::json!("hooks");
        add_real_cwd(&mut v);
        out.push(v);
    }
    merge_claude_session_files(&mut out);
    attach_context(&mut out);
    out
}

/// Context-window usage recorded by the status line wrapper (spikes/hooks/statusline.sh) from
/// Claude Code's documented statusLine payload. Absent until the session's status line has rendered.
fn attach_context(out: &mut Vec<serde_json::Value>) {
    let dir = wb_home().join("ctx");
    for v in out.iter_mut() {
        let Some(sid) = v["session_id"].as_str() else { continue };
        if sid.len() != 36 || !sid.chars().all(|c| c.is_ascii_hexdigit() || c == '-') { continue }
        if let Ok(t) = std::fs::read_to_string(dir.join(format!("{sid}.json"))) {
            if let Ok(c) = serde_json::from_str::<serde_json::Value>(&t) { v["ctx"] = c; }
        }
    }
}

/// cwd with symlinks resolved (e.g. ~/Code/workbench -> ~/Code/chirograph), so project matching sees the real folder.
fn add_real_cwd(v: &mut serde_json::Value) {
    if let Some(c) = v["cwd"].as_str() {
        if let Ok(r) = std::fs::canonicalize(c) { v["cwd"] = serde_json::json!(r.to_string_lossy()); }
    }
}

fn pid_alive(pid: i64) -> bool {
    if !(2..=i32::MAX as i64).contains(&pid) { return false }
    let r = unsafe { libc::kill(pid as i32, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// ~/.claude/sessions/<pid>.json is Claude Code's own (undocumented) per-process file.
/// Used for discovery of sessions the hooks haven't seen yet (started before hooks were
/// installed), and as a cross-check of the hook-derived state. Hooks stay authoritative.
/// Only <digits>.json files are read; the .key files next to them are never touched.
fn merge_claude_session_files(out: &mut Vec<serde_json::Value>) {
    let home = std::env::var("HOME").unwrap_or_default();
    let Ok(rd) = std::fs::read_dir(std::path::Path::new(&home).join(".claude/sessions")) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(stem) = name.strip_suffix(".json") else { continue };
        if stem.is_empty() || !stem.chars().all(|c| c.is_ascii_digit()) { continue }
        let Ok(txt) = std::fs::read_to_string(e.path()) else { continue };
        let Ok(c) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        let (Some(pid), Some(sid)) = (c["pid"].as_i64(), c["sessionId"].as_str()) else { continue };
        if c["kind"].as_str().is_some_and(|k| k != "interactive") || !pid_alive(pid) { continue }
        let cc_status = c["status"].as_str().unwrap_or("unknown").to_string();
        let cc_name = c["name"].clone();
        let since_ms = c["statusUpdatedAt"].as_i64().or(c["startedAt"].as_i64()).unwrap_or(0);
        if let Some(h) = out.iter_mut().find(|h| h["session_id"].as_str() == Some(sid)) {
            h["cc_status"] = serde_json::json!(cc_status);
            h["cc_name"] = cc_name;
            if h["pid"].is_null() { h["pid"] = serde_json::json!(pid); h["alive"] = serde_json::json!(true); }
            continue;
        }
        let who = match cc_status.as_str() { "busy" | "shell" => "agent", "idle" | "waiting" => "me", _ => "unknown" };
        let since = chrono_like(since_ms);
        out.push(serde_json::json!({
            "session_id": sid, "cwd": c["cwd"], "pid": pid, "alive": true,
            "who": who, "reason": format!("{cc_status} (claude file)"), "since": since,
            "last_event": null, "last_event_at": since, "cc_status": cc_status, "cc_name": cc_name,
            "source": "claude-file"
        }));
        if let Some(last) = out.last_mut() { add_real_cwd(last); }
    }
}

/// epoch ms -> "YYYY-MM-DDTHH:MM:SSZ" without pulling in chrono.
fn chrono_like(ms: i64) -> String {
    let secs = ms / 1000;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // civil-from-days (Howard Hinnant)
    let z = days + 719468; let era = z.div_euclid(146097); let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400; let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153; let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 }; let y = if mo <= 2 { y + 1 } else { y };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

/// Open a link from terminal output in the default app (browser for http/https).
/// Only these schemes; spawned directly (no shell), so the URL can't inject a command.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !["http://", "https://", "mailto:", "file://"].iter().any(|p| lower.starts_with(p)) {
        return Err(format!("refusing to open non-web link: {url}"));
    }
    if url.chars().any(|c| c.is_control()) { return Err("bad url".into()) }
    std::process::Command::new("/usr/bin/open").arg(&url).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Sessions open in the app, so a relaunch (e.g. after a rebuild) can resume them.
#[tauri::command(async)]
fn load_open() -> serde_json::Value {
    std::fs::read_to_string(wb_home().join("open.json")).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(serde_json::json!([]))
}

#[tauri::command]
fn save_open(list: serde_json::Value) -> Result<(), String> {
    let f = wb_home().join("open.json");
    let tmp = wb_home().join("open.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&list).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}

/// Workstreams (Phase 1): which sessions belong together, kept in the home so its git history covers them.
#[tauri::command(async)]
fn load_workstreams() -> Result<serde_json::Value, String> {
    let f = wb_home().join("workstreams.json");
    if !f.exists() { return Ok(serde_json::json!({ "workstreams": [] })) }
    serde_json::from_str(&std::fs::read_to_string(&f).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
#[tauri::command]
fn save_workstreams(data: serde_json::Value) -> Result<(), String> {
    if !data["workstreams"].is_array() { return Err("expected {workstreams: [...]}".into()) }
    let f = wb_home().join("workstreams.json");
    let tmp = wb_home().join("workstreams.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&data).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}

/// End a Claude session running elsewhere so it can be resumed here.
/// Only signals a PID whose Claude session file names exactly this session id.
#[tauri::command]
fn end_external(pid: i64, session_id: String) -> Result<(), String> {
    let home = std::env::var("HOME").unwrap_or_default();
    if !pid_alive(pid) { return Err("no live session".into()) }
    let f = std::path::Path::new(&home).join(format!(".claude/sessions/{pid}.json"));
    let c: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&f).map_err(|_| "no claude session file for that pid")?)
        .map_err(|e| e.to_string())?;
    if c["sessionId"].as_str() != Some(session_id.as_str()) { return Err("pid does not own that session".into()) }
    if unsafe { libc::kill(pid as i32, libc::SIGTERM) } != 0 { return Err("kill failed".into()) }
    for _ in 0..50 {
        if !pid_alive(pid) { return Ok(()) }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Err("session did not exit within 5s".into())
}

#[tauri::command]
async fn pty_write(state: State<'_, Ptys>, id: u32, data: String) -> Result<(), String> {
    let writer = state.map.lock().unwrap().get(&id).ok_or("no such pty")?.writer.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = writer.lock().unwrap();
        writer.write_all(data.as_bytes()).and_then(|_| writer.flush()).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn pty_resize(state: State<Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.map.lock().unwrap();
    let p = map.get(&id).ok_or("no such pty")?;
    p.shared.lock().unwrap().vt.set_size(rows, cols);
    p.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pty_kill(state: State<'_, Ptys>, id: u32) -> Result<(), String> {
    let handles = state.map.lock().unwrap().get(&id).map(|p| (p.tmux.clone(), p.child.clone()));
    let Some((name, child)) = handles else { return Ok(()) };
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(n) = name { let _ = tmux(&["kill-session", "-t", &n]); }
        let mut child = child.lock().unwrap();
        if child.try_wait().map_err(|e| e.to_string())?.is_none() {
            child.kill().map_err(|e| e.to_string())?;
        }
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

/// Send an NSTextFinder action (1 show the find bar, 2 next match, 3 previous) to the window's WKWebView, which
/// implements macOS's text finder. Checked with respondsToSelector first, so a WebKit without it ignores ⌘F
/// instead of raising an Objective-C exception.
#[cfg(target_os = "macos")]
fn text_finder(app: &tauri::AppHandle, action: isize) {
    use tauri::Manager;
    let Some(w) = app.webview_windows().into_values().next() else { return };
    let _ = w.with_webview(move |pv| unsafe {
        use objc2::{msg_send, runtime::AnyObject, sel};
        let wk = pv.inner() as *mut AnyObject;
        if wk.is_null() { return }
        let ok: bool = msg_send![wk, respondsToSelector: sel!(performTextFinderAction:)];
        let Some(mtm) = objc2::MainThreadMarker::new() else { return };
        if !ok { return }
        let item = objc2_app_kit::NSMenuItem::new(mtm);
        item.setTag(action);
        let _: () = msg_send![wk, performTextFinderAction: &*item];
    });
}
#[cfg(not(target_os = "macos"))]
fn text_finder(_app: &tauri::AppHandle, _action: isize) {}

struct AppearanceMenu { system: tauri::menu::CheckMenuItem<tauri::Wry>, light: tauri::menu::CheckMenuItem<tauri::Wry>, dark: tauri::menu::CheckMenuItem<tauri::Wry> }

/// Apply the page's appearance choice natively: the window's own look (title bar, menus, the page's
/// prefers-color-scheme) and the View › Appearance checkmarks. "system" follows macOS.
#[tauri::command]
fn set_appearance(app: tauri::AppHandle, menu: State<AppearanceMenu>, pref: String) -> Result<(), String> {
    let theme = match pref.as_str() { "light" => Some(tauri::Theme::Light), "dark" => Some(tauri::Theme::Dark), "system" => None, _ => return Err("pref is system, light or dark".into()) };
    app.set_theme(theme);
    for (item, on) in [(&menu.system, pref == "system"), (&menu.light, pref == "light"), (&menu.dark, pref == "dark")] {
        item.set_checked(on).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Ptys::default())
        .setup(|app| {
            // Standard macOS menu => Cmd+C / Cmd+V / Cmd+Q work in the webview.
            let menu = tauri::menu::Menu::default(app.handle())?;
            // View › Appearance: System (follow macOS) / Light / Dark, the Mac convention. The page owns the
            // choice (localStorage) and calls set_appearance, which keeps these checkmarks and the window in step.
            use tauri::menu::{CheckMenuItem, MenuItem, PredefinedMenuItem, Submenu};
            use tauri::Manager;
            let h = app.handle();
            let system = CheckMenuItem::with_id(h, "appearance:system", "System", true, true, None::<&str>)?;
            let light = CheckMenuItem::with_id(h, "appearance:light", "Light", true, false, None::<&str>)?;
            let dark = CheckMenuItem::with_id(h, "appearance:dark", "Dark", true, false, None::<&str>)?;
            let toggle = MenuItem::with_id(h, "appearance:toggle", "Switch Light/Dark", true, Some("CmdOrCtrl+Shift+L"))?;
            let sep = PredefinedMenuItem::separator(h)?;
            let sub = Submenu::with_items(h, "Appearance", true, &[&system, &light, &dark, &sep, &toggle])?;
            let view = menu.items()?.iter().find_map(|k| k.as_submenu().filter(|s| s.text().map(|t| t == "View").unwrap_or(false)).cloned());
            match view { Some(v) => v.append(&sub)?, None => menu.append(&sub)? }
            // Edit › Find: macOS's own find bar for the page (NSTextFinder via the web view), as in Safari.
            let find = MenuItem::with_id(h, "find:1", "Find…", true, Some("CmdOrCtrl+F"))?;
            let next = MenuItem::with_id(h, "find:2", "Find Next", true, Some("CmdOrCtrl+G"))?;
            let prev = MenuItem::with_id(h, "find:3", "Find Previous", true, Some("CmdOrCtrl+Shift+G"))?;
            let edit = menu.items()?.iter().find_map(|k| k.as_submenu().filter(|s| s.text().map(|t| t == "Edit").unwrap_or(false)).cloned());
            if let Some(e) = edit { e.append(&PredefinedMenuItem::separator(h)?)?; e.append_items(&[&find, &next, &prev])?; }
            app.manage(AppearanceMenu { system, light, dark });
            app.set_menu(menu)?;
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(FILE_SCHEME, |_ctx, request, responder| {
            let path = request.uri().path().to_string();
            let range = request.headers().get("range").and_then(|v| v.to_str().ok()).map(String::from);
            std::thread::spawn(move || {
                let (status, headers, body) = serve_file(&path, range.as_deref());
                let mut res = tauri::http::Response::builder().status(status);
                for (k, v) in headers { res = res.header(k, v); }
                responder.respond(res.body(body).unwrap_or_else(|_| tauri::http::Response::new(Vec::new())));
            });
        })
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            if let Some(choice) = event.id().as_ref().strip_prefix("appearance:") { let _ = app.emit("appearance", choice.to_string()); }
            if let Some(n) = event.id().as_ref().strip_prefix("find:").and_then(|n| n.parse::<isize>().ok()) { text_finder(app, n); }
        })
        .invoke_handler(tauri::generate_handler![default_cwd, projects, add_project, set_appearance, fs_stat, fs_walk, set_project_meta, tmux_titles, sessions, search_prompts, drivers, tmux_sessions, tmux_set_meta, fs_list, fs_read, fs_mtime, touched_files, overview, open_in_editor, read_json, take_requests, answer_request, list_dir, set_archived, end_external, open_external, load_open, save_open, load_workstreams, save_workstreams, pty_spawn, pty_list, pty_attach, pty_forget, pty_write, pty_resize, pty_kill])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    /// Prints the overview for the real ~/.chirograph config: `cargo test overview_real -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn overview_real() {
        for f in super::overview_facts().unwrap() { println!("{}", serde_json::to_string(&f).unwrap()); }
    }

    #[test]
    fn overview_staleness() {
        use super::{state_stale, DAY_MS};
        let t = 1_000 * DAY_MS;
        assert!(!state_stale(t, t, 0));                       // written with the last commit
        assert!(!state_stale(t, t + DAY_MS / 2, 0));          // within a day: not stale
        assert!(state_stale(t, t + 2 * DAY_MS, 0));           // a later commit
        assert!(state_stale(t, t, t + 9 * DAY_MS));           // uncommitted work since
        assert!(!state_stale(0, t, t));                       // no state file: "none", not "stale"
    }

    #[test]
    fn tmux_host_lifecycle() {
        if super::tmux_bin().is_none() { eprintln!("tmux not installed; skipping"); return; }
        let name = &format!("cg-test-{}", std::process::id())[..];
        super::tmux(&["new-session", "-d", "-s", name, "-x", "80", "-y", "24", "-c", "/tmp",
            "/usr/bin/env", "TERM_PROGRAM=Chirograph", "/bin/sh", "-c", "exec sleep 30"]).unwrap();
        super::tmux_set_meta(name.into(), serde_json::json!({"project": "p", "agent": "claude", "sid": "abc"})).unwrap();
        let s = super::tmux_sessions();
        let me = s.iter().find(|x| x["name"] == name).expect("session listed");
        assert_eq!(me["meta"]["agent"], "claude");
        let pid = me["pid"].as_u64().expect("pane pid") as u32;
        assert_eq!(super::tmux_pane_pid(name), Some(pid));
        assert!(super::pid_alive(pid as i64), "agent runs with no viewer attached");
        assert!(super::tmux_set_meta("evil; rm -rf ~".into(), serde_json::json!({})).is_err(), "names are validated");
        super::tmux(&["kill-session", "-t", name]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!super::pid_alive(pid as i64), "kill-session ends the agent");
        std::fs::remove_file(super::tmux_conf()).unwrap();
    }

    #[test]
    fn snapshot_recreates_the_screen() {
        // An inline-TUI-style stream: text, colours, a cursor-relative redraw over earlier lines.
        let mut a = vt100::Parser::new(10, 40, 0);
        a.process(b"line one\r\nline two\r\n\x1b[31mred\x1b[0m status\r\n");
        a.process(b"\x1b[2A\r\x1b[2Kline TWO redrawn\x1b[2B\r> prompt");
        a.process(b"\x1b[?2004h");   // bracketed paste on (an input mode the page would otherwise lose)
        let snap = super::screen_snapshot(&a);
        let mut b = vt100::Parser::new(10, 40, 0);
        b.process(&snap);
        assert_eq!(a.screen().contents(), b.screen().contents(), "visible text");
        assert_eq!(a.screen().cursor_position(), b.screen().cursor_position(), "cursor");
        assert!(b.screen().bracketed_paste(), "input mode restored");
        assert!(b.screen().contents().contains("line TWO redrawn") && !b.screen().contents().contains("line two"));

        // Full-screen app on the alternate screen: the snapshot puts the fresh terminal there too.
        let mut c = vt100::Parser::new(5, 20, 0);
        c.process(b"shell\x1b[?1049h\x1b[Hfullscreen app");
        let mut d = vt100::Parser::new(5, 20, 0);
        d.process(&super::screen_snapshot(&c));
        assert!(d.screen().alternate_screen());
        assert_eq!(c.screen().contents(), d.screen().contents());
    }

    #[test]
    fn claude_commands_unchanged_through_driver() {
        // Step 2a: the Claude driver must produce exactly the commands the app used before.
        let claude: serde_json::Value = serde_json::from_str(r#"{"start":"claude","resume":"claude --resume {session_id}","picker":"claude --resume"}"#).unwrap();
        let d = |n: &str| if n == "claude" { Ok(claude.clone()) } else { Err(format!("no driver {n}")) };
        let sid = "fba94756-71f6-40d7-8eaf-2585835be8db";
        let b = |m: &str| super::build_agent_command(m, &d).map(|spec| spec.map(|launch| launch.command));
        assert_eq!(b("claude").unwrap().unwrap(), "claude");
        assert_eq!(b("start:claude").unwrap().unwrap(), "claude");
        assert_eq!(b(&format!("resume:{sid}")).unwrap().unwrap(), format!("claude --resume {sid}"));
        assert_eq!(b(&format!("resume:claude:{sid}")).unwrap().unwrap(), format!("claude --resume {sid}"));
        assert_eq!(b("resume-picker").unwrap().unwrap(), "claude --resume");
        assert_eq!(b("picker:claude").unwrap().unwrap(), "claude --resume");
        assert!(b("shell").unwrap().is_none());
        assert!(b("resume:claude:abc;rm -rf ~").is_err(), "shell injection via session id");
        assert!(b("start:nope").is_err(), "unknown agent");
    }

    #[test]
    fn cached_json_follows_the_file() {
        let f = std::env::temp_dir().join(format!("cg-cache-{}.json", std::process::id()));
        std::fs::write(&f, r#"[{"name":"a"}]"#).unwrap();
        assert_eq!(super::read_cached(&f).unwrap()[0]["name"], "a");
        assert_eq!(super::read_cached(&f).unwrap()[0]["name"], "a");
        std::thread::sleep(std::time::Duration::from_millis(5));
        std::fs::write(&f, r#"[{"name":"bb"}]"#).unwrap();
        assert_eq!(super::read_cached(&f).unwrap()[0]["name"], "bb");
        std::fs::remove_file(f).unwrap();
    }

    #[test]
    fn host_name_is_not_a_title() {
        assert!(!super::is_title("Meheryars-MacBook-Pro.local", "Meheryars-MacBook-Pro.local", "Meheryars-MacBook-Pro"));
        assert!(!super::is_title("Meheryars-MacBook-Pro", "Meheryars-MacBook-Pro.local", "Meheryars-MacBook-Pro"));
        assert!(!super::is_title("  ", "h", "h"));
        assert!(super::is_title("Audit codebase", "Meheryars-MacBook-Pro.local", "Meheryars-MacBook-Pro"));
    }

    #[test]
    fn driver_icons_are_plain_drawings() {
        let dir = std::env::temp_dir().join(format!("cg-ic-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("icons")).unwrap();
        let w = |n: &str, s: &str| std::fs::write(dir.join("icons").join(n), s).unwrap();
        w("ok.svg", r#"<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>X</title><path d="M0 0h24v24z" fill="currentColor"/></svg>"#);
        w("script.svg", r#"<svg><script>alert(1)</script></svg>"#);
        w("onload.svg", r#"<svg onload="alert(1)"><path d="M0 0"/></svg>"#);
        w("link.svg", r#"<svg><a href="x"><path d="M0 0"/></a></svg>"#);
        w("img.svg", r#"<svg><image xlink:href="data:x"/></svg>"#);
        w("grad.svg", r##"<svg><defs><linearGradient id="g"><stop stop-color="#f00"/></linearGradient></defs><path d="M0 0" fill="url(#g)"/></svg>"##);
        w("remote.svg", r#"<svg><path d="M0 0" fill="url(https://x.io/a)"/></svg>"#);
        w("quoted.svg", r#"<svg><path d="M0 0" style="fill:url('data:x')"/></svg>"#);
        assert!(super::driver_icon(&dir, "icons/ok.svg").is_some());
        assert!(super::driver_icon(&dir, "icons/grad.svg").is_some());
        for bad in ["icons/remote.svg", "icons/quoted.svg", "icons/script.svg", "icons/onload.svg", "icons/link.svg", "icons/img.svg", "icons/../ok.svg", "ok.svg", "icons/missing.svg", "/etc/passwd"] {
            assert!(super::driver_icon(&dir, bad).is_none(), "{bad} should be refused");
        }
        // the shipped icons pass
        let real = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks/drivers");
        for n in ["claude", "codex", "grok", "antigravity"] { assert!(super::driver_icon(&real, &format!("icons/{n}.svg")).is_some(), "{n}"); }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn onboarding_meta() {
        let names = vec!["Earn".to_string(), "Capital".to_string()];
        let mut p = serde_json::json!({"name": "a", "path": "/x", "onboard": true, "goal": "old"});
        super::apply_meta(&mut p, "Earn", "compound", "  Ship it.  ", &names).unwrap();
        assert_eq!(p, serde_json::json!({"name": "a", "path": "/x", "area": "Earn", "mode": "compound", "goal": "Ship it."}));
        // skip: nothing set, the card goes, empty fields are removed
        let mut q = serde_json::json!({"name": "b", "path": "/y", "onboard": true});
        super::apply_meta(&mut q, "", "", "", &names).unwrap();
        assert_eq!(q, serde_json::json!({"name": "b", "path": "/y"}));
        // refused, and nothing changes
        let before = p.clone();
        assert!(super::apply_meta(&mut p, "Fame", "", "", &names).is_err());
        assert!(super::apply_meta(&mut p, "", "hustle", "", &names).is_err());
        assert!(super::apply_meta(&mut p, "", "", "two\nlines", &names).is_err());
        assert!(super::apply_meta(&mut p, "", "", &"x".repeat(201), &names).is_err());
        assert_eq!(p, before);
    }

    #[test]
    fn new_project_gate() {
        let tmp = std::env::temp_dir().join(format!("cg-np-{}", std::process::id()));
        let home = tmp.join("home");
        for d in ["Code/a", "Code/b/a", ".ssh/x", "Code/.hidden"] { std::fs::create_dir_all(home.join(d)).unwrap(); }
        std::fs::write(home.join("Code/file.txt"), "x").unwrap();
        let h = std::fs::canonicalize(&home).unwrap();
        let none: Vec<serde_json::Value> = vec![];
        let (n, p) = super::check_new_project(&home.join("Code/a"), &home, &none).unwrap();
        assert_eq!(n, "a"); assert_eq!(p, h.join("Code/a").to_string_lossy());
        // same basename gets a suffix; same path is refused
        let ex = vec![serde_json::json!({"name": "a", "path": p})];
        assert_eq!(super::check_new_project(&home.join("Code/b/a"), &home, &ex).unwrap().0, "a 2");
        assert!(super::check_new_project(&home.join("Code/a"), &home, &ex).is_err());
        // refused: home itself, hidden folders, outside home, files, missing
        assert!(super::check_new_project(&home, &home, &none).is_err());
        assert!(super::check_new_project(&home.join(".ssh/x"), &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/.hidden"), &home, &none).is_err());
        assert!(super::check_new_project(&tmp, &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/file.txt"), &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/nope"), &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/a/../../.ssh/x"), &home, &none).is_err());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn files_stay_inside_the_project() {
        let tmp = std::env::temp_dir().join(format!("cg-test-{}", std::process::id()));
        let home = tmp.join("home"); let proj = tmp.join("proj"); let outside = tmp.join("outside");
        for d in [&home, &proj.join("memos"), &outside] { std::fs::create_dir_all(d).unwrap(); }
        std::fs::write(proj.join("memos/a.md"), "# memo").unwrap();
        std::fs::write(outside.join("secret.txt"), "nope").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), proj.join("link.txt")).unwrap();
        let root = proj.to_string_lossy().to_string();
        let secondary = proj.join("memos");
        let config = serde_json::json!([{"name":"p","path":root,"also":[secondary]}]);
        std::fs::write(home.join("projects.json"), config.to_string()).unwrap();
        std::env::set_var("CHIROGRAPH_HOME", &home);
        assert_eq!(super::fs_read(secondary.to_string_lossy().into(), "a.md".into()).unwrap().text, "# memo");
        assert!(super::fs_read(secondary.to_string_lossy().into(), "../link.txt".into()).is_err());

        assert_eq!(super::fs_read(root.clone(), "memos/a.md".into()).unwrap().text, "# memo");
        assert!(super::fs_read(root.clone(), "../outside/secret.txt".into()).is_err(), "dot-dot escape");
        assert!(super::fs_read(root.clone(), "link.txt".into()).is_err(), "symlink escape");
        assert!(super::fs_read(root.clone(), outside.join("secret.txt").to_string_lossy().to_string()).is_err(), "absolute path");
        assert!(super::fs_read(outside.to_string_lossy().to_string(), "secret.txt".into()).is_err(), "unconfigured root");
        let names: Vec<String> = super::fs_list(root.clone(), "".into()).unwrap().into_iter().map(|e| e.name).collect();
        assert!(names.contains(&"memos".to_string()));

        // chirofile://: the same confinement, a fixed list of types, byte ranges
        use base64::Engine;
        let b64 = |r: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r);
        std::fs::write(proj.join("memos/clip.mp4"), b"0123456789").unwrap();
        std::fs::write(proj.join("memos/r p.html"), "<p>hi</p>").unwrap();
        std::fs::write(outside.join("leak.png"), b"png").unwrap();
        let (st, _, body) = super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), None);
        assert_eq!((st, body.as_slice()), (200, &b"0123456789"[..]));
        let (st, h, body) = super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), Some("bytes=2-5"));
        assert_eq!((st, body.as_slice()), (206, &b"2345"[..]));
        assert!(h.iter().any(|(k, v)| *k == "Content-Range" && v == "bytes 2-5/10"));
        assert_eq!(super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), Some("bytes=-3")).2, b"789");
        assert_eq!(super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), Some("bytes=20-")).0, 416);
        let (st, h, _) = super::serve_file(&format!("/{}/memos/r%20p.html", b64(&root)), None);
        assert_eq!(st, 200, "percent-encoded name");
        assert!(h.iter().any(|(k, v)| *k == "Content-Security-Policy" && v.contains("sandbox")), "html is sandboxed");
        assert_eq!(super::serve_file(&format!("/{}/memos/a.md", b64(&root)), None).0, 415, "not a rendered type");
        assert_eq!(super::serve_file(&format!("/{}/../outside/leak.png", b64(&root)), None).0, 403, "dot-dot escape");
        assert_eq!(super::serve_file(&format!("/{}/%2E%2E/outside/leak.png", b64(&root)), None).0, 403, "encoded dot-dot");
        assert_eq!(super::serve_file(&format!("/{}/leak.png", b64(&outside.to_string_lossy())), None).0, 403, "unconfigured root");
        // ⌘P's file list: inside the project only, no symlinked escapes, no skipped folders; other hidden folders are listed
        std::fs::create_dir_all(proj.join(".git")).unwrap(); std::fs::write(proj.join(".git/config"), "x").unwrap();
        std::fs::create_dir_all(proj.join(".chirograph")).unwrap(); std::fs::write(proj.join(".chirograph/logo.html"), "x").unwrap();
        std::fs::create_dir_all(proj.join(".cache/x")).unwrap(); std::fs::write(proj.join(".cache/x/blob"), "x").unwrap();
        std::fs::create_dir_all(proj.join("node_modules/m")).unwrap(); std::fs::write(proj.join("node_modules/m/i.js"), "x").unwrap();
        let all = super::walk_project(&root).unwrap();
        assert!(all.contains(&"memos/a.md".to_string()) && all.contains(&"memos/clip.mp4".to_string()));
        assert!(!all.iter().any(|f| f.starts_with(".git/") || f.starts_with("node_modules") || f.starts_with(".cache") || f == "link.txt"), "{all:?}");
        assert!(all.contains(&".chirograph/logo.html".to_string()), "hidden folders are listed: {all:?}");
        assert!(super::walk_project(&outside.to_string_lossy()).is_err(), "unconfigured root");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn chrono_like_matches_known_dates() {
        assert_eq!(super::chrono_like(0), "1970-01-01T00:00:00Z");
        assert_eq!(super::chrono_like(1797261381009), "2026-12-14T15:16:21Z");
        assert_eq!(super::chrono_like(951782400000), "2000-02-29T00:00:00Z");
    }
}
