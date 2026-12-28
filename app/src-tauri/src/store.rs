//! The Chirograph home (~/.chirograph): projects, requests, open sessions and workstreams.

use super::*;

pub(crate) fn wb_home() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    std::env::var("CHIROGRAPH_HOME").map(Into::into).unwrap_or_else(|_| std::path::Path::new(&home).join(".chirograph"))
}

/// Projects from ~/.chirograph/projects.json, the user's own list (D-041: user data never ships in the repo).
/// First run starts empty; folders are added from the Chirograph menu or "+".
#[tauri::command(async)]
pub(crate) fn projects() -> Result<serde_json::Value, String> {
    let f = wb_home().join("projects.json");
    if !f.exists() {
        let seed = serde_json::json!([]);
        std::fs::create_dir_all(wb_home()).map_err(|e| e.to_string())?;
        std::fs::write(&f, serde_json::to_string_pretty(&seed).unwrap()).map_err(|e| e.to_string())?;
    }
    read_cached(&f)
}

/// projects.json is read on every poll and every file request (resolve_in_project), so it's parsed once and kept
/// until the file's modification time or size changes. Any writer, the app's or a hand edit, invalidates it.
pub(crate) fn read_cached(f: &std::path::Path) -> Result<serde_json::Value, String> {
    static CACHE: Mutex<Option<(std::path::PathBuf, std::time::SystemTime, u64, serde_json::Value)>> = Mutex::new(None);
    let md = std::fs::metadata(f).map_err(|e| e.to_string())?;
    let (mtime, len) = (md.modified().map_err(|e| e.to_string())?, md.len());
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((p, m, l, v)) = cache.as_ref() {
        if p == f && *m == mtime && *l == len { return Ok(v.clone()) }
    }
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(f).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    *cache = Some((f.to_path_buf(), mtime, len, v.clone()));
    Ok(v)
}

/// Read a JSON file under ~/.chirograph so new data features need only a frontend change (hot reload),
/// not a Rust restart. Only `.json`, only inside that folder: no absolute paths, no `..`.
#[tauri::command(async)]
pub(crate) fn read_json(rel: String) -> Result<serde_json::Value, String> {
    let ok = !rel.is_empty() && rel.ends_with(".json") && !rel.starts_with('/')
        && rel.split('/').all(|seg| !seg.is_empty() && seg != ".." && seg != ".")
        && rel.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c));
    if !ok { return Err(format!("refused path: {rel}")) }
    let t = std::fs::read_to_string(wb_home().join(&rel)).map_err(|e| e.to_string())?;
    serde_json::from_str(&t).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub(crate) fn take_requests(since: u64) -> Result<Vec<serde_json::Value>, String> {
    requests::pending(since)
}

#[tauri::command(async)]
pub(crate) fn answer_request(token: String, answer: serde_json::Value) -> Result<(), String> {
    requests::answer(&token, &answer)
}

/// List file names (not contents) in a folder under ~/.chirograph, same path rules.
#[tauri::command(async)]
pub(crate) fn list_dir(rel: String) -> Result<Vec<String>, String> {
    let ok = !rel.starts_with('/') && rel.split('/').all(|seg| !seg.is_empty() && seg != ".." && seg != ".")
        && rel.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c));
    if !ok { return Err(format!("refused path: {rel}")) }
    let rd = std::fs::read_dir(wb_home().join(&rel)).map_err(|e| e.to_string())?;
    let mut v: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    v.sort();
    Ok(v)
}

/// Pure: may `picked` (a folder the user chose) become a project? Returns (name, canonical path).
/// Inside the home folder but not the home folder itself, no hidden folder on the way (~/.ssh, ~/.aws),
/// a real directory, and not a folder that is already a project. File access follows projects.json,
/// so this is the gate that widens it.
pub(crate) fn check_new_project(picked: &std::path::Path, home: &std::path::Path, existing: &[serde_json::Value]) -> Result<(String, String), String> {
    let path = std::fs::canonicalize(picked).map_err(|e| format!("can't open that folder: {e}"))?;
    let home = std::fs::canonicalize(home).map_err(|e| e.to_string())?;
    if !path.is_dir() { return Err("not a folder".into()) }
    let rel = path.strip_prefix(&home).map_err(|_| "pick a folder inside your home folder".to_string())?;
    if rel.as_os_str().is_empty() { return Err("pick a folder inside your home folder, not the home folder itself".into()) }
    if rel.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')) { return Err("hidden folders can't be projects".into()) }
    let ps = path.to_string_lossy().to_string();
    if let Some(p) = existing.iter().find(|p| roots(p).any(|r| r == ps)) {
        return Err(format!("already a project: {}", p["name"].as_str().unwrap_or("?")));
    }
    let base = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "project".into());
    let taken = |n: &str| existing.iter().any(|p| p["name"].as_str() == Some(n));
    let mut name = base.clone(); let mut i = 2;
    while taken(&name) { name = format!("{base} {i}"); i += 1; }
    Ok((name, ps))
}

