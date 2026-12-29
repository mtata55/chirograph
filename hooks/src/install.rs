//! `chirograph install [--check | --write]`: write every agent's hook configuration from its driver's
//! `hooks.install` (port of hooks/install, D-051), pointing at this helper. Only Chirograph's own entries are touched:
//! handlers that run `chirograph-hook` (the Python hook) or `chirograph hook` (this helper), and a status line that
//! runs either. Everything else in each file is kept. Preview by default; --write backs up each file it changes.
use crate::paths;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

fn exe() -> String {
    std::env::current_exe().ok().and_then(|p| p.canonicalize().ok()).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| "chirograph".into())
}

fn is_ours(h: &Value) -> bool {
    h.get("command").and_then(Value::as_str).map_or(false, |c| c.contains("chirograph-hook") || c.contains("chirograph hook --driver"))
}

fn handler(name: &str, spec: &Value, event: &str) -> Value {
    let mut h = Map::new();
    h.insert("type".into(), json!("command"));
    h.insert("command".into(), json!(format!("{} hook --driver {name}", exe())));
    let t = spec["timeouts"].get(event).cloned().unwrap_or_else(|| spec["timeout"].clone());
    if !t.is_null() { h.insert("timeout".into(), t); }
    Value::Object(h)
}

/// An event's entries with Chirograph's handlers taken out, and groups left empty by that dropped.
fn without_ours(groups: &Value) -> Vec<Value> {
    let mut out = vec![];
    for g in groups.as_array().into_iter().flatten() {
        if is_ours(g) { continue }
        if let Some(hs) = g.get("hooks").and_then(Value::as_array) {
            let kept: Vec<Value> = hs.iter().filter(|h| !is_ours(h)).cloned().collect();
            if kept.is_empty() { continue }
            let mut g2 = g.as_object().cloned().unwrap_or_default();
            g2.insert("hooks".into(), Value::Array(kept));
            out.push(Value::Object(g2));
        } else { out.push(g.clone()) }
    }
    out
}

fn desired(name: &str, spec: &Value, current: &Value) -> Result<Value, String> {
    let mut cfg = current.as_object().cloned().unwrap_or_default();
    let events: Vec<&str> = spec["events"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let matcher = |e: &str| spec["matcher"].get(e).cloned();
    match spec["format"].as_str() {
        Some("nested") => {
            let mut hooks = cfg.get("hooks").and_then(Value::as_object).cloned().unwrap_or_default();
            let keys: Vec<String> = hooks.keys().cloned().collect();
            for k in keys {
                let kept = without_ours(&hooks[&k]);
                if kept.is_empty() { hooks.remove(&k); } else { hooks.insert(k, Value::Array(kept)); }
            }
            for e in &events {
                let mut group = Map::new();
                if let Some(m) = matcher(e) { group.insert("matcher".into(), m); }
                group.insert("hooks".into(), json!([handler(name, spec, e)]));
                let list = hooks.entry(e.to_string()).or_insert_with(|| json!([]));
                if let Value::Array(a) = list { a.push(Value::Object(group)) }
            }
            cfg.insert("hooks".into(), Value::Object(hooks));
            if spec["statusline"].is_string() {
                // Ours first; a status line the user already had runs after it through --then (as hooks/install).
                let line = cfg.get("statusLine").and_then(|l| l.get("command")).and_then(Value::as_str).map(String::from);
                let want = status_line_command(&format!("{} statusline", exe()), line.as_deref());
                cfg.insert("statusLine".into(), json!({"type": "command", "command": want}));
            }
        }
        Some("named") => {
            let mut block = Map::new();
            block.insert("enabled".into(), json!(true));
            for e in &events {
                let h = handler(name, spec, e);
                block.insert(e.to_string(), match matcher(e) { Some(m) => json!([{"matcher": m, "hooks": [h]}]), None => json!([h]) });
            }
            cfg.insert(spec["name"].as_str().unwrap_or("chirograph").into(), Value::Object(block));
        }
        other => return Err(format!("driver {name}: unknown install format {other:?}")),
    }
    Ok(Value::Object(cfg))
}

fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") { Some(rest) => PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(rest), None => PathBuf::from(p) }
}

