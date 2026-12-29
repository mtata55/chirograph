//! The agent-neutral hook (D-020), ported from hooks/chirograph-hook (D-052) with the same behaviour and files:
//!   <home>/events.jsonl              append-only event log
//!   <home>/status/<session_id>.json  current state (atomic replace)
//! Translates one agent's native hook payload through drivers/<name>.json. Never blocks or fails the agent.
use crate::paths;
use crate::py::{basename, dumps_default, present, py_empty, split_ws, strip, take, truthy, type_name};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::sync::LazyLock;

/// canonical type -> (who, reason); session_start / session_end reasons come from the payload
fn state_of(ctype: &str) -> Option<(&'static str, &'static str)> {
    Some(match ctype {
        "prompt" => ("agent", "prompt"), "tool:pre" => ("agent", "tool"), "tool:post" => ("agent", "tool_done"),
        "tool:failed" => ("agent", "tool_failed"), "permission" => ("me", "permission"), "idle" => ("me", "idle"),
        "question" => ("me", "question"), "turn_end" => ("me", "turn_end"), "interrupt" => ("me", "interrupt"),
        _ => return None,
    })
}

// D-014 redaction, in order
static REDACT: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| vec![
    (Regex::new(r#"(?i)bearer\s+[^\s"']+"#).unwrap(), "Bearer [REDACTED]"),
    (Regex::new(r#"(?i)(?P<k>token|apikey|api_key|secret|password|passwd|pwd)(?P<s>"?[ :=]+)(?:"[^"]*"|'[^']*'|[^\s"'&]+)"#).unwrap(),
     "${k}${s}[REDACTED]"),
    (Regex::new(r"(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gh[ousr]_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)").unwrap(),
     "[REDACTED]"),
]);
static SID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-]+$").unwrap());
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9_-]+$").unwrap());
static QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""[^"]*"?|'[^']*'?"#).unwrap());
static ASSIGN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*=").unwrap());
static CHAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&&|\|\||;").unwrap());
static SPECIAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[$`=<>(){}]").unwrap());
static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z]+://").unwrap());
static COMMIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bgit\s+commit\b").unwrap());
static COMMIT_M: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"-m\s+("([^"]+)"|'([^']+)')"#).unwrap());
// `chirograph-open <path>` (the script) or `chirograph open <path>` (the helper, D-052)
static OPEN_CMD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|[\s;&|/])chirograph(?:-open| open)\s").unwrap());
static OPEN_SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"chirograph(?:-open| open)\s+").unwrap());
static NOT_RUN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(grep|rg|ls|cat|sed|head|tail|echo)\b").unwrap());
static FILLER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\s*(y(es|ep|eah)?|ok(ay)?|sure|go( ahead)?|do (it|that)|continue|proceed|thanks?( you)?|ty|cool|great|nice|fine|approved?|lgtm|next)\b[\s.!]*$").unwrap());
// Text that arrives through the prompt hook but isn't the user's: background notices, hand-backs, other sessions.
static INJECTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\s*(<|\[Subagent|From Claude\b|From (a |another )?(session|agent)\b)").unwrap());

/// Dotted path lookup; a list of paths means the first present one wins.
fn get(payload: &Value, path: &Value) -> Value {
    match path {
        Value::Array(ps) => ps.iter().map(|p| get(payload, p)).find(present).unwrap_or(Value::Null),
        Value::String(p) => {
            let mut cur = payload;
            for part in p.split('.') {
                cur = match cur {
                    Value::Array(a) if !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()) =>
                        match part.parse::<usize>().ok().and_then(|i| a.get(i)) { Some(v) => v, None => return Value::Null },
                    Value::Object(o) => match o.get(part) { Some(v) => v, None => return Value::Null },
                    _ => return Value::Null,
                };
            }
            cur.clone()
        }
        _ => Value::Null,
    }
}
fn get_str(payload: &Value, path: &str) -> Value { get(payload, &Value::String(path.into())) }

/// A driver field: a dotted path, a list of paths, or a rule {"path", "regex", "when_tool", "unless_tool", "all"}.
fn field(payload: &Value, spec: &Value, tool: &Value) -> Value {
    let Value::Object(rule) = spec else { return get(payload, spec) };
    let listed = |k: &str| rule.get(k).and_then(Value::as_array).map(|l| l.contains(tool));
    if listed("when_tool") == Some(false) { return Value::Null }
    if listed("unless_tool") == Some(true) { return Value::Null }
    let v = get(payload, rule.get("path").unwrap_or(&Value::Null));
    let Some(rx) = rule.get("regex").and_then(Value::as_str) else { return v };
    let Value::String(text) = &v else { return Value::Null };
    let Ok(re) = Regex::new(&format!("(?m){rx}")) else { return Value::Null };
    let groups = re.captures_len() - 1;
    if rule.get("all").map_or(false, truthy) {
        let mut out: Vec<Value> = vec![];
        for c in re.captures_iter(text) {
            let item = match groups {
                0 => Value::String(c[0].to_string()),
                1 => Value::String(c.get(1).map_or("", |m| m.as_str()).to_string()),
                _ => Value::Array((1..=groups).map(|i| Value::String(c.get(i).map_or("", |m| m.as_str()).to_string())).collect()),
            };
            if !out.contains(&item) { out.push(item) }
        }
        return if out.is_empty() { Value::Null } else { Value::Array(out) };
    }
    match re.captures(text) {
        None => Value::Null,
        Some(c) if groups > 0 => c.get(1).map_or(Value::Null, |m| Value::String(m.as_str().into())),
        Some(c) => Value::String(c[0].to_string()),
    }
}

/// The canonical type of a native event: a string, null, or a rule {"by", "values", "nonempty", "default"}.
fn canonical(driver: &Value, native: &str, payload: &Value) -> Option<String> {
    let rule = driver["hooks"]["events"].get(native)?;
    let Value::Object(r) = rule else { return rule.as_str().map(String::from) };
    let v = get(payload, r.get("by").unwrap_or(&Value::String(String::new())));
    let key = match &v { Value::String(s) => s.clone(), other => dumps_default(other) };
    if let Some(t) = r.get("values").and_then(|vs| vs.get(&key)) { return t.as_str().map(String::from) }
    if let Some(t) = r.get("nonempty") { if !py_empty(&v) { return t.as_str().map(String::from) } }
    r.get("default").and_then(Value::as_str).map(String::from)
}

/// Nearest ancestor (up to 4 levels) whose command name contains one of the driver's process names.
fn agent_pid(names: &[String]) -> Option<i64> {
    let out = std::process::Command::new("/bin/ps").args(["-A", "-o", "pid=,ppid=,comm="]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut table = std::collections::HashMap::new();
    for line in text.lines() {
        let mut parts = line.trim_start().splitn(3, char::is_whitespace);
        let (Some(pid), Some(rest)) = (parts.next(), parts.next()) else { continue };
        let rest_all = format!("{rest} {}", parts.next().unwrap_or(""));
        let mut r = rest_all.trim_start().splitn(2, char::is_whitespace);
        let (Some(ppid), Some(comm)) = (r.next(), r.next()) else { continue };
        if let (Ok(p), Ok(pp)) = (pid.parse::<i64>(), ppid.parse::<i64>()) { table.insert(p, (pp, comm.trim_start().to_string())); }
    }
    let mut p = unsafe { libc::getppid() } as i64;
    for _ in 0..4 {
        if p <= 1 { break }
        let Some((ppid, comm)) = table.get(&p) else { break };
        if names.iter().any(|n| comm.contains(n.as_str())) { return Some(p) }
        p = *ppid;
    }
    None
}

fn pid_alive(v: &Value) -> bool {
    let Some(pid) = v.as_i64().or_else(|| v.as_bool().map(i64::from)) else { return false };
    if pid <= 1 { return false }
    if unsafe { libc::kill(pid as i32, 0) } == 0 { return true }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// What a stopped session waits on: the tool and its target, plus the agent's own words if it gave any.
fn waiting_on(s: &Map<String, Value>, detail: &Map<String, Value>, prev: &Map<String, Value>, cwd: &Value) -> Value {
    let reason = s.get("reason").and_then(Value::as_str);
    if s.get("who").and_then(Value::as_str) != Some("me") || !matches!(reason, Some("permission" | "question")) { return Value::Null }
    let d = |k: &str| detail.get(k).cloned().unwrap_or(Value::Null);
    let mut target = ["path", "command", "url"].iter().map(|k| d(k)).find(truthy).unwrap_or_else(|| d("query"));
    if let Value::Array(a) = &target { target = a.first().cloned().unwrap_or(Value::Null) }
    if let (Value::String(t), Value::String(c)) = (&target, cwd) {
        let base = format!("{}/", c.trim_end_matches('/'));
        if t.starts_with(&base) { target = Value::String(t[base.len()..].to_string()) }
    }
    let mut w = Map::new();
    for (k, v) in [("tool", d("tool")), ("target", match &target { Value::String(t) => Value::String(take(t, 160)), _ => Value::Null }), ("message", d("message"))] {
        if present(&v) { w.insert(k.into(), v); }
    }
    let old = if prev.get("who").and_then(Value::as_str) == Some("me") && prev.get("reason") == s.get("reason") {
        prev.get("wait").cloned().unwrap_or(Value::Null)
    } else { Value::Null };
    if let Value::Object(o) = &old {
        if o.get("tool").map_or(false, truthy) && !w.get("tool").map_or(false, truthy) { return old }
    }
    if w.is_empty() { old } else { Value::Object(w) }
}

fn shape(v: &Value) -> Value {
    match v {
        Value::Object(o) => Value::Object(o.iter().take(20).map(|(k, x)| (k.clone(), shape(x))).collect()),
        Value::Array(a) => Value::Array(a.first().map(shape).into_iter().collect()),
        other => Value::String(type_name(other).into()),
    }
}

pub fn run(args: &[String]) {
    let name = args.iter().position(|a| a == "--driver").and_then(|i| args.get(i + 1)).cloned().unwrap_or_else(|| "claude".into());
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    deliver(&name, &input);
}

/// One native payload from agent `name`, as its hook would get it on stdin. Also used by the status line (D-054).
pub fn deliver(name: &str, input: &str) {
    unsafe { libc::umask(0o077) };
    // Chirograph's own headless runs (the turn summariser, D-049) are not sessions: record nothing.
    if std::env::var_os("CHIROGRAPH_SUMMARY").map_or(false, |v| !v.is_empty()) { return }
    if !NAME.is_match(name) { return }
    let Some(ddir) = paths::drivers() else { return };
    let Ok(text) = fs::read_to_string(ddir.join(format!("{name}.json"))) else { return };
    let Ok(driver) = serde_json::from_str::<Value>(&text) else { return };
    // Some agents also run other agents' hooks: when another driver's `hooks.hook_env` is set, that agent is the
    // one running and its own hook records the event, so this one stays quiet.
    let mut others: Vec<_> = fs::read_dir(&ddir).map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default();
    others.sort();
    for f in others.iter().filter(|f| f.ends_with(".json") && **f != format!("{name}.json")) {
        let Ok(t) = fs::read_to_string(ddir.join(f)) else { continue };
        let Ok(d) = serde_json::from_str::<Value>(&t) else { continue };
        if let Some(env) = d["hooks"]["hook_env"].as_str().filter(|e| !e.is_empty()) {
            if std::env::var_os(env).map_or(false, |v| !v.is_empty()) { return }
        }
    }
    let home = paths::home();
    let _ = fs::create_dir_all(home.join("status"));
    let Ok(payload) = serde_json::from_str::<Value>(if input.is_empty() { "{}" } else { input }) else { return };
    if !payload.is_object() { return }
    let now = now_utc();

    let fields = &driver["hooks"]["fields"];
    let Value::Object(fields) = fields else { return };
    let tool_name = get(&payload, fields.get("tool").unwrap_or(&json!("tool_name")));
    let f = |k: &str| fields.get(k).map_or(Value::Null, |spec| field(&payload, spec, &tool_name));
    let event_field = driver["hooks"]["event_field"].as_str().unwrap_or("hook_event_name");
    let native = match get_str(&payload, event_field) { v if truthy(&v) => match v { Value::String(s) => s, o => o.to_string() }, _ => "unknown".into() };
    let ctype = canonical(&driver, &native, &payload);

    let state: Value = match ctype.as_deref() {
        Some("session_start") => {
            let src = f("source");
            let src = if present(&src) { match src { Value::String(s) => s, _ => return } } else { "?".into() };
            json!({"who": "me", "reason": format!("start:{src}")})
        }
        Some("session_end") => { let r = f("reason"); json!({"who": "ended", "reason": if present(&r) { r } else { json!("end") }}) }
        Some(t) => match state_of(t) { Some((w, r)) => json!({"who": w, "reason": r}), None => Value::Null },
        None => Value::Null,
    };

    let excerpt = |k: &str, limit: usize| -> Value {
        let Value::String(mut v) = f(k) else { return Value::Null };
        for (rx, rep) in REDACT.iter() { v = rx.replace_all(&v, *rep).into_owned(); }
        Value::String(take(&v, limit))
    };
    let path = f("path");
    let paths = if path.is_array() { path.clone() } else { Value::Null };
    let path_v = if truthy(&paths) { paths[0].clone() } else { path.clone() };
    let mut detail = Map::new();
    for (k, v) in [
        ("notification_type", f("notification_type")), ("message", excerpt("message", 160)), ("tool", f("tool")),
        ("path", path_v), ("paths", paths), ("url", excerpt("url", 200)), ("command", excerpt("command", 200)), ("query", excerpt("query", 200)),
        ("prompt", excerpt("prompt", 120)), ("source", f("source")), ("reason", f("reason")),
        ("stop_hook_active", f("stop_hook_active")), ("transcript_path", f("transcript_path")),
    ] { detail.insert(k.into(), v); }
    let tool = detail["tool"].clone();
    if !tool.is_null() {
        let kinds = &driver["tool_kinds"];
        let has = |k: &str| kinds[k].as_array().map_or(false, |l| l.contains(&tool));
        detail.insert("op".into(), if has("edit") { json!("edit") } else if has("read") { json!("read") } else { Value::Null });
    }
    // A tool the driver can't describe: log the SHAPE of its input (names and types, never values), D-028.
    let ti = get(&payload, fields.get("tool_input").unwrap_or(&json!("tool_input")));
    if !tool.is_null() && ti.is_object() && !["command", "path", "url", "query"].iter().any(|k| detail.get(*k).map_or(false, truthy)) {
        detail.insert("input_shape".into(), shape(&ti));
    }
    detail.retain(|_, v| !v.is_null());
    let sid = f("session_id");
    let cwd = f("cwd");
    let event = json!({"ts": now, "session_id": sid, "event": native, "cwd": cwd, "state": state, "detail": detail,
                       "agent": name, "type": ctype});
    let valid = sid.as_str().map_or(false, |s| SID.is_match(s));
    let lock_name = format!("{}.lock", if valid { sid.as_str().unwrap() } else { "_unknown" });
    {
        // Serialize the log append and the whole read/modify/replace of this session's status.
        let Ok(guard) = OpenOptions::new().create(true).append(true).open(home.join("status").join(lock_name)) else { return };
        unsafe { libc::flock(guard.as_raw_fd(), libc::LOCK_EX) };
        if let Ok(mut fh) = OpenOptions::new().create(true).append(true).open(home.join("events.jsonl")) {
            unsafe { libc::flock(fh.as_raw_fd(), libc::LOCK_EX) };
            let _ = fh.write_all(format!("{}\n", serde_json::to_string(&event).unwrap_or_default()).as_bytes());
        }
        if valid { update_status(&driver, &event, &home); }
    }

    // At each turn end, summarise the session in the background (D-049), if this install has the summariser and a
    // Python to run it. A Mac without developer tools has neither, and must never see their install prompt.
    if ctype.as_deref() == Some("turn_end") && valid && driver.get("headless").map_or(false, truthy)
        && std::env::var_os("CHIROGRAPH_NO_SUMMARY").is_none() {
        if let (Some(script), true) = (paths::summariser(), developer_tools()) {
            use std::os::unix::process::CommandExt;
            let _ = std::process::Command::new("/usr/bin/python3").arg("-I").arg(script).arg(sid.as_str().unwrap()).arg("--quiet")
                .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                .process_group(0).spawn();
        }
    }

    // SessionStart context (documented hook stdout); a driver whose agent wants JSON names a template.
    let mut context: Vec<String> = vec![];
    if ctype.as_deref() == Some("session_start") && std::env::var("TERM_PROGRAM").as_deref() == Ok("Chirograph") {
        let me = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|_| "chirograph".into());
        context.push(format!("This session runs inside Chirograph, a desktop app that shows this terminal beside a file viewer. \
When the user asks you to open, show or pull up a file for them to read (a memo, a plan, a doc), run: \
{me} open <path> . It opens the file in the viewer next to this session. Don't use `open` or `code` for that unless the user asks for VS Code or another app. \
When the user must run a command themselves (a login, sudo, anything you can't or shouldn't run), run: \
{me} run '<one-line command>' . It types the command into a terminal beside this session without running it; the user checks it and presses Enter. Also say in your reply what it does. \
When the user asks you to open a webpage or localhost preview for them, run: \
{me} browse <url> . It opens the page in Chrome docked beside Chirograph."));
    }
    // Agents that can't @import STATE.md get it here (D-021). The repository root is found without git.
    if ctype.as_deref() == Some("session_start") && !driver.get("imports").map_or(true, truthy) {
        if let Value::String(c) = &event["cwd"] {
            let root = repo_root(Path::new(c)).unwrap_or_else(|| Path::new(c).to_path_buf());
            if let Ok(st) = fs::read_to_string(root.join("STATE.md")) {
                context.push(format!("Current project state (STATE.md):\n{}", take(&st, 6000)));
            }
        }
    }
    if !context.is_empty() {
        let text = context.join("\n\n");
        match driver["hooks"].get("context_json") {
            None | Some(Value::Null) => println!("{text}"),
            Some(t) => println!("{}", serde_json::to_string(&fill(t, &text)).unwrap_or_default()),
        }
    }
}

fn fill(v: &Value, text: &str) -> Value {
    match v {
        Value::String(s) if s == "{text}" => Value::String(text.into()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), fill(x, text))).collect()),
        Value::Array(a) => Value::Array(a.iter().map(|x| fill(x, text)).collect()),
        other => other.clone(),
    }
}

/// The repository root: the nearest folder at or above `dir` holding `.git` (a folder, or a worktree's file).
fn repo_root(dir: &Path) -> Option<std::path::PathBuf> {
    dir.ancestors().find(|d| d.join(".git").exists()).map(Path::to_path_buf)
}

/// Whether macOS's developer tools are installed, so /usr/bin/python3 runs instead of prompting to install them.
fn developer_tools() -> bool {
    std::process::Command::new("/usr/bin/xcode-select").arg("-p").stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null()).status().map_or(false, |s| s.success())
}

pub fn now_utc() -> String {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    let (days, rem) = (t.div_euclid(86400), t.rem_euclid(86400));
    let (h, m, s) = (rem / 3600, rem % 3600 / 60, rem % 60);
    let z = days + 719468; let era = z.div_euclid(146097); let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153; let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 }; let y = yoe + era * 400 + if mo <= 2 { 1 } else { 0 };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

/// A short, agent-neutral phrase for a tool call ("Edited main.js", "Running npm test"), from logged fields only.
fn describe(detail: &Map<String, Value>, past: bool) -> Option<String> {
    let s = |k: &str| detail.get(k).and_then(Value::as_str);
    let (op, path, cmd, url, query, tool) = (s("op"), s("path"), s("command"), s("url"), s("query"), s("tool"));
    let base = path.filter(|p| !p.is_empty()).map(|p| basename(p.trim_end_matches('/')).to_string());
    let base = base.filter(|b| !b.is_empty());
    let pick = |a: &'static str, b: &'static str| if past { a } else { b };
    if let (Some("edit"), Some(b)) = (op, &base) { return Some(format!("{}{b}", pick("Edited ", "Editing "))) }
    if let (Some("read"), Some(b)) = (op, &base) { return Some(format!("{}{b}", pick("Read ", "Reading "))) }
    if let Some(cmd) = cmd.filter(|c| !strip(c).is_empty()) {
        let first = strip(cmd).split('\n').next().unwrap_or("");
        let line = QUOTED.replace_all(first, " ").into_owned();
        const SETUP: [&str; 10] = ["cd", "export", "exit", "set", "source", ".", "true", ":", "pushd", "popd"];
        const WRAP: [&str; 7] = ["sudo", "command", "env", "time", "nohup", "exec", "builtin"];
        let words = |segment: &str| -> Vec<String> {
            let mut toks: Vec<String> = split_ws(segment.split('|').next().unwrap_or("")).into_iter()
                .filter(|t| !ASSIGN.is_match(t)).map(String::from).collect();
            while !toks.is_empty() && (WRAP.contains(&toks[0].as_str()) || (toks[0].starts_with('-') && toks.len() > 1)) { toks.remove(0); }
            toks
        };
        let steps: Vec<Vec<String>> = CHAIN.split(&line).map(words).filter(|w| !w.is_empty()).collect();
        if steps.is_empty() { return None }
        let real: Vec<&Vec<String>> = steps.iter().filter(|w| !SETUP.contains(&basename(&w[0]))).collect();
        let toks = real.last().copied().unwrap_or_else(|| steps.last().unwrap());
        let plain: Vec<&String> = toks[1..].iter().filter(|t| !t.starts_with('-') && !SPECIAL.is_match(t)).collect();
        let mut arg = plain.first().map(|s| s.to_string()).unwrap_or_default();
        if SCHEME.is_match(&arg) { arg = SCHEME.replace(&arg, "").split('/').next().unwrap_or("").to_string() }
        else if arg.contains('/') { let b = basename(arg.trim_end_matches('/')); if !b.is_empty() { arg = b.to_string() } }
        let label = format!("{}{}", basename(&toks[0]), if arg.is_empty() { String::new() } else { format!(" {arg}") });
        return Some(format!("{}{}", pick("Ran ", "Running "), take(&label, 40)));
    }
    if let Some(u) = url.filter(|u| !u.is_empty()) {
        let host = take(SCHEME.replace(u, "").split('/').next().unwrap_or(""), 40);
        return Some(format!("{}{host}", pick("Fetched ", "Fetching ")));
    }
    if let Some(q) = query.filter(|q| !strip(q).is_empty()) { return Some(format!("{}{}", pick("Searched ", "Searching "), take(strip(q), 30))) }
    if let Some(b) = &base { return Some(format!("{}{b}", pick("Used ", "Using "))) }
    if let Some(t) = tool.filter(|t| !t.is_empty()) {
        let t = if t.starts_with("mcp__") { t.rsplit("__").next().unwrap_or(t) } else { t };
        return Some(format!("{}{}", pick("Used ", "Using "), take(&t.replace('_', " "), 30)));
    }
    None
}

/// Accumulate what a turn produced, from the facts each tool call carries (D-047).
fn turn_note(turn: Value, ctype: &str, detail: &Map<String, Value>) -> Value {
    if ctype != "tool:post" && ctype != "tool:failed" { return turn }
    let mut t = match turn { Value::Object(o) => o, _ => Map::new() };
    let s = |k: &str| detail.get(k).and_then(Value::as_str);
    let (op, path, cmd, url, query) = (s("op"), s("path"), s("command"), s("url"), s("query"));
    let base = path.filter(|p| !p.is_empty()).map(|p| basename(p.trim_end_matches('/')).to_string()).filter(|b| !b.is_empty());
    let count = |t: &mut Map<String, Value>, k: &str| { let n = t.get(k).and_then(Value::as_i64).unwrap_or(0); t.insert(k.into(), json!(n + 1)); };
    if op == Some("edit") && base.is_some() {
        let b = json!(base.clone().unwrap());
        let mut edits = t.get("edits").filter(|e| truthy(e)).and_then(Value::as_array).cloned().unwrap_or_default();
        if !edits.contains(&b) { edits.push(b) }
        t.insert("edits".into(), Value::Array(edits));
    } else if op == Some("read") { count(&mut t, "reads") }
    if let Some(cmd) = cmd.filter(|c| !strip(c).is_empty()) {
        let stripped = strip(cmd);
        let (first, rest) = stripped.split_once('\n').unwrap_or((stripped, ""));
        if COMMIT.is_match(first) && ctype == "tool:post" {
            let subj = match COMMIT_M.captures(first) {
                Some(c) => c.get(2).or_else(|| c.get(3)).map(|m| m.as_str().to_string()),
                None if (first.contains("-F -") || first.contains("<<")) && !strip(rest).is_empty() => strip(rest).lines().next().map(String::from),
                None => None,
            };
            if let Some(subj) = subj.filter(|s| !s.is_empty()) { t.insert("commit".into(), json!(take(strip(&subj), 70))); }
        } else if OPEN_CMD.is_match(first) && !NOT_RUN.is_match(first) {
            let after = OPEN_SPLIT.splitn(first, 2).nth(1).unwrap_or("");
            if let Some(arg) = split_ws(after).first() {
                t.insert("shown".into(), json!(basename(arg.trim_matches(|c| c == '"' || c == '\'').trim_end_matches('/'))));
            }
        } else { count(&mut t, "runs") }
    }
    // a web search, not an agent looking up its own tools ("select:..." is Claude's tool search)
    if let Some(q) = query.filter(|q| !strip(q).is_empty() && !q.starts_with("select:")) {
        if s("tool") != Some("ToolSearch") {
            let tool = s("tool").unwrap_or("").to_lowercase();
            let v = if tool.contains("gmail") || tool.rsplit("__").next().unwrap_or("").contains("mail") { json!("Gmail") } else { json!(take(strip(q), 40)) };
            t.entry("search").or_insert(v);
        }
    }
    if let Some(u) = url.filter(|u| !u.is_empty()) {
        t.entry("fetch").or_insert(json!(take(SCHEME.replace(u, "").split('/').next().unwrap_or(""), 40)));
    }
    if ctype == "tool:failed" { count(&mut t, "failed") }
    Value::Object(t)
}

/// The user's own words that say what the work was about: not "go ahead", not an injected message.
fn substantive(prompt: &Value) -> bool {
    let Value::String(p) = prompt else { return false };
    split_ws(p).len() >= 4 && !FILLER.is_match(p) && !INJECTED.is_match(p)
}

/// One line for the rail: what the turn produced, most consequential first (D-048).
fn turn_summary(t: &Value, asked: &Value) -> Option<String> {
    let empty = Map::new();
    let t = t.as_object().unwrap_or(&empty);
    let s = |k: &str| t.get(k).filter(|v| truthy(v)).and_then(Value::as_str);
    let edits: Vec<String> = t.get("edits").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    let files = edits.iter().take(3).cloned().collect::<Vec<_>>().join(", ") + &if edits.len() > 3 { format!(" +{}", edits.len() - 3) } else { String::new() };
    if let Some(c) = s("commit") { return Some(format!("Committed: {c}")) }
    if !edits.is_empty() { return Some(format!("Edited {files}{}", s("shown").map_or(String::new(), |x| format!(" · showed you {x}")))) }
    if let Some(x) = s("shown") { return Some(format!("Showed you {x}")) }
    if let Some(a) = asked.as_str().filter(|a| !a.is_empty()) { return Some(format!("You: {}", take(&split_ws(a).join(" "), 90))) }
    if s("search") == Some("Gmail") { return Some("Searched Gmail".into()) }
    if let Some(x) = s("search") { return Some(format!("Researched: {x}")) }
    if let Some(x) = s("fetch") { return Some(format!("Read {x}")) }
    None
}

fn update_status(driver: &Value, event: &Value, home: &Path) {
    let sid = event["session_id"].as_str().unwrap_or_default();
    let (state, detail) = (&event["state"], event["detail"].as_object().cloned().unwrap_or_default());
    let (now, name, native) = (event["ts"].clone(), event["agent"].clone(), event["event"].clone());
    let ctype = event["type"].as_str().unwrap_or("");
    let path = home.join("status").join(format!("{sid}.json"));
    let prev: Map<String, Value> = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let p = |k: &str| prev.get(k).cloned().unwrap_or(Value::Null);
    let d = |k: &str| detail.get(k).cloned().unwrap_or(Value::Null);
    let has_pid = driver["capabilities"].as_array().map_or(false, |c| c.contains(&json!("pid")));
    let mut cpid = None;
    if has_pid && (ctype == "session_start" || !pid_alive(&p("pid"))) {
        let names: Vec<String> = driver["process_names"].as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_else(|| vec![name.as_str().unwrap_or("").to_string()]);
        cpid = agent_pid(&names);
    }
    let s: Map<String, Value> = match state { Value::Object(o) => o.clone(), _ => [("who".to_string(), p("who")), ("reason".to_string(), p("reason"))].into_iter().collect() };
    let cwd = if present(&event["cwd"]) { event["cwd"].clone() } else { p("cwd") };
    let mut status = Map::new();
    status.insert("session_id".into(), json!(sid));
    status.insert("cwd".into(), cwd.clone());
    status.insert("pid".into(), if has_pid { cpid.map_or_else(|| p("pid"), |x| json!(x)) } else { Value::Null });
    status.insert("title".into(), if present(&p("title")) { p("title") } else { d("prompt") });
    status.insert("last_prompt".into(), if present(&d("prompt")) { d("prompt") } else { p("last_prompt") });
    status.insert("last_prompt_at".into(), if ctype == "prompt" { now.clone() } else { p("last_prompt_at") });
    status.insert("who".into(), s.get("who").cloned().unwrap_or(Value::Null));
    status.insert("reason".into(), s.get("reason").cloned().unwrap_or(Value::Null));
    let changed = state.is_object() && p("who") != s.get("who").cloned().unwrap_or(Value::Null);
    status.insert("since".into(), if changed { now.clone() } else if present(&p("since")) { p("since") } else { now.clone() });
    status.insert("started_at".into(), if ctype == "session_start" { now.clone() } else { p("started_at") });
    status.insert("last_event".into(), native);
    status.insert("last_event_at".into(), now);
    status.insert("transcript_path".into(), if present(&d("transcript_path")) { d("transcript_path") } else { p("transcript_path") });
    status.insert("agent".into(), name);
    status.insert("wait".into(), waiting_on(&s, &detail, &prev, &cwd));
    // What the session is doing now and did last, for the rail (D-046).
    let (mut doing, mut last, mut turn) = (p("doing"), p("last_action"), p("turn"));
    let asked = if ctype == "prompt" && substantive(&d("prompt")) { d("prompt") } else { p("asked") };
    if ctype == "prompt" { turn = Value::Null }
    turn = turn_note(turn, ctype, &detail);
    let opt = |o: Option<String>| o.map_or(Value::Null, Value::String);
    match ctype {
        "prompt" => { doing = Value::Null; last = Value::Null; }
        "tool:pre" => { if let Some(x) = describe(&detail, false) { doing = json!(x) } }
        "tool:post" | "tool:failed" => {
            if let Some(x) = describe(&detail, true) { last = json!(if ctype == "tool:failed" { format!("Failed: {x}") } else { x }) }
            doing = Value::Null;
            if let Some(x) = turn_summary(&turn, &Value::Null) { last = json!(x) }
        }
        "turn_end" | "interrupt" | "session_end" => {
            doing = Value::Null;
            if ctype == "turn_end" { last = opt(turn_summary(&turn, &asked)).as_str().map_or(json!("Replied"), |x| json!(x)) }
            if ctype == "interrupt" { last = json!("Interrupted") }
        }
        _ => {}
    }
    status.insert("doing".into(), doing);
    status.insert("last_action".into(), last);
    status.insert("turn".into(), turn);
    status.insert("asked".into(), asked);
    // The turn summariser's fields (D-049) outlive the event: the app checks a summary against `since` itself, and the
    // next summary keeps the previous topic unless the work has moved on.
    for k in ["topic", "summary", "next", "summary_for", "summary_at", "summary_by"] {
        if let Some(v) = prev.get(k) { status.insert(k.into(), v.clone()); }
    }
    // One temporary file per process: two hooks can fire at the same instant.
    let tmp = home.join("status").join(format!("{sid}.json.{}.tmp", std::process::id()));
    if let Ok(mut fh) = File::create(&tmp) {
        if fh.write_all(serde_json::to_string(&Value::Object(status)).unwrap_or_default().as_bytes()).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}