/// Add a project from a folder the user picks in macOS's own folder dialog. The path never comes from the
/// page, so the page can't widen file access by itself. Ok(None) when the dialog is cancelled.
#[tauri::command]
pub(crate) async fn add_project() -> Result<Option<serde_json::Value>, String> {
    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let start = std::path::Path::new(&home).join("Code");
    let start = if start.is_dir() { start } else { std::path::PathBuf::from(&home) };
    let script = format!(r#"POSIX path of (choose folder with prompt "Add a folder to Chirograph as a project" default location (POSIX file "{}"))"#,
        start.to_string_lossy().replace('\\', "").replace('"', ""));
    // The folder dialog blocks until the user answers, so it waits on a blocking thread, not the async runtime.
    let out = tauri::async_runtime::spawn_blocking(move || std::process::Command::new("/usr/bin/osascript").args(["-e", &script]).output())
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    if !out.status.success() { return Ok(None) }   // cancelled (error -128) or no dialog
    let picked = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
    if picked.is_empty() { return Ok(None) }
    update_projects(|arr| {
        let (name, path) = check_new_project(std::path::Path::new(&picked), std::path::Path::new(&home), arr)?;
        let entry = serde_json::json!({ "name": name, "path": path, "onboard": true });
        arr.push(entry.clone());
        Ok(Some(entry))
    })
}

pub(crate) fn update_projects<T>(edit: impl FnOnce(&mut Vec<serde_json::Value>) -> Result<T, String>) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap();
    let mut list = projects()?;
    let result = edit(list.as_array_mut().ok_or("projects.json is not a list")?)?;
    let tmp = wb_home().join("projects.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&list).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, wb_home().join("projects.json")).map_err(|e| e.to_string())?;
    Ok(result)
}

pub(crate) fn update_project(name: &str, edit: impl FnOnce(&mut serde_json::Value) -> Result<(), String>) -> Result<serde_json::Value, String> {
    update_projects(|arr| {
        let p = arr.iter_mut().find(|p| p["name"] == name).ok_or("no such project")?;
        edit(p)?;
        Ok(p.clone())
    })
}

/// Pure: set a project's area, mode and goal from the onboarding card; an empty value removes the field.
/// Area must be one of areas.json's names, mode compound or maintain, goal one line of at most 200 characters.
/// Always clears `onboard`, so Skip is this with nothing set.
pub(crate) fn apply_meta(p: &mut serde_json::Value, area: &str, mode: &str, goal: &str, area_names: &[String]) -> Result<(), String> {
    let (area, mode, goal) = (area.trim(), mode.trim(), goal.trim());
    if !area.is_empty() && !area_names.iter().any(|a| a == area) { return Err(format!("unknown area: {area}")) }
    if !mode.is_empty() && mode != "compound" && mode != "maintain" { return Err("mode is compound or maintain".into()) }
    if goal.contains('\n') || goal.chars().count() > 200 { return Err("goal is one line, at most 200 characters".into()) }
    let o = p.as_object_mut().ok_or("bad project entry")?;
    for (k, v) in [("area", area), ("mode", mode), ("goal", goal)] {
        if v.is_empty() { o.remove(k); } else { o.insert(k.into(), serde_json::json!(v)); }
    }
    o.remove("onboard");
    Ok(())
}

/// Save (or skip) the onboarding card for one project.
#[tauri::command]
pub(crate) fn set_project_meta(name: String, area: String, mode: String, goal: String) -> Result<serde_json::Value, String> {
    let areas: serde_json::Value = std::fs::read_to_string(wb_home().join("areas.json")).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(serde_json::json!({}));
    let names: Vec<String> = areas["areas"].as_array().map(|a| a.iter().filter_map(|x| x["name"].as_str().map(String::from)).collect()).unwrap_or_default();
    update_project(&name, |p| apply_meta(p, &area, &mode, &goal, &names))
}

#[tauri::command]
pub(crate) fn set_archived(name: String, archived: bool) -> Result<(), String> {
    update_project(&name, |p| {
        p["archived"] = serde_json::json!(archived);
        Ok(())
    }).map(|_| ())
}

/// Sessions open in the app, so a relaunch (e.g. after a rebuild) can resume them.
#[tauri::command(async)]
pub(crate) fn load_open() -> serde_json::Value {
    std::fs::read_to_string(wb_home().join("open.json")).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(serde_json::json!([]))
}

#[tauri::command]
pub(crate) fn save_open(list: serde_json::Value) -> Result<(), String> {
    let f = wb_home().join("open.json");
    let tmp = wb_home().join("open.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&list).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}

/// Workstreams (Phase 1): which sessions belong together, kept in the home so its git history covers them.
#[tauri::command(async)]
pub(crate) fn load_workstreams() -> Result<serde_json::Value, String> {
    let f = wb_home().join("workstreams.json");
    if !f.exists() { return Ok(serde_json::json!({ "workstreams": [] })) }
    serde_json::from_str(&std::fs::read_to_string(&f).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn save_workstreams(data: serde_json::Value) -> Result<(), String> {
    if !data["workstreams"].is_array() { return Err("expected {workstreams: [...]}".into()) }
    let f = wb_home().join("workstreams.json");
    let tmp = wb_home().join("workstreams.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&data).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}
