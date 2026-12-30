//! Sessions: hook status files, Claude's own session files, and prompt search.

use super::*;

/// Search only recorded prompt excerpts from configured roots.
#[tauri::command]
pub(crate) async fn search_prompts(words: Vec<String>) -> Result<std::collections::HashMap<String, Vec<events::Prompt>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let config = projects()?;
        let list = config.as_array().ok_or("projects.json is not a list")?;
        events::prompts(&list.iter().flat_map(roots).collect::<Vec<_>>(), words)
    }).await.map_err(|e| e.to_string())?
}

/// All hook status files, each annotated with `alive` (pid liveness; null if no pid recorded).
#[tauri::command(async)]
pub(crate) fn sessions() -> Vec<serde_json::Value> {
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

/// Context-window usage recorded by the status line wrapper (the helper's `chirograph statusline`) from
/// Claude Code's documented statusLine payload. Absent until the session's status line has rendered.
pub(crate) fn attach_context(out: &mut Vec<serde_json::Value>) {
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
pub(crate) fn add_real_cwd(v: &mut serde_json::Value) {
    if let Some(c) = v["cwd"].as_str() {
        if let Ok(r) = std::fs::canonicalize(c) { v["cwd"] = serde_json::json!(r.to_string_lossy()); }
    }
}

pub(crate) fn pid_alive(pid: i64) -> bool {
    if !(2..=i32::MAX as i64).contains(&pid) { return false }
    let r = unsafe { libc::kill(pid as i32, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// ~/.claude/sessions/<pid>.json is Claude Code's own (undocumented) per-process file.
/// Used for discovery of sessions the hooks haven't seen yet (started before hooks were
/// installed), and as a cross-check of the hook-derived state. Hooks stay authoritative.
/// Only <digits>.json files are read; the .key files next to them are never touched.
pub(crate) fn merge_claude_session_files(out: &mut Vec<serde_json::Value>) {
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
pub(crate) fn chrono_like(ms: i64) -> String {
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

/// End a Claude session running elsewhere so it can be resumed here.
/// Only signals a PID whose Claude session file names exactly this session id.
#[tauri::command(async)]   // waits up to 5 s for the session to exit: never on the main thread
pub(crate) fn end_external(pid: i64, session_id: String) -> Result<(), String> {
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
