//! Files: read-only, confined to configured project folders, plus chirofile:// for the viewer.

use super::*;

// ---------- files: read-only, confined to a configured project folder ----------

pub(crate) fn roots(project: &serde_json::Value) -> impl Iterator<Item = &str> {
    project["path"].as_str().into_iter().chain(project["also"].as_array().into_iter().flatten().filter_map(|r| r.as_str()))
        .filter(|r| std::path::Path::new(r).is_absolute())
}

/// Resolve `rel` inside the project folder `root`. `root` must be a path from projects.json, and the
/// canonical result must stay inside it (so `..` and symlinks pointing outside are refused).
pub(crate) fn resolve_in_project(root: &str, rel: &str) -> Result<std::path::PathBuf, String> {
    let projects = projects()?;
    let known = projects.as_array().map(|a| a.iter().any(|p| roots(p).any(|r| r == root))).unwrap_or(false);
    if !known { return Err("not a configured project".into()) }
    let base = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let rel = rel.trim_start_matches('/');
    let full = std::fs::canonicalize(base.join(rel)).map_err(|e| e.to_string())?;
    if !full.starts_with(&base) { return Err("path is outside the project".into()) }
    Ok(full)
}

pub(crate) const SKIP_DIRS: &[&str] = &[".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target", "dist", ".next", ".DS_Store", ".idea",
    ".cache", ".tox", ".turbo", ".parcel-cache", ".svelte-kit", ".yarn", ".pnpm-store", ".npm", ".gradle", ".terraform", ".godot", ".Trash"];

#[derive(Serialize)]
pub(crate) struct Entry { pub(crate) name: String, dir: bool, size: u64 }

#[tauri::command(async)]
pub(crate) fn fs_list(root: String, rel: String) -> Result<Vec<Entry>, String> {
    let dir = resolve_in_project(&root, &rel)?;
    let mut out: Vec<Entry> = std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().to_string();
        if SKIP_DIRS.contains(&name.as_str()) { return None }
        let md = e.metadata().ok()?;
        Some(Entry { name, dir: md.is_dir(), size: md.len() })
    }).collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
pub(crate) struct FileView { pub(crate) text: String, size: u64, mtime: u64, truncated: bool, binary: bool }

pub(crate) const MAX_VIEW: u64 = 2 << 20;

pub(crate) fn mtime_ms(md: &std::fs::Metadata) -> u64 {
    md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[tauri::command(async)]
pub(crate) fn fs_read(root: String, rel: String) -> Result<FileView, String> {
    let f = resolve_in_project(&root, &rel)?;
    let md = std::fs::metadata(&f).map_err(|e| e.to_string())?;
    if md.is_dir() { return Err("is a directory".into()) }
    let mut buf = Vec::new();
    std::fs::File::open(&f).map_err(|e| e.to_string())?.take(MAX_VIEW).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let binary = buf.iter().take(8192).any(|b| *b == 0);
    let text = if binary { String::new() } else { String::from_utf8_lossy(&buf).to_string() };
    Ok(FileView { text, size: md.len(), mtime: mtime_ms(&md), truncated: md.len() > MAX_VIEW, binary })
}

// ---------- chirofile:// — file bytes for the viewer's WebKit renderers (PDF, images, media, CSV, HTML) ----------
// URL: chirofile://localhost/<base64url(project root)>/<path inside it, percent-encoded>. Relative links in an
// HTML file therefore stay inside the same project. Every request goes through resolve_in_project, the same
// tested confinement as fs_read: read-only, configured roots only, no .. or symlink escapes.
pub(crate) const FILE_SCHEME: &str = "chirofile";
pub(crate) const MAX_SERVE: u64 = 512 << 20;

/// Content type for the formats the viewer renders. Anything else isn't served.
pub(crate) fn served_type(rel: &str) -> Option<&'static str> {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    Some(match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
        "heic" => "image/heic", "heif" => "image/heif", "avif" => "image/avif", "bmp" => "image/bmp",
        "ico" => "image/x-icon", "svg" => "image/svg+xml", "tif" | "tiff" => "image/tiff",
        "mp4" => "video/mp4", "m4v" => "video/x-m4v", "mov" => "video/quicktime", "webm" => "video/webm",
        "mp3" => "audio/mpeg", "m4a" => "audio/mp4", "aac" => "audio/aac", "wav" => "audio/wav", "ogg" => "audio/ogg", "flac" => "audio/flac",
        "html" | "htm" => "text/html; charset=utf-8", "css" => "text/css; charset=utf-8",
        "csv" => "text/csv; charset=utf-8", "tsv" => "text/tab-separated-values; charset=utf-8",
        "txt" => "text/plain; charset=utf-8", "json" => "application/json",
        "woff" => "font/woff", "woff2" => "font/woff2",
        _ => return None,
    })
}

pub(crate) fn pct_decode(s: &str) -> String {
    let b = s.as_bytes(); let mut out = Vec::with_capacity(b.len()); let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(v); i += 3; continue; }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Pure: (status, headers, body) for a chirofile:// path and an optional Range header.
