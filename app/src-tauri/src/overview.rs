//! Overview (D-030..D-033): facts per project for the slow clocks.

use super::*;

// ---------- overview (D-030..D-033): facts per project for the slow clocks ----------

#[derive(Serialize)]
pub(crate) struct ProjFacts {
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

pub(crate) const DAY_MS: u64 = 86_400_000;

/// A state file is stale when the work moved on more than a day after it was last written:
/// a later commit, or uncommitted changes newer than it.
pub(crate) fn state_stale(state_ms: u64, last_commit_ms: u64, newest_change_ms: u64) -> bool {
    state_ms > 0 && state_ms + DAY_MS < last_commit_ms.max(newest_change_ms)
}

/// Whether git can run without side effects: on a Mac without developer tools, /usr/bin/git only raises Apple's
/// install prompt (D-058), so the Overview's git facts are left out there. Checked once per process.
pub(crate) fn have_git() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| std::process::Command::new("/usr/bin/xcode-select").arg("-p").stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null()).status().map_or(false, |s| s.success()))
}

/// Read-only git: `--no-optional-locks` keeps `git status` from refreshing the index.
pub(crate) fn git_out(dir: &std::path::Path, args: &[&str]) -> Option<String> {
    if !have_git() { return None }
    let out = std::process::Command::new("git").arg("-C").arg(dir).arg("--no-optional-locks").args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).to_string())
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub(crate) fn project_facts(name: &str, root: &std::path::Path, sessions_30d: u32) -> ProjFacts {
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
pub(crate) async fn overview() -> Result<Vec<ProjFacts>, String> { tauri::async_runtime::spawn_blocking(overview_facts).await.map_err(|e| e.to_string())? }

pub(crate) fn overview_facts() -> Result<Vec<ProjFacts>, String> {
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