/// The agent's own top folder in the home directory, from its configuration path: "~/.codex/hooks.json" -> "~/.codex".
fn agent_dir(file: &str) -> String {
    match file.strip_prefix("~/") { Some(rest) => format!("~/{}", rest.split('/').next().unwrap_or("")), None => file.to_string() }
}

fn agent_present(file: &str) -> bool { !file.starts_with("~/") || expand(&agent_dir(file)).is_dir() }

fn stamp() -> String {
    let out = std::process::Command::new("/bin/date").arg("+%Y%m%d%H%M%S").output();
    out.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

fn backup(target: &Path) {
    let b = PathBuf::from(format!("{}.bak-{}", target.display(), stamp()));
    if fs::copy(target, &b).is_ok() { println!("  backed up to {}", b.display()); }
}

fn sh_quote(s: &str) -> String { format!("'{}'", s.replace('\'', "'\\''")) }

/// The status line for a driver whose agent reports some states only there (`status_line`, D-054), in that agent's own
/// settings file. Chirograph's line runs first; a line the user already had is kept, run after it through `--then`.
pub fn status_line_command(base: &str, current: Option<&str>) -> String {
    match current.map(str::trim).filter(|c| !c.is_empty()) {
        None => base.to_string(),
        Some(c) if c.contains("chirograph statusline") || c.ends_with("/antigravity-statusline.sh") || c.contains("/statusline.sh") =>
            match c.find(" --then ") { Some(i) => format!("{base}{}", &c[i..]), None => base.to_string() },
        Some(c) => format!("{base} --then {}", sh_quote(c)),
    }
}

fn install_status_line(name: &str, spec: &Value, write: bool) -> usize {
    let Some(shown) = spec["status_line"]["file"].as_str() else { return 0 };
    let target = expand(shown);
    let current: Value = fs::read_to_string(&target).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({}));
    let have = current.get("statusLine").and_then(|l| l.get("command")).and_then(Value::as_str);
    let want = status_line_command(&format!("{} statusline --driver {name}", exe()), have);
    if have == Some(want.as_str()) { println!("{name}: {shown} is up to date"); return 0 }
    println!("{name}: {shown} differs");
    if let Some(h) = have { println!("- {h}") }
    println!("+ {want}");
    if write {
        let mut cfg = current.as_object().cloned().unwrap_or_default();
        cfg.insert("statusLine".into(), json!({"type": "command", "command": want}));
        if let Some(d) = target.parent() { let _ = fs::create_dir_all(d); }
        if target.exists() { backup(&target) }
        let tmp = PathBuf::from(format!("{}.chirograph-tmp", target.display()));
        let text = serde_json::to_string_pretty(&Value::Object(cfg)).unwrap_or_default() + "\n";
        if fs::write(&tmp, text).is_ok() && fs::rename(&tmp, &target).is_ok() { println!("  written") }
    }
    1
}

