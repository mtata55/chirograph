//! `chirograph open <file>` and `chirograph run <command>` (D-026, D-034): ports of chirograph-open, chirograph-run
//! and request.sh. A request goes to the app's private drop folder in /tmp (an agent sandbox may block
//! ~/.chirograph and `ps`); the sender is named by its ancestor pids, plus its session id when `ps` is refused.
//! Each reports what really happened: the app answers, and without an answer the helper says so.
use crate::paths;
use serde_json::{json, Map, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn drop_dir() -> PathBuf {
    match std::env::var("CHIROGRAPH_DROP") {
        Ok(d) if !d.is_empty() => PathBuf::from(d),
        _ => PathBuf::from(format!("/tmp/chirograph-{}", unsafe { libc::getuid() })),
    }
}

fn token() -> String {
    let mut bytes = [0u8; 64];
    if let Ok(mut f) = fs::File::open("/dev/urandom") { let _ = std::io::Read::read_exact(&mut f, &mut bytes); }
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    bytes.iter().filter(|b| (**b as usize) < 248).take(16).map(|b| A[*b as usize % 62] as char).collect()
}

fn parent_of(pid: i64) -> Option<i64> {
    let out = std::process::Command::new("/bin/ps").args(["-o", "ppid=", "-p", &pid.to_string()]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

fn send(kind: &str, mut body: Map<String, Value>) -> Result<(), ()> {
    let dir = drop_dir();
    {
        use std::os::unix::fs::DirBuilderExt;
        let _ = fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir);
    }
    // /tmp is shared: use the folder only if it's really ours.
    use std::os::unix::fs::MetadataExt;
    let md = fs::symlink_metadata(&dir).map_err(|_| ())?;
    if !md.is_dir() || md.uid() != unsafe { libc::getuid() } {
        eprintln!("refused: {} isn't owned by you", dir.display());
        return Err(());
    }
    let mut pids = vec![unsafe { libc::getppid() } as i64];
    let mut p = pids[0];
    for _ in 0..8 {
        match parent_of(p) { Some(pp) if pp > 1 => { pids.push(pp); p = pp; } _ => break }
    }
    let mut sids = vec![];
    if let Some(ddir) = paths::drivers() {
        let mut files: Vec<_> = fs::read_dir(ddir).map(|r| r.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        files.sort();
        for f in files.iter().filter(|f| f.extension().map_or(false, |e| e == "json")) {
            let Some(var) = fs::read_to_string(f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .and_then(|d| d["session_env"].as_str().map(String::from)) else { continue };
            if let Ok(v) = std::env::var(&var) {
                if (1..=80).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') { sids.push(json!(v)) }
            }
        }
    }
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| ())?.as_millis() as u64;
    body.insert("pids".into(), json!(pids));
    body.insert("sids".into(), Value::Array(sids));
    body.insert("ts".into(), json!(ts));
    let name = format!("{kind}-{ts}-{}", &token()[..8]);
    let tmp = dir.join(&name);
    let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp).map_err(|_| ())?;
    f.write_all(serde_json::to_string(&Value::Object(body)).map_err(|_| ())?.as_bytes()).map_err(|_| ())?;
    fs::rename(&tmp, dir.join(format!("{name}.json"))).map_err(|_| ())
}

/// The app's answer to a request, if one came within `secs`.
fn await_answer(token: &str, secs: u64) -> Option<Value> {
    let f = drop_dir().join(format!("reply-{token}.json"));
    for _ in 0..secs * 10 {
        if f.is_file() {
            let v = fs::read_to_string(&f).ok().and_then(|t| serde_json::from_str(&t).ok());
            let _ = fs::remove_file(&f);
            return v;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    None
}

fn projects() -> Option<Vec<Value>> {
    let f = paths::home().join("projects.json");
    serde_json::from_str::<Value>(&fs::read_to_string(f).ok()?).ok()?.as_array().cloned()
}

/// The longest project folder (a project's `path` or `also`) containing `f`, as the app's locate() decides.
fn root_of(projects: &[Value], f: &str) -> Option<String> {
    projects.iter()
        .flat_map(|p| std::iter::once(&p["path"]).chain(p["also"].as_array().into_iter().flatten()))
        .filter_map(Value::as_str)
        .filter(|r| f == *r || f.starts_with(&format!("{r}/")))
        .max_by_key(|r| r.len()).map(String::from)
}

fn cwd_of(pid: i64) -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/lsof").args(["-a", "-d", "cwd", "-p", &pid.to_string(), "-Fn"]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).lines().find_map(|l| l.strip_prefix('n').map(String::from))
}

pub fn open(args: &[String]) -> i32 {
    let Some(arg) = args.first() else { eprintln!("usage: chirograph open <file>"); return 2 };
    let given = Path::new(arg);
    let dir = given.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let Some(f) = dir.canonicalize().ok().zip(given.file_name()).map(|(d, n)| d.join(n)).filter(|f| f.is_file()) else {
        eprintln!("no such file: {arg}"); return 1
    };
    let mut f = f.to_string_lossy().to_string();
    // The viewer shows only files inside a project folder. A file outside them is copied into the calling session's
    // project, under .chirograph/, and the copy is shown: where an agent wrote a file never decides whether the
    // user can see it.
    if let Some(list) = projects() {
        if root_of(&list, &f).is_none() {
            let here = std::env::current_dir().ok().and_then(|d| d.canonicalize().ok()).map(|d| d.to_string_lossy().to_string());
            let mut proj = here.and_then(|h| root_of(&list, &h));
            let mut p = unsafe { libc::getppid() } as i64;
            for _ in 0..6 {
                if proj.is_some() || p <= 1 { break }
                proj = cwd_of(p).and_then(|c| root_of(&list, &c));
                p = parent_of(p).unwrap_or(0);
            }
            let Some(proj) = proj else {
                eprintln!("Not shown: {f} is outside Chirograph's project folders, and so is the session that asked. Give the user the path.");
                return 3;
            };
            if fs::metadata(&f).map_or(true, |m| m.len() > 20 << 20) { eprintln!("Not shown: {f} is over 20 MB. Give the user the path."); return 3 }
            let dir = Path::new(&proj).join(".chirograph");
            if !dir.is_dir() && fs::create_dir_all(&dir).is_ok() { let _ = fs::write(dir.join(".gitignore"), "*\n"); }   // never reaches git
            let name = Path::new(&f).file_name().unwrap().to_string_lossy().to_string();
            let (stem, ext) = match name.rsplit_once('.') { Some((s, e)) => (s.to_string(), format!(".{e}")), None => (name.clone(), String::new()) };
            let original = fs::read(&f).unwrap_or_default();
            let mut copy = dir.join(&name);
            let mut n = 2;
            while copy.exists() && fs::read(&copy).ok().as_deref() != Some(&original[..]) { copy = dir.join(format!("{stem}-{n}{ext}")); n += 1; }
            if fs::write(&copy, &original).is_err() { eprintln!("Not shown: couldn't copy {f} into {}. Give the user the path.", dir.display()); return 3 }
            println!("Copied into the project so the viewer can read it: {}", copy.display());
            f = copy.to_string_lossy().to_string();
        }
    }
    let tok = token();
    let mut body = Map::new();
    body.insert("path".into(), json!(f));
    body.insert("reply".into(), json!(tok));
    if send("open-request", body).is_err() { eprintln!("failed: the request didn't reach Chirograph. Give the user the path instead."); return 4 }
    let Some(reply) = await_answer(&tok, 3) else {
        println!("Sent, but Chirograph didn't confirm within 3 s: it may not be running, or it predates confirmations and needs a relaunch.");
        println!("Don't tell the user it's on screen. Give them the path: {f}");
        return 0;
    };
    match reply["where"].as_str().unwrap_or("refused") {
        "beside" => { println!("Shown in Chirograph beside this session: {f}"); 0 }
        "tab" => { println!("Shown in Chirograph's viewer, in the {} tab (this session isn't one of its panes): {f}", reply["project"].as_str().unwrap_or("current")); 0 }
        _ => { eprintln!("Not shown: Chirograph refused it ({}). Give the user the path: {f}", reply["reason"].as_str().unwrap_or("no reason given")); 3 }
    }
}

/// `chirograph browse <url>`: open a web page in Chrome docked beside Chirograph (port of chirograph-browse).
/// Only http:// and https://, checked here before anything is sent; the app checks again.
pub fn browse(args: &[String]) -> i32 {
    let Some(url) = args.first().filter(|u| !u.is_empty()) else { eprintln!("usage: chirograph browse <http(s)://url>"); return 2 };
    if url.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}') { eprintln!("refused: URL contains control characters."); return 2 }
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        eprintln!("refused: only http:// and https:// URLs can open in the docked browser."); return 2
    }
    let tok = token();
    let mut body = Map::new();
    body.insert("url".into(), json!(url));
    body.insert("reply".into(), json!(tok));
    if send("browse-request", body).is_err() { eprintln!("failed: the request didn't reach Chirograph. Give the user the URL instead: {url}"); return 4 }
    let Some(reply) = await_answer(&tok, 6) else {
        println!("Sent, but Chirograph didn't confirm within 6 s: it may not be running, or needs a relaunch.");
        println!("Don't tell the user it's open. Give them the URL: {url}");
        return 0;
    };
    match reply["where"].as_str().unwrap_or("refused") {
        "docked" => { println!("Opened in Chrome docked beside Chirograph: {url}"); 0 }
        _ => { eprintln!("Not opened: Chirograph refused it ({}). Give the user the URL: {url}", reply["reason"].as_str().unwrap_or("no reason given")); 3 }
    }
}

pub fn run(args: &[String]) -> i32 {
    if std::env::var("TERM_PROGRAM").as_deref() != Ok("Chirograph") { eprintln!("not running inside Chirograph: show the user the command instead"); return 3 }
    let cmd = args.join(" ");
    if cmd.is_empty() { eprintln!("usage: chirograph run <command>"); return 2 }
    // One line, no control characters: a newline would run it, an escape sequence could do anything.
    if cmd.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}') {
        eprintln!("refused: the command contains a newline or control character. Send a single line."); return 2
    }
    let tok = token();
    let mut body = Map::new();
    body.insert("cmd".into(), json!(cmd));
    body.insert("cwd".into(), json!(std::env::current_dir().ok().and_then(|d| d.canonicalize().ok()).map(|d| d.to_string_lossy().to_string()).unwrap_or_default()));
    body.insert("reply".into(), json!(tok));
    if send("run-request", body).is_err() { eprintln!("failed: the request didn't reach Chirograph. Show the user the command instead."); return 4 }
    // The app answers once the command is typed (it waits up to 5 s for the new terminal's prompt) or refused.
    let Some(reply) = await_answer(&tok, 10) else {
        println!("Sent, but Chirograph didn't confirm within 10 s: it may not be running, or it predates confirmations and needs a relaunch.");
        println!("Don't tell the user it's typed anywhere. Show them the command to run themselves: {cmd}");
        return 0;
    };
    match reply["where"].as_str().unwrap_or("refused") {
        "beside" => { println!("Typed into a terminal beside this session in Chirograph, not run. Tell the user to check it and press Enter there."); 0 }
        "tab" => { println!("Typed into a terminal in Chirograph's {} tab (this session isn't one of its panes), not run. Tell the user where, and to check it and press Enter.", reply["project"].as_str().unwrap_or("current")); 0 }
        _ => { eprintln!("Not typed: Chirograph refused it ({}). Show the user the command instead: {cmd}", reply["reason"].as_str().unwrap_or("no reason given")); 3 }
    }
}
