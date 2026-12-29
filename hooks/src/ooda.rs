//! `chirograph ooda [--since 2h|3d|ISO] [--no-mark] | --trust <check>` (D-058): port of chirograph-ooda.
//! Mechanical facts for /ooda since this session last looked: git, ruling and state files, other sessions in the
//! same project, and files they edited. No judgment, no writes except its own marker (<home>/ooda/<session>.json)
//! and, with --trust, the approval list. No network itself.
//! Project checks: <home>/ooda-checks/<project> is the user's own and always runs. A repo's own `.chirograph/ooda`
//! is code that arrived with the repo, so it runs only when its exact contents were approved (`--trust`, which
//! records its SHA-256 in <home>/ooda-trust.json); new or changed, it is reported and not run.
//! git runs only where developer tools are installed: elsewhere /usr/bin/git would raise Apple's install prompt.
use crate::hook::{epoch, fmt_utc};
use crate::paths;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

/// Days since 1970 for a civil date (inverse of the one in hook::fmt_utc).
fn days(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400); let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// "2026-12-29T12:00:00Z", with optional fraction and offset, or a bare date: seconds since 1970.
pub fn parse_ts(s: &str) -> Option<i64> {
    let re = Regex::new(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$").ok()?;
    let c = re.captures(s.trim())?;
    let n = |i: usize| c.get(i).map_or(0, |m| m.as_str().parse::<i64>().unwrap_or(0));
    let mut t = days(n(1), n(2), n(3)) * 86400 + n(4) * 3600 + n(5) * 60 + n(6);
    if let Some(z) = c.get(7).map(|m| m.as_str()).filter(|z| *z != "Z") {
        let sign = if z.starts_with('-') { -1 } else { 1 };
        let digits: String = z.chars().filter(char::is_ascii_digit).collect();
        let off = digits[..2].parse::<i64>().unwrap_or(0) * 3600 + digits[2..].parse::<i64>().unwrap_or(0) * 60;
        t -= sign * off;
    }
    Some(t)
}

fn ago(now: i64, t: i64) -> String {
    let s = (now - t).max(0);
    if s < 60 { format!("{s}s") } else if s < 3600 { format!("{}m", s / 60) } else if s < 86400 { format!("{}h", s / 3600) } else { format!("{}d", s / 86400) }
}

fn hm(t: i64) -> String { let f = fmt_utc(t); format!("{} {}", &f[..10], &f[11..16]) }

fn one(v: &Value, n: usize) -> String {
    let s = match v { Value::String(s) => s.clone(), Value::Null => String::new(), o => o.to_string() };
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(n).collect()
}

fn within(path: &str, root: &str) -> bool {
    !path.is_empty() && (path == root || path.starts_with(&format!("{}/", root.trim_end_matches('/'))))
}

fn read_json(p: &Path) -> Option<Value> { serde_json::from_str(&fs::read_to_string(p).ok()?).ok() }

/// Lexical normalisation, as os.path.normpath: no symlinks resolved.
fn normpath(p: &Path) -> String {
    let mut out: Vec<String> = vec![];
    for c in p.components() {
        match c {
            Component::ParentDir => { if out.last().map_or(false, |l| l != "/") { out.pop(); } }
            Component::CurDir => {}
            Component::RootDir => out.push("/".into()),
            Component::Normal(s) => out.push(s.to_string_lossy().into()),
            Component::Prefix(_) => {}
        }
    }
    let s = out.join("/");
    if s.starts_with("//") { s[1..].to_string() } else if s.is_empty() { ".".into() } else { s }
}

fn rel(p: &str, root: &str) -> String {
    if p == root { ".".into() } else { p.strip_prefix(&format!("{}/", root.trim_end_matches('/'))).unwrap_or(p).to_string() }
}

/// Developer tools present: only then is git safe to run (D-058).
pub fn developer_tools() -> bool {
    Command::new("/usr/bin/xcode-select").arg("-p").stdout(Stdio::null()).stderr(Stdio::null()).status().map_or(false, |s| s.success())
}

struct Git { ok: bool }
impl Git {
    fn run(&self, root: &str, args: &[&str]) -> Option<String> {
        if !self.ok { return None }
        let o = Command::new("git").arg("-C").arg(root).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
        o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim_end_matches('\n').to_string())
    }
}

