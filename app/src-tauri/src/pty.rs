//! Terminal sessions: PTYs owned by the Rust process, with a screen snapshot for re-attaching pages.

use super::*;

/// Output state shared between the reader thread and attach calls. Processing and sending happen
/// under this one lock, as do snapshot-and-subscribe, so a re-attach sees no gap and no duplicate.
/// `vt` is a terminal emulator kept in step with the PTY (like tmux): a re-attaching page gets a snapshot
/// of the actual screen, not a replay of raw output. Replay breaks inline TUIs (Codex), whose
/// cursor-relative redraws land in the wrong place in a fresh terminal of a different width.
pub(crate) struct Shared {
    vt: vt100::Parser,
    sub: Option<Channel<PtyEvent>>,
    exited: Option<Option<u32>>,
}

/// Escape codes that recreate the PTY's current screen, cursor, colours, input modes and title in a
/// fresh terminal of the same size.
pub(crate) fn screen_snapshot(vt: &vt100::Parser) -> Vec<u8> {
    let screen = vt.screen();
    let mut out = Vec::new();
    if screen.alternate_screen() { out.extend_from_slice(b"\x1b[?1049h"); }   // full-screen apps (Claude) live here
    out.extend_from_slice(&screen.state_formatted());
    out
}

pub(crate) struct Pty {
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
pub(crate) struct Ptys {
    next: AtomicU32,
    map: Arc<Mutex<HashMap<u32, Pty>>>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "t")]
pub(crate) enum PtyEvent {
    Data { b64: String },
    Exit { code: Option<u32> },
}

#[tauri::command]
pub(crate) fn default_cwd() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".into())
}

/// mode: "claude" | "resume:<session id>" | "shell" | "selftest:<nbytes>"
/// meta: opaque frontend data (project, label, session id) handed back by pty_list after a reload.
#[tauri::command]
pub(crate) fn pty_spawn(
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
pub(crate) struct PtyInfo { id: u32, pid: Option<u32>, meta: serde_json::Value, exited: bool, code: Option<u32>, tmux: Option<String> }

/// Every PTY this process holds, for a page that just (re)loaded.
#[tauri::command]
pub(crate) fn pty_list(state: State<Ptys>) -> Vec<PtyInfo> {
    let map = state.map.lock().unwrap();
    let mut out: Vec<PtyInfo> = map.iter().map(|(id, p)| {
        let ex = p.shared.lock().unwrap().exited;
        PtyInfo { id: *id, pid: p.pid, meta: p.meta.clone(), exited: ex.is_some(), code: ex.flatten(), tmux: p.tmux.clone() }
    }).collect();
    out.sort_by_key(|p| p.id);
    out
}

#[derive(Serialize)]
pub(crate) struct Attached { b64: String, rows: u16, cols: u16, exited: bool, code: Option<u32> }

/// Re-attach a page to a live PTY: returns the buffered output and makes `on_event` the subscriber.
#[tauri::command]
pub(crate) fn pty_attach(state: State<Ptys>, id: u32, on_event: Channel<PtyEvent>) -> Result<Attached, String> {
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
pub(crate) fn pty_forget(state: State<Ptys>, id: u32) {
    state.map.lock().unwrap().remove(&id);
}

#[derive(Serialize)]
pub(crate) struct Spawned { id: u32, pid: Option<u32>, tmux: Option<String> }

#[tauri::command]
pub(crate) async fn pty_write(state: State<'_, Ptys>, id: u32, data: String) -> Result<(), String> {
    let writer = state.map.lock().unwrap().get(&id).ok_or("no such pty")?.writer.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = writer.lock().unwrap();
        writer.write_all(data.as_bytes()).and_then(|_| writer.flush()).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn pty_resize(state: State<Ptys>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.map.lock().unwrap();
    let p = map.get(&id).ok_or("no such pty")?;
    p.shared.lock().unwrap().vt.set_size(rows, cols);
    p.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn pty_kill(state: State<'_, Ptys>, id: u32) -> Result<(), String> {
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