pub(crate) fn serve_file(path: &str, range: Option<&str>) -> (u16, Vec<(&'static str, String)>, Vec<u8>) {
    use std::io::{Seek, SeekFrom};
    let fail = |code: u16, msg: &str| (code, vec![("Content-Type", "text/plain; charset=utf-8".to_string()), ("Cache-Control", "no-store".to_string())], msg.as_bytes().to_vec());
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let (Some(b64root), Some(relenc)) = (parts.next(), parts.next()) else { return fail(400, "bad path") };
    let Ok(rootb) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(b64root) else { return fail(400, "bad root") };
    let root = String::from_utf8_lossy(&rootb).into_owned();
    let rel: String = relenc.split('/').map(pct_decode).collect::<Vec<_>>().join("/");
    let Some(ctype) = served_type(&rel) else { return fail(415, "not a format the viewer renders") };
    let file = match resolve_in_project(&root, &rel) { Ok(f) => f, Err(e) => return fail(403, &e) };
    let Ok(md) = std::fs::metadata(&file) else { return fail(404, "not found") };
    if md.is_dir() { return fail(404, "is a directory") }
    let size = md.len();
    let mut headers = vec![("Content-Type", ctype.to_string()), ("Accept-Ranges", "bytes".to_string()),
        ("Cache-Control", "no-store".to_string()), ("X-Content-Type-Options", "nosniff".to_string())];
    // An HTML file runs sandboxed: never same-origin with Chirograph, so it can't reach the app. Scripts are
    // further switched off by the viewer's iframe unless the user allows them for that file.
    if ctype.starts_with("text/html") { headers.push(("Content-Security-Policy", "sandbox allow-scripts".to_string())); }
    let (start, end) = match range.and_then(|r| r.strip_prefix("bytes=")) {
        None => (0, size.saturating_sub(1)),
        Some(r) => {
            let (a, b) = r.split_once('-').unwrap_or((r, ""));
            let (s0, e0) = match (a.trim().parse::<u64>().ok(), b.trim().parse::<u64>().ok()) {
                (Some(s), Some(e)) => (s, e.min(size.saturating_sub(1))),
                (Some(s), None) => (s, size.saturating_sub(1)),
                (None, Some(n)) => (size.saturating_sub(n), size.saturating_sub(1)),
                _ => return fail(416, "bad range"),
            };
            if size == 0 || s0 > e0 || s0 >= size { return (416, vec![("Content-Range", format!("bytes */{size}"))], vec![]) }
            (s0, e0)
        }
    };
    let len = if size == 0 { 0 } else { end - start + 1 };
    if len > MAX_SERVE { return fail(413, "too large to show") }
    let mut body = vec![0u8; len as usize];
    if len > 0 {
        let Ok(mut fh) = std::fs::File::open(&file) else { return fail(404, "can't open") };
        if fh.seek(SeekFrom::Start(start)).is_err() || fh.read_exact(&mut body).is_err() { return fail(500, "read failed") }
    }
    headers.push(("Content-Length", len.to_string()));
    if range.is_some() {
        headers.push(("Content-Range", format!("bytes {start}-{end}/{size}")));
        return (206, headers, body);
    }
    (200, headers, body)
}

#[tauri::command(async)]
pub(crate) fn fs_stat(root: String, rel: String) -> Result<serde_json::Value, String> {
    let f = resolve_in_project(&root, &rel)?;
    let md = std::fs::metadata(&f).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "size": md.len(), "mtime": mtime_ms(&md), "dir": md.is_dir() }))
}

#[tauri::command(async)]
pub(crate) fn fs_mtime(root: String, rel: String) -> Result<u64, String> {
    let f = resolve_in_project(&root, &rel)?;
    Ok(mtime_ms(&std::fs::metadata(&f).map_err(|e| e.to_string())?))
}

/// Every file under a project folder, as paths relative to it, for ⌘P. Same confinement as fs_list; skips
/// SKIP_DIRS (VCS, dependency and cache folders) but not other hidden folders such as .chirograph or .claude,
/// never follows a symlink, stops at 20,000 files and 16 levels.
#[tauri::command]
pub(crate) async fn fs_walk(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || walk_project(&root)).await.map_err(|e| e.to_string())?
}
pub(crate) fn walk_project(root: &str) -> Result<Vec<String>, String> {
    let base = resolve_in_project(root, "")?;
    let mut out = Vec::new(); let mut stack = vec![(base.clone(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() { continue }
            if ft.is_dir() {
                if depth < 16 && !SKIP_DIRS.contains(&name.as_str()) { stack.push((e.path(), depth + 1)); }
            } else if ft.is_file() && name != ".DS_Store" {
                if let Ok(rel) = e.path().strip_prefix(&base) { out.push(rel.to_string_lossy().to_string()); }
                if out.len() >= 20_000 { out.sort(); return Ok(out) }
            }
        }
    }
    out.sort();
    Ok(out)
}

#[tauri::command]
pub(crate) async fn touched_files(root: String) -> Result<Vec<events::Touched>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = resolve_in_project(&root, "")?;
        events::touched(std::path::Path::new(&root), &base)
    }).await.map_err(|e| e.to_string())?
}

/// Hand a file to VS Code for real editing.
#[tauri::command]
pub(crate) fn open_in_editor(root: String, rel: String) -> Result<(), String> {
    let f = resolve_in_project(&root, &rel)?;
    let code = ["/usr/local/bin/code", "/opt/homebrew/bin/code"].into_iter().find(|c| std::path::Path::new(c).exists());
    let mut cmd = match code {
        Some(c) => { let mut c = std::process::Command::new(c); c.arg("--goto").arg(&f); c }
        None => { let mut c = std::process::Command::new("/usr/bin/open"); c.args(["-a", "Visual Studio Code"]).arg(&f); c }
    };
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}