/// The nearest folder at or above `dir` holding `.git`, found without git.
fn repo_root(dir: &Path) -> Option<PathBuf> { dir.ancestors().find(|d| d.join(".git").exists()).map(Path::to_path_buf) }

fn ancestors() -> Vec<i64> {
    let (mut out, mut p) = (vec![], std::process::id() as i64);
    for _ in 0..10 {
        let r = Command::new("/bin/ps").args(["-o", "ppid=", "-p", &p.to_string()]).output().ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
        match r.parse::<i64>() { Ok(n) if n > 1 => { p = n; out.push(n) } _ => break }
    }
    out
}

fn identify(statuses: &[Value]) -> Option<Value> {
    let sid_ok = Regex::new(r"^[A-Za-z0-9_-]{1,80}$").unwrap();
    if let Some(ddir) = paths::drivers() {
        let mut files: Vec<PathBuf> = fs::read_dir(ddir).map(|r| r.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        files.sort();
        for f in files.iter().filter(|p| p.extension().map_or(false, |x| x == "json")) {
            let Some(d) = read_json(f) else { continue };
            let Some(env) = d["session_env"].as_str().filter(|e| !e.is_empty()) else { continue };
            let Ok(sid) = std::env::var(env) else { continue };
            if !sid_ok.is_match(&sid) { continue }
            if let Some(s) = statuses.iter().find(|s| s["session_id"] == json!(sid) && s["agent"] == d["name"]) { return Some(s.clone()) }
        }
    }
    for pid in ancestors() {
        if let Some(s) = statuses.iter().find(|s| s["pid"] == json!(pid) && s["who"] != "ended") { return Some(s.clone()) }
    }
    None
}

fn trust_file() -> PathBuf { paths::home().join("ooda-trust.json") }

fn sha256_of(p: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let b = fs::read(p).ok()?;
    Some(Sha256::digest(&b).iter().map(|x| format!("{x:02x}")).collect())
}

fn trusted(chk: &Path) -> bool {
    let (Some(h), Some(t)) = (sha256_of(chk), read_json(&trust_file())) else { return false };
    t[chk.to_string_lossy().as_ref()] == json!(h)
}

fn trust(arg: &str) -> i32 {
    let p = match fs::canonicalize(arg) { Ok(p) => p, Err(e) => { eprintln!("{arg}: {e}"); return 2 } };
    let Some(h) = sha256_of(&p) else { eprintln!("can't read {}", p.display()); return 2 };
    let mut t = read_json(&trust_file()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    t[p.to_string_lossy().as_ref()] = json!(h);
    let _ = fs::write(trust_file(), serde_json::to_string_pretty(&t).unwrap_or_default() + "\n");
    println!("Approved {} as it is now (sha256 {}). Any change to it needs approving again.", p.display(), &h[..12]);
    0
}

pub fn run(args: &[String]) -> i32 {
    if let Some(i) = args.iter().position(|a| a == "--trust") {
        return match args.get(i + 1) { Some(p) => trust(p), None => { eprintln!("usage: chirograph ooda --trust <check>"); 2 } };
    }
    let now = epoch();
    let since_arg = args.iter().position(|a| a == "--since").and_then(|i| args.get(i + 1)).cloned();
    let mark = !args.iter().any(|a| a == "--no-mark");
    let home = paths::home();
    let mut statuses: Vec<Value> = fs::read_dir(home.join("status")).map(|r| r.flatten().map(|e| e.path())
        .filter(|p| p.extension().map_or(false, |x| x == "json")).filter_map(|p| read_json(&p)).filter(Value::is_object).collect()).unwrap_or_default();
    statuses.sort_by(|a, b| a["session_id"].as_str().cmp(&b["session_id"].as_str()));
    let me = identify(&statuses);
    let cwd = me.as_ref().and_then(|m| m["cwd"].as_str().map(String::from))
        .unwrap_or_else(|| std::env::current_dir().map(|p| p.to_string_lossy().into()).unwrap_or_default());
    let sid = me.as_ref().and_then(|m| m["session_id"].as_str().map(String::from));

    // Anchor: --since, else this session's last /ooda, else its start, else 24h.
    let marker = sid.as_ref().map(|s| home.join("ooda").join(format!("{s}.json")));
    let last = marker.as_ref().and_then(|m| read_json(m)).and_then(|v| v["at"].as_str().and_then(parse_ts));
    let started = me.as_ref().and_then(|m| m["started_at"].as_str().and_then(parse_ts));
    let (anchor, why) = if let Some(s) = &since_arg {
        let rel = Regex::new(r"^(\d+)([mhd])$").unwrap().captures(s).map(|c| {
            let n: i64 = c[1].parse().unwrap_or(0);
            now - n * match &c[2] { "m" => 60, "h" => 3600, _ => 86400 }
        });
        (rel.or_else(|| parse_ts(s)), format!("--since {s}"))
    } else if let Some(l) = last { (Some(l), "this session's last /ooda".into()) }
    else if let Some(s) = started { (Some(s), "session start".into()) }
    else { (None, "24h default (session not identified)".into()) };
    let anchor = anchor.unwrap_or(now - 86400);

    let projects = read_json(&home.join("projects.json")).and_then(|v| v.as_array().cloned()).unwrap_or_default();
    let mut best: Option<(&Value, String)> = None;
    for p in &projects {
        let roots = std::iter::once(&p["path"]).chain(p["also"].as_array().into_iter().flatten());
        for r in roots.filter_map(Value::as_str) {
            if within(&cwd, r) && best.as_ref().map_or(true, |(_, b)| r.len() > b.len()) { best = Some((p, r.to_string())) }
        }
    }
    let (proj, matched) = match best { Some((p, r)) => (Some(p.clone()), r), None => (None, cwd.clone()) };
    let git = Git { ok: developer_tools() };
    let on_disk = repo_root(Path::new(&cwd));
    let groot = git.run(&cwd, &["rev-parse", "--show-toplevel"]);
    let root = groot.clone().or_else(|| on_disk.as_ref().map(|p| p.to_string_lossy().into())).unwrap_or(matched);

    println!("# OODA facts · {} UTC", hm(now));
    match &me {
        Some(m) => println!("Session {} ({}), started {} ago, title: {}", sid.as_deref().unwrap_or("").chars().take(8).collect::<String>(),
                            m["agent"].as_str().unwrap_or("?"), ago(now, started.unwrap_or(now)),
                            Some(one(&m["title"], 100)).filter(|t| !t.is_empty()).unwrap_or_else(|| "-".into())),
        None => println!("Session: not identified (no matching session ID or ancestor)."),
    }
    println!("Project: {} · root {root}", proj.as_ref().and_then(|p| p["name"].as_str()).unwrap_or("-"));
    println!("Changes since {} UTC ({} ago, from {why})\n", hm(anchor), ago(now, anchor));

    // ---- git ----
    println!("## Git");
    if groot.is_none() {
        if on_disk.is_some() && !git.ok { println!("A git repo, but developer tools aren't installed: git facts skipped (running git would ask to install them).") }
        else { println!("Not a git repo.") }
    } else {
        let branch = git.run(&root, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();
        let mut line = format!("Branch {branch}");
        if let Some(up) = git.run(&root, &["rev-parse", "--abbrev-ref", "@{u}"]) {
            let ab = git.run(&root, &["rev-list", "--left-right", "--count", "HEAD...@{u}"]).unwrap_or_else(|| "0 0".into());
            let ab: Vec<&str> = ab.split_whitespace().collect();
            let gd = git.run(&root, &["rev-parse", "--git-dir"]).unwrap_or_else(|| ".git".into());
            let fh = if Path::new(&gd).is_absolute() { PathBuf::from(&gd).join("FETCH_HEAD") } else { Path::new(&root).join(&gd).join("FETCH_HEAD") };
            let fetched = fs::metadata(&fh).and_then(|m| m.modified()).ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or("never".into(), |d| format!("{} ago", ago(now, d.as_secs() as i64)));
            line += &format!(", {} ahead / {} behind {up} (last fetch {fetched}; not fetched now)", ab.first().unwrap_or(&"0"), ab.get(1).unwrap_or(&"0"));
        } else { line += ", no upstream" }
        println!("{line}");
        let status = git.run(&root, &["status", "--porcelain"]).unwrap_or_default();
        let dirty: Vec<&str> = status.lines().filter(|l| !l.is_empty()).collect();
        let names: Vec<String> = dirty.iter().take(12).map(|l| l.get(3..).unwrap_or("").to_string()).collect();
        println!("Uncommitted: {} file(s){}", dirty.len(), if dirty.is_empty() { String::new() } else { format!(": {}{}", names.join(", "), if dirty.len() > 12 { " …" } else { "" }) });
        let since = format!("--since={}", fmt_utc(anchor));
        let log = git.run(&root, &["log", &since, "--format=%h %ad %s", "--date=format:%d %b %H:%M", "-n", "15"]).unwrap_or_default();
        if log.is_empty() { println!("Commits since anchor: none") }
        else { println!("Commits since anchor:\n{}", log.lines().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")) }
        if let Some(st) = git.run(&root, &["stash", "list"]).filter(|s| !s.is_empty()) { println!("Stashes: {}", st.lines().count()) }
    }
    println!();

    // ---- ruling / state files ----
    println!("## Ruling and state files");
    let mut changed = vec![];
    for name in ["AGENTS.md", "CLAUDE.md", "STATE.md", "DECISIONS.md", "PLAN.md", "HANDOFF.md"] {
        let f = Path::new(&root).join(name);
        if let Some(m) = fs::metadata(&f).ok().filter(|m| m.is_file()).and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()) {
            let m = m.as_secs() as i64;
            if m > anchor { changed.push(format!("{name} (modified {} ago)", ago(now, m))) }
        }
    }
    println!("Changed since anchor: {}", if changed.is_empty() { "none".into() } else { changed.join(", ") });
    let anchor_day = &fmt_utc(anchor)[..10];
    if let Ok(text) = fs::read_to_string(Path::new(&root).join("DECISIONS.md")) {
        let re = Regex::new(r"^## (D-\d+) · (\d{4}-\d{2}-\d{2}) · (.*)").unwrap();
        let new: Vec<String> = text.lines().filter_map(|l| re.captures(l)).filter(|c| &c[2] >= anchor_day)
            .map(|c| format!("{} ({}, {})", &c[1], &c[2], c[3].trim())).collect();
        println!("Rulings dated on/after anchor day: {}", if new.is_empty() { "none".into() } else { new.join(", ") });
    }
    if let Ok(text) = fs::read_to_string(Path::new(&root).join("STATE.md")) {
        let head = text.lines().next().unwrap_or("");
        println!("STATE.md header: {}", head.trim_start_matches(|c| c == '#' || c == ' ').trim());
        for sect in ["Waiting on you", "Blocked"] {
            let mut body = vec![]; let mut inside = false;
            for l in text.lines() {
                if l.starts_with("## ") { if inside { break } inside = l == format!("## {sect}"); continue }
                if inside { body.push(l) }
            }
            let joined = body.join("\n"); let b = joined.trim();
            if !b.is_empty() { println!("STATE.md · {sect}:\n{}", b.lines().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")) }
        }
    }
    println!();

    // ---- other sessions in this project ----
    println!("## Other sessions in this project");
    let mut others: Vec<(i64, &Value)> = vec![];
    for s in &statuses {
        if s["session_id"].as_str() == sid.as_deref() || !within(s["cwd"].as_str().unwrap_or(""), &root) { continue }
        let ts = s["last_event_at"].as_str().or(s["since"].as_str()).and_then(parse_ts);
        if s["who"] == "ended" && ts.map_or(true, |t| t < anchor) { continue }
        others.push((ts.unwrap_or(anchor), s));
    }
    others.sort_by(|a, b| b.0.cmp(&a.0));
    for (ts, s) in others.iter().take(10) {
        let reason = s["reason"].as_str().filter(|r| !r.is_empty()).map_or(String::new(), |r| format!(" ({r})"));
        println!("- {} {} · {}{reason} · last event {} ago · {}", s["session_id"].as_str().unwrap_or("").chars().take(8).collect::<String>(),
                 s["agent"].as_str().unwrap_or("?"), one(&s["who"], 20), ago(now, *ts), one(&s["title"], 70));
        if s["last_prompt"].as_str().map_or(false, |p| !p.is_empty()) { println!("    last prompt: {}", one(&s["last_prompt"], 110)) }
    }
    if others.is_empty() { println!("None active since anchor.") }
    println!();

    // ---- files edited since anchor (from hook events; tail of the log only) ----
    println!("## Files edited since anchor (hook log)");
    struct Rec { mine: bool, others: BTreeSet<String>, last: i64 }
    let mut edits: HashMap<String, Rec> = HashMap::new();
    match fs::File::open(home.join("events.jsonl")) {
        Err(_) => println!("No hook log."),
        Ok(mut f) => {
            let len = f.seek(SeekFrom::End(0)).unwrap_or(0);
            let _ = f.seek(SeekFrom::Start(len.saturating_sub(8_000_000)));
            let mut buf = vec![]; let _ = f.read_to_end(&mut buf);
            for raw in String::from_utf8_lossy(&buf).lines() {
                let Ok(e) = serde_json::from_str::<Value>(raw) else { continue };
                let d = &e["detail"];
                if d["op"] != "edit" || e["type"] != "tool:post" { continue }
                let Some(t) = e["ts"].as_str().and_then(parse_ts).filter(|t| *t >= anchor) else { continue };
                let list: Vec<&Value> = match d["paths"].as_array().filter(|a| !a.is_empty()) { Some(a) => a.iter().collect(), None => vec![&d["path"]] };
                for p in list.into_iter().filter_map(Value::as_str).filter(|p| !p.is_empty()) {
                    let path = normpath(&Path::new(e["cwd"].as_str().unwrap_or("")).join(p));
                    if !within(&path, &root) { continue }
                    let r = edits.entry(path).or_insert(Rec { mine: false, others: BTreeSet::new(), last: t });
                    if e["session_id"].as_str() == sid.as_deref() && sid.is_some() { r.mine = true }
                    else { r.others.insert(e["session_id"].as_str().unwrap_or("").chars().take(8).collect()); }
                    r.last = r.last.max(t);
                }
            }
        }
    }
    let mut rows: Vec<(&String, &Rec)> = edits.iter().collect();
    rows.sort_by(|a, b| b.1.last.cmp(&a.1.last).then(a.0.cmp(b.0)));
    let both: Vec<String> = rows.iter().filter(|(_, r)| r.mine && !r.others.is_empty()).map(|(p, _)| rel(p, &root)).collect();
    if !both.is_empty() { println!("Edited by this session AND another (check before relying on what you last read): {}", both.join(", ")) }
    let by_others: Vec<&(&String, &Rec)> = rows.iter().filter(|(_, r)| !r.others.is_empty()).collect();
    for (p, r) in by_others.iter().take(15) {
        println!("- {} · by {} · {} ago", rel(p, &root), r.others.iter().cloned().collect::<Vec<_>>().join(", "), ago(now, r.last));
    }
    if by_others.is_empty() { println!("No edits by other sessions.") }

    // ---- project checks ----
    // A repo's own check runs only once approved as it is; the user's own (<home>/ooda-checks/<project>, for folders
    // that aren't repos, D-038/D-041) always runs.
    let repo_chk = Path::new(&root).join(".chirograph").join("ooda");
    let home_chk = proj.as_ref().and_then(|p| p["name"].as_str()).map(|n| home.join("ooda-checks").join(n));
    let (chk, own) = if repo_chk.is_file() { (Some(repo_chk), false) } else { (home_chk.filter(|p| p.is_file()), true) };
    if let Some(chk) = chk {
        let shown = chk.to_string_lossy().replace(&std::env::var("HOME").unwrap_or_default(), "~");
        println!("\n## Project checks ({shown})");
        let exec = fs::metadata(&chk).map_or(false, |m| m.permissions().mode() & 0o111 != 0);
        if !exec { println!("NOT RUN: not executable.") }
        else if !own && !trusted(&chk) {
            println!("NOT RUN: this repo's check is new or has changed since it was approved, and it is code that came with the repo.");
            println!("Ask the user to read it, then approve it as it is: {} ooda --trust {}",
                     std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "chirograph".into()), chk.display());
        } else {
            let child = Command::new(&chk).current_dir(&root).env("OODA_SINCE_UTC", fmt_utc(anchor)).env("OODA_SINCE_EPOCH", anchor.to_string())
                .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
            match child {
                Err(e) => println!("CHECK FAILED: {e}"),
                Ok(mut c) => {
                    let (mut so, mut se) = (c.stdout.take().unwrap(), c.stderr.take().unwrap());
                    let ro = std::thread::spawn(move || { let mut s = String::new(); let _ = so.read_to_string(&mut s); s });
                    let re_ = std::thread::spawn(move || { let mut s = String::new(); let _ = se.read_to_string(&mut s); s });
                    let start = std::time::Instant::now();
                    let status = loop {
                        match c.try_wait() {
                            Ok(Some(s)) => break Some(s),
                            Ok(None) if start.elapsed() > Duration::from_secs(60) => { let _ = c.kill(); let _ = c.wait(); break None }
                            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                            Err(_) => break None,
                        }
                    };
                    let (out, err) = (ro.join().unwrap_or_default(), re_.join().unwrap_or_default());
                    match status {
                        None => println!("CHECK FAILED: timed out after 60 s. Treat the external state as unknown, not as fine."),
                        Some(s) => {
                            let o = out.trim_end(); println!("{}", if o.is_empty() { "(no output)" } else { o });
                            if !s.success() {
                                let e: String = err.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect();
                                println!("CHECK FAILED: exit {}. {e}", s.code().unwrap_or(-1));
                            }
                        }
                    }
                }
            }
        }
    }

    if let (true, Some(m)) = (mark, marker) {
        if let Some(d) = m.parent() { let _ = fs::create_dir_all(d); }
        let _ = fs::write(&m, json!({"at": fmt_utc(now)}).to_string());
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timestamps_round_trip_and_honour_offsets() {
        for t in [0, 951_782_400, 1_798_547_246, 4_102_444_800] { assert_eq!(parse_ts(&fmt_utc(t)), Some(t)); }
        assert_eq!(parse_ts("2026-12-29T17:30:00+05:30"), parse_ts("2026-12-29T12:00:00Z"));
        assert_eq!(parse_ts("2026-12-29T12:00:00.123456+00:00"), parse_ts("2026-12-29T12:00:00Z"));
        assert_eq!(parse_ts("2026-12-29"), parse_ts("2026-12-29T00:00:00Z"));
        assert_eq!(parse_ts("yesterday"), None);
    }
    #[test]
    fn paths_normalise_like_python() {
        assert_eq!(normpath(Path::new("/a/b/../c/./d")), "/a/c/d");
        assert_eq!(normpath(&Path::new("/repo").join("/abs/file")), "/abs/file");
        assert_eq!(rel("/repo/x/y", "/repo"), "x/y");
    }
}