/// The driver's `files` (e.g. a slash command), rendered with {{CHIROGRAPH_HOOKS}} as the hooks folder that holds
/// the scripts they name. Returns how many differed.
fn install_files(name: &str, spec: &Value, write: bool) -> usize {
    let Some(files) = spec["files"].as_object() else { return 0 };
    let Some(repo) = paths::drivers().and_then(|d| d.parent().map(Path::to_path_buf)) else { return 0 };
    let hooks = repo.join("hooks");
    let mut n = 0;
    for (dest, src) in files {
        let Some(src) = src.as_str() else { continue };
        let Ok(text) = fs::read_to_string(repo.join(src)) else { continue };
        let want = text.replace("{{CHIROGRAPH_HOOKS}}", &hooks.to_string_lossy()).replace("{{CHIROGRAPH}}", &exe());
        let target = expand(dest);
        let link = fs::symlink_metadata(&target).map_or(false, |m| m.file_type().is_symlink());
        let have = if link { None } else { fs::read_to_string(&target).ok() };
        if have.as_deref() == Some(want.as_str()) { println!("{name}: {dest} is up to date"); continue }
        n += 1;
        println!("{name}: {dest} differs{}", if link { " (a symlink, to be replaced by the rendered file)" } else { "" });
        if write {
            if let Some(d) = target.parent() { let _ = fs::create_dir_all(d); }
            if have.is_some() { backup(&target) }
            if link { let _ = fs::remove_file(&target); }
            if fs::write(&target, want).is_ok() { println!("  written") }
        }
    }
    n
}

pub fn run(args: &[String]) -> i32 {
    let mode = args.first().map(String::as_str).unwrap_or("");
    if !matches!(mode, "" | "--check" | "--write") { eprintln!("usage: chirograph install [--check | --write]"); return 2 }
    let Some(ddir) = paths::drivers() else { eprintln!("no drivers folder found"); return 2 };
    let mut files: Vec<_> = fs::read_dir(&ddir).map(|r| r.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    files.sort();
    let mut differs = 0;
    for path in files.iter().filter(|p| p.extension().map_or(false, |e| e == "json")) {
        let Some(d) = fs::read_to_string(path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { continue };
        let spec = &d["hooks"]["install"];
        if !spec.is_object() { continue }
        let name = d["name"].as_str().unwrap_or_default();
        let shown = spec["file"].as_str().unwrap_or_default();
        let target = expand(shown);
        // Only agents this Mac has: their own folder (~/.codex, ~/.grok, ...) exists once they have run. Configuring
        // the rest would create folders for agents the user doesn't use; a later run picks them up once installed.
        if !agent_present(shown) { println!("{name}: not installed here (no {}), skipped", agent_dir(shown)); continue }
        let current: Value = fs::read_to_string(&target).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({}));
        let want = match desired(name, spec, &current) { Ok(w) => w, Err(e) => { eprintln!("{e}"); return 2 } };
        if want == current {
            println!("{name}: {shown} is up to date");
        } else {
            differs += 1;
            println!("{name}: {shown} differs");
            print_changes(&current, &want);
            if mode == "--write" {
                if let Some(d) = target.parent() { let _ = fs::create_dir_all(d); }
                if target.exists() { backup(&target) }
                let tmp = PathBuf::from(format!("{}.chirograph-tmp", target.display()));
                let text = serde_json::to_string_pretty(&want).unwrap_or_default() + "\n";
                if fs::write(&tmp, text).is_ok() && fs::rename(&tmp, &target).is_ok() { println!("  written") }
            }
        }
        differs += install_files(name, spec, mode == "--write");
        differs += install_status_line(name, spec, mode == "--write");
    }
    if mode == "--check" && differs > 0 { 1 } else { 0 }
}

/// The commands this run adds and removes, which is what changes: Chirograph's own entries.
fn print_changes(current: &Value, want: &Value) {
    let commands = |v: &Value| -> Vec<String> {
        let mut out = vec![];
        let mut walk = vec![v];
        while let Some(x) = walk.pop() {
            match x {
                Value::Object(o) => { if let Some(c) = o.get("command").and_then(Value::as_str) { out.push(c.to_string()) } walk.extend(o.values()) }
                Value::Array(a) => walk.extend(a.iter()),
                _ => {}
            }
        }
        out.sort();
        out
    };
    let (a, b) = (commands(current), commands(want));
    for c in a.iter().filter(|c| !b.contains(c)) { println!("- {c}") }
    for c in b.iter().filter(|c| !a.contains(c)) { println!("+ {c}") }
}
