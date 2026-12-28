//! `chirograph statusline [--then <command>]`: Claude Code's status line (port of statusline.sh, no jq).
//! 1. Records the session's context-window use to <home>/ctx/<session_id>.json for the app's session header.
//! 2. Prints "Context 39% of 1M used", then the output of the user's own status line command (`--then`), if any,
//!    which gets the same payload on stdin. Never fails: recording errors are ignored.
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
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let payload: Value = serde_json::from_str(&input).unwrap_or(Value::Null);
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
