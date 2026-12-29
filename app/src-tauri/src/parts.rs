//! The parts the app ships (D-052, D-058), installed into the Chirograph home on every launch so agents can run them
//! from a path that doesn't move when the app does: <home>/bin/chirograph (the helper), <home>/drivers and
//! <home>/commands. Then the helper writes each installed agent's hook configuration from the drivers
//! (`chirograph install --write`: only Chirograph's own entries, each changed file backed up). Idempotent: nothing is
//! rewritten that hasn't changed. Output goes to <home>/install.log.
use std::fs;
use std::path::{Path, PathBuf};

fn exe_dir() -> Option<PathBuf> { std::env::current_exe().ok()?.canonicalize().ok()?.parent().map(Path::to_path_buf) }

/// A folder the app ships: in a built app, Contents/Resources/<name>; in a dev build, the source tree's, so edits
/// to drivers take effect at the next launch without a rebuild.
pub(crate) fn shipped(name: &str) -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(name);
    if cfg!(debug_assertions) && source.is_dir() { return source }
    exe_dir().map(|d| d.join("../Resources").join(name)).filter(|p| p.is_dir()).unwrap_or(source)
}

fn home() -> PathBuf {
    match std::env::var("CHIROGRAPH_HOME") {
        Ok(h) if !h.is_empty() => h.into(),
        _ => PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".chirograph"),
    }
}

/// Write `bytes` to `to` unless it already holds them; atomically, so an agent running the old helper is unaffected.
fn put(to: &Path, bytes: &[u8], mode: u32) -> std::io::Result<bool> {
    use std::os::unix::fs::PermissionsExt;
    if fs::read(to).map_or(false, |b| b == bytes) { return Ok(false) }
    if let Some(d) = to.parent() { fs::create_dir_all(d)?; }
    let tmp = to.with_extension(format!("tmp{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
    fs::rename(&tmp, to)?;
    Ok(true)
}

/// Mirror the files of `from` (and one level of subfolders) into `to`; files `to` has that `from` doesn't are removed,
/// so a driver taken out of the app stops being installed.
fn mirror(from: &Path, to: &Path) -> std::io::Result<usize> {
    let mut changed = 0;
    let _ = fs::create_dir_all(to);
    let mut keep = std::collections::HashSet::new();
    for e in fs::read_dir(from)?.flatten() {
        let (p, name) = (e.path(), e.file_name());
        if name.to_string_lossy().starts_with('.') { continue }
        keep.insert(name.clone());
        if p.is_dir() { changed += mirror(&p, &to.join(&name))?; }
        else if put(&to.join(&name), &fs::read(&p)?, 0o644)? { changed += 1 }
    }
    for e in fs::read_dir(to)?.flatten() {
        if !keep.contains(&e.file_name()) && e.path().is_file() { fs::remove_file(e.path())?; changed += 1 }
    }
    Ok(changed)
}

/// The helper this app carries: the sidecar beside the executable (`chirograph-helper`), else the source tree's build.
fn helper_source() -> Option<PathBuf> {
    let beside = exe_dir().map(|d| d.join("chirograph-helper"));
    let built = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hooks/target/release/chirograph");
    beside.into_iter().chain([built]).find(|p| p.is_file())
}

pub(crate) fn install() -> Result<String, String> {
    let home = home();
    let mut log = vec![];
    let src = helper_source().ok_or("no helper in this build")?;
    let bin = home.join("bin").join("chirograph");
    if put(&bin, &fs::read(&src).map_err(|e| e.to_string())?, 0o755).map_err(|e| e.to_string())? { log.push(format!("helper updated from {}", src.display())) }
    for name in ["drivers", "commands"] {
        let n = mirror(&shipped(name), &home.join(name)).map_err(|e| format!("{name}: {e}"))?;
        if n > 0 { log.push(format!("{name}: {n} file(s) updated")) }
    }
    let out = std::process::Command::new(&bin).args(["install", "--write"]).env("CHIROGRAPH_HOME", &home).output().map_err(|e| e.to_string())?;
    log.push(String::from_utf8_lossy(&out.stdout).trim_end().to_string());
    Ok(log.join("\n"))
}

/// Run `install` off the main thread at launch, appending what it did to <home>/install.log.
pub(crate) fn install_in_background() {
    std::thread::spawn(|| {
        let res = install();
        let line = match res { Ok(s) => s, Err(e) => format!("FAILED: {e}") };
        let stamp = std::process::Command::new("/bin/date").arg("-u").arg("+%Y-%m-%dT%H:%M:%SZ").output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
        use std::io::Write;
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(home().join("install.log")) {
            let _ = writeln!(f, "== {stamp}\n{line}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mirror_copies_updates_and_prunes() {
        let t = std::env::temp_dir().join(format!("cg-parts-{}", std::process::id()));
        let (a, b) = (t.join("a"), t.join("b"));
        fs::create_dir_all(a.join("icons")).unwrap();
        fs::write(a.join("x.json"), "1").unwrap(); fs::write(a.join("icons/i.svg"), "<svg/>").unwrap();
        assert_eq!(mirror(&a, &b).unwrap(), 2);
        assert_eq!(mirror(&a, &b).unwrap(), 0, "nothing changed, nothing written");
        fs::write(b.join("old.json"), "stale").unwrap();
        fs::write(a.join("x.json"), "2").unwrap();
        assert_eq!(mirror(&a, &b).unwrap(), 2);
        assert!(!b.join("old.json").exists());
        assert_eq!(fs::read_to_string(b.join("x.json")).unwrap(), "2");
        let _ = fs::remove_dir_all(&t);
    }
}
