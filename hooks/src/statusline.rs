//! `chirograph statusline [--driver antigravity] [--then <command>]`: an agent's status line (port of statusline.sh, no jq).
//! 1. Records the session's context-window use to <home>/ctx/<session_id>.json for the app's session header.
//! 2. Prints "Context 39% of 1M used", then the output of the user's own status line command (`--then`), if any,
//!    which gets the same payload on stdin. Never fails: recording errors are ignored.
//! With `--driver antigravity` it is also Antigravity's translator (D-054): agy's hooks don't report a permission
//! prompt or Esc, but the payload it sends its status line does (`antigravity` below).
use crate::paths;
use serde_json::{json, Value};
use std::io::{Read, Write};

/// jq's `round`: half away from zero.
fn round(x: f64) -> f64 { x.round() }

/// A number as jq prints it: no ".0" on whole numbers.
fn jq_num(x: f64) -> String {
    if x.fract() == 0.0 && x.abs() < 1e17 { format!("{}", x as i64) } else { format!("{x}") }
}

pub fn run(args: &[String]) -> i32 {
    // The detached half of the interrupt check: `--settle <who/reason> <event>` (see `antigravity`).
    if let Some(i) = args.iter().position(|a| a == "--settle") {
        if let (Some(was), Some(event)) = (args.get(i + 1), args.get(i + 2)) { settle(was, event) }
        return 0
    }
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let payload: Value = serde_json::from_str(&input).unwrap_or(Value::Null);
    if args.windows(2).any(|w| w[0] == "--driver" && w[1] == "antigravity") { antigravity(&payload) }
    let c = &payload["context_window"];
    if let Some(sid) = payload["session_id"].as_str().filter(|s| s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase() || b == b'-')) {
        let dir = paths::home().join("ctx");
        let _ = std::fs::create_dir_all(&dir);
        let m = &payload["model"];
        let model = [&m["display_name"], &m["id"]].into_iter().find(|v| !v.is_null() && *v != &Value::Bool(false)).cloned().unwrap_or(Value::Null);
        let rec = json!({"ts": crate::hook::now_utc(), "used_percentage": c["used_percentage"], "remaining_percentage": c["remaining_percentage"],
                         "context_window_size": c["context_window_size"], "total_input_tokens": c["total_input_tokens"], "model": model});
        let tmp = dir.join(format!("{sid}.json.tmp"));
        if std::fs::write(&tmp, format!("{}\n", rec)).is_ok() { let _ = std::fs::rename(&tmp, dir.join(format!("{sid}.json"))); }
    }
    let mut out = String::new();
    if let Some(used) = c["used_percentage"].as_f64() {
        let size = c["context_window_size"].as_f64().unwrap_or(0.0);
        let window = if size >= 1_000_000.0 { format!("{}M", jq_num(round(size / 1_000_000.0 * 10.0) / 10.0)) } else { format!("{}k", jq_num(round(size / 1000.0))) };
        out.push_str(&format!("Context {}% of {window} used", jq_num(round(used))));
    }
    if let Some(i) = args.iter().position(|a| a == "--then") {
        if let Some(cmd) = args.get(i + 1) {
            let child = std::process::Command::new("/bin/sh").arg("-c").arg(cmd).stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn();
            if let Ok(mut ch) = child {
                if let Some(mut si) = ch.stdin.take() { let _ = si.write_all(input.as_bytes()); }
                if let Ok(o) = ch.wait_with_output() {
                    let rest = String::from_utf8_lossy(&o.stdout).trim_end_matches('\n').to_string();
                    if !rest.is_empty() { if !out.is_empty() { out.push_str(" · ") } out.push_str(&rest); }
                }
            }
        }
    }
    print!("{out}");
    0
}

fn uuid(s: &str) -> bool { s.len() == 36 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-') }

/// The session's current move as "who/reason", or "" without a status file.
fn move_of(sid: &str) -> String {
    let s: Value = std::fs::read_to_string(paths::home().join("status").join(format!("{sid}.json"))).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    match (s["who"].as_str(), s["reason"].as_str()) { (Some(w), Some(r)) => format!("{w}/{r}"), _ => String::new() }
}

const SETTLE_SECS: u64 = 2;

/// Antigravity's two documented status-line fields, turned into StatusLine events for drivers/antigravity.json:
///   tool_confirmation_pending: true         waiting for the user      -> waiting  -> permission
///   pending clears while it's still busy    the user approved          -> approved -> tool:pre (agent's move again)
///   agent_state: "idle" with no Stop        stopped by Esc             -> idle     -> interrupt
/// A turn that ends normally also goes idle, so idle is only an interrupt if no Stop arrives within SETTLE_SECS; that
/// check runs detached, because agy waits for the status line's output to close.
fn antigravity(p: &Value) {
    let sid = [&p["conversation_id"], &p["session_id"]].into_iter().find_map(Value::as_str).unwrap_or("");
    if !uuid(sid) { return }
    let state = p["agent_state"].as_str().unwrap_or("-");
    let pending = p["tool_confirmation_pending"] == Value::Bool(true);
    let ctx = paths::home().join("ctx");
    let _ = std::fs::create_dir_all(&ctx);
    let _ = std::fs::write(ctx.join(format!("{sid}.state")), state);
    let event = |s: &str| json!({"hookEventName": "StatusLine", "conversationId": sid, "cwd": p["cwd"],
                                 "transcriptPath": p["transcript_path"], "chirographState": s}).to_string();
    let now = move_of(sid);
    if pending {
        if now.starts_with("agent/") { crate::hook::deliver("antigravity", &event("waiting")) }
    } else if state == "idle" {
        if now.starts_with("agent/") || now == "me/permission" {
            if let Ok(me) = std::env::current_exe() {
                use std::os::unix::process::CommandExt;
                let _ = std::process::Command::new(me).args(["statusline", "--settle", &now, &event("idle")])
                    .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                    .process_group(0).spawn();
            }
        }
    } else if now == "me/permission" {
        crate::hook::deliver("antigravity", &event("approved"))
    }
}

/// Sends the idle event if, SETTLE_SECS later, the session is still idle and its move hasn't changed (no Stop came).
fn settle(was: &str, event: &str) {
    let Ok(e) = serde_json::from_str::<Value>(event) else { return };
    let Some(sid) = e["conversationId"].as_str().filter(|s| uuid(s)) else { return };
    std::thread::sleep(std::time::Duration::from_secs(SETTLE_SECS));
    let seen = std::fs::read_to_string(paths::home().join("ctx").join(format!("{sid}.state"))).unwrap_or_default();
    if seen == "idle" && move_of(sid) == was { crate::hook::deliver("antigravity", event) }
}
