//! Docked Chrome companion: splits the current monitor 50/50 (Chirograph left, a tracked Google Chrome
//! window right) and restores Chirograph's previous bounds when toggled off. Uses Chrome's own AppleScript
//! dictionary via `osascript` argv (no string interpolation, no Accessibility permission needed).

use super::*;
use serde::Deserialize;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

// 50/50: at 40% a laptop screen left Chrome too narrow for pages like Gmail, which clip instead of reflowing.
const SPLIT_LEFT_RATIO: f64 = 0.50;

pub(crate) struct BrowserDock {
    state: Mutex<DockState>,
}

/// Starts from what the last run left (<home>/browser.json): without it, every restart forgot the docked Chrome
/// window and made a new one, and a restart while docked forgot Chirograph's own size.
impl Default for BrowserDock {
    fn default() -> Self { BrowserDock { state: Mutex::new(DockState::load()) } }
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct DockState {
    docked: bool,
    chrome_window_id: Option<i64>,
    saved_pos: Option<(i32, i32)>,
    saved_size: Option<(u32, u32)>,
    #[serde(skip)]
    watcher_gen: u64,   // 0 until this process starts a watcher
}

impl DockState {
    fn path() -> std::path::PathBuf { wb_home().join("browser.json") }
    fn load() -> Self { Self::load_from(&Self::path()) }
    fn save(&self) { self.save_to(&Self::path()) }
    fn load_from(p: &std::path::Path) -> Self {
        std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }
    /// Written after every change, atomically; a failed write only costs the memory across a restart.
    fn save_to(&self, p: &std::path::Path) {
        let tmp = p.with_extension("json.tmp");
        if let Ok(text) = serde_json::to_string_pretty(self) {
            if std::fs::write(&tmp, text).is_ok() { let _ = std::fs::rename(&tmp, p); }
        }
    }
}

#[derive(Clone, Serialize)]
pub(crate) struct BrowserStatus {
    pub(crate) docked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SplitGeometry {
    pub(crate) left_phys_x: i32,
    pub(crate) left_phys_y: i32,
    pub(crate) left_phys_w: u32,
    pub(crate) left_phys_h: u32,
    pub(crate) chrome_left: i32,
    pub(crate) chrome_top: i32,
    pub(crate) chrome_right: i32,
    pub(crate) chrome_bottom: i32,
}

/// Pure: compute the left-half physical window rect for Chirograph and the right-half logical bounds
/// `{left, top, right, bottom}` for Chrome's AppleScript dictionary.
pub(crate) fn split_geometry(work_x: i32, work_y: i32, work_w: u32, work_h: u32, scale: f64) -> SplitGeometry {
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let left_phys_w = ((work_w as f64) * SPLIT_LEFT_RATIO).round().max(400.0).min(work_w as f64) as u32;
    let lx = (work_x as f64 / scale).round() as i32;
    let ly = (work_y as f64 / scale).round() as i32;
    let lw = (work_w as f64 / scale).round() as i32;
    let lh = (work_h as f64 / scale).round() as i32;
    let left_log_w = (left_phys_w as f64 / scale).round() as i32;
    SplitGeometry {
        left_phys_x: work_x,
        left_phys_y: work_y,
        left_phys_w,
        left_phys_h: work_h,
        chrome_left: lx + left_log_w,
        chrome_top: ly,
        chrome_right: lx + lw,
        chrome_bottom: ly + lh,
    }
}

/// Pure: only http:// and https:// URLs with no control characters may be opened in the companion browser.
pub(crate) fn validate_http_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err("invalid url length".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("url contains control characters".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("only http:// and https:// links can open in the docked browser".into());
    }
    Ok(trimmed.to_string())
}

const CHROME_DOCK_SCRIPT: &str = r#"on run argv
  set targetUrl to item 1 of argv
  set winIdStr to item 2 of argv
  set bLeft to (item 3 of argv) as integer
  set bTop to (item 4 of argv) as integer
  set bRight to (item 5 of argv) as integer
  set bBottom to (item 6 of argv) as integer

  tell application "Google Chrome"
    set targetWin to missing value
    if winIdStr is not "" then
      set wantId to winIdStr as integer
      try
        set targetWin to (first window whose id is wantId)
      end try
    end if

    if targetWin is missing value then
      set targetWin to make new window
      if targetUrl is not "" then
        set URL of active tab of targetWin to targetUrl
      end if
    else if targetUrl is not "" then
      set curUrl to ""
      try
        set curUrl to URL of active tab of targetWin
      end try
      if curUrl is "" or curUrl starts with "chrome://newtab" or curUrl is "about:blank" then
        set URL of active tab of targetWin to targetUrl
      else
        tell targetWin
          make new tab at end of tabs with properties {URL:targetUrl}
          set active tab index to (count of tabs)
        end tell
      end if
    end if

    set minimized of targetWin to false
    set bounds of targetWin to {bLeft, bTop, bRight, bBottom}
    set index of targetWin to 1
    activate
    return (id of targetWin) as text
  end tell
end run"#;

const CHROME_WATCH_SCRIPT: &str = r#"on run argv
  set wantId to (item 1 of argv) as integer
  if application "Google Chrome" is not running then return "closed"
  tell application "Google Chrome"
    try
      set w to (first window whose id is wantId)
      if minimized of w then return "minimized"
      return "open"
    on error
      return "closed"
    end try
  end tell
end run"#;

#[cfg(target_os = "macos")]
fn chrome_window_state(win_id: i64) -> &'static str {
    let Ok(out) = std::process::Command::new("/usr/bin/osascript")
        .args(["-e", CHROME_WATCH_SCRIPT, "--", &win_id.to_string()])
        .output()
    else { return "open" };
    if !out.status.success() { return "open" }
    match String::from_utf8_lossy(&out.stdout).trim() {
        "closed" => "closed",
        "minimized" => "minimized",
        _ => "open",
    }
}

#[cfg(not(target_os = "macos"))]
fn chrome_window_state(_win_id: i64) -> &'static str { "open" }

fn restore_window(app: &tauri::AppHandle, saved_pos: Option<(i32, i32)>, saved_size: Option<(u32, u32)>) {
    if let Some(w) = app.webview_windows().into_values().next() {
        if let Some((x, y)) = saved_pos { let _ = w.set_position(PhysicalPosition::new(x, y)); }
        if let Some((width, height)) = saved_size { let _ = w.set_size(PhysicalSize::new(width, height)); }
        let _ = w.set_focus();
    }
    let _ = app.emit("browser-docked", false);
}

/// While Chrome is docked, watch the tracked window and snap Chirograph back to its saved bounds
/// if the user closes or minimizes Chrome. Exits immediately once undocked (zero idle polling).
fn spawn_chrome_watcher(app: tauri::AppHandle, win_id: i64, gen_id: u64) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_millis(600));
            let active = {
                let dock = app.state::<BrowserDock>();
                let st = dock.state.lock().unwrap_or_else(|e| e.into_inner());
                st.docked && st.watcher_gen == gen_id && st.chrome_window_id == Some(win_id)
            };
            if !active { break }
            let state = chrome_window_state(win_id);
            if state == "open" { continue }
            let restored = {
                let dock = app.state::<BrowserDock>();
                let mut st = dock.state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.docked || st.watcher_gen != gen_id { None }
                else {
                    st.docked = false;
                    if state == "closed" { st.chrome_window_id = None; }
                    let saved = (st.saved_pos.take(), st.saved_size.take());
                    st.save();
                    Some(saved)
                }
            };
            if let Some((pos, size)) = restored {
                restore_window(&app, pos, size);
            }
            break;
        }
    });
}

#[cfg(target_os = "macos")]
fn dock_chrome(url: &str, win_id: Option<i64>, g: &SplitGeometry) -> Result<i64, String> {
    let win_arg = win_id.map(|id| id.to_string()).unwrap_or_default();
    let out = std::process::Command::new("/usr/bin/osascript")
        .args(["-e", CHROME_DOCK_SCRIPT, "--", url, &win_arg,
               &g.chrome_left.to_string(), &g.chrome_top.to_string(),
               &g.chrome_right.to_string(), &g.chrome_bottom.to_string()])
        .output()
        .map_err(|e| format!("failed to run osascript: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { "Google Chrome did not respond".into() } else { err });
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<i64>()
        .map_err(|_| "unexpected Chrome window id".into())
}

#[cfg(not(target_os = "macos"))]
fn dock_chrome(_url: &str, _win_id: Option<i64>, _g: &SplitGeometry) -> Result<i64, String> {
    Err("docked Chrome companion is macOS only".into())
}

#[tauri::command]
pub(crate) fn browser_status(app: tauri::AppHandle, dock: State<BrowserDock>) -> BrowserStatus {
    let mut st = dock.state.lock().unwrap_or_else(|e| e.into_inner());
    // Docked when the app last quit: watch that window again, so closing Chrome still restores Chirograph's size.
    if st.docked && st.watcher_gen == 0 {
        if let Some(id) = st.chrome_window_id {
            st.watcher_gen = 1;
            spawn_chrome_watcher(app, id, 1);
        }
    }
    BrowserStatus { docked: st.docked }
}

/// Dock Chrome on the right half beside Chirograph (left half), optionally opening `url`.
/// Reuses the same tracked Chrome window across calls; preserves Chirograph's pre-dock bounds.
#[tauri::command]
pub(crate) async fn browser_open(
    app: tauri::AppHandle,
    dock: State<'_, BrowserDock>,
    url: Option<String>,
) -> Result<BrowserStatus, String> {
    let clean_url = match url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => validate_http_url(u)?,
        None => String::new(),
    };
    let w = app.webview_windows().into_values().next().ok_or("no main window")?;
    if w.is_fullscreen().unwrap_or(false) {
        return Err("exit macOS Full Screen to dock Chrome beside Chirograph".into());
    }
    let mon = w.current_monitor().map_err(|e| e.to_string())?.ok_or("no active monitor")?;
    let wa = mon.work_area();
    let geom = split_geometry(wa.position.x, wa.position.y, wa.size.width, wa.size.height, mon.scale_factor());

    let (prev_win_id, already_docked) = {
        let st = dock.state.lock().unwrap_or_else(|e| e.into_inner());
        (st.chrome_window_id, st.docked)
    };
    let (cur_pos, cur_size) = if !already_docked {
        let p = w.outer_position().ok().map(|p| (p.x, p.y));
        let s = w.outer_size().ok().map(|s| (s.width, s.height));
        (p, s)
    } else {
        (None, None)
    };

    // Dock Chrome on the right half (index 1 + activate lifts it above other apps), then snap Chirograph
    // to the left half and focus Chirograph so Chrome's *other* windows stay buried behind Chirograph.
    // Resulting z-order: Chirograph (left half) -> docked Chrome (right half) -> other Chrome windows.
    let new_win_id = tauri::async_runtime::spawn_blocking(move || dock_chrome(&clean_url, prev_win_id, &geom))
        .await
        .map_err(|e| e.to_string())??;

    let _ = w.set_position(PhysicalPosition::new(geom.left_phys_x, geom.left_phys_y));
    let _ = w.set_size(PhysicalSize::new(geom.left_phys_w, geom.left_phys_h));
    let _ = w.set_focus();
    // macOS WindowServer can finish processing Chrome's Apple Event `activate` a few milliseconds after
    // osascript returns; re-assert focus once so Chirograph reliably stays above background Chrome windows.
    let w2 = w.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(80));
        let _ = w2.set_focus();
    });

    let gen_id = {
        let mut st = dock.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.docked {
            if let (Some(p), Some(s)) = (cur_pos, cur_size) {
                st.saved_pos = Some(p);
                st.saved_size = Some(s);
            }
        }
        st.chrome_window_id = Some(new_win_id);
        st.docked = true;
        st.save();
        st.watcher_gen += 1;
        st.watcher_gen
    };
    let _ = app.emit("browser-docked", true);
    spawn_chrome_watcher(app, new_win_id, gen_id);
    Ok(BrowserStatus { docked: true })
}

/// Restore Chirograph's pre-dock window bounds and mark the split off.
/// Leaves Chrome's tabs intact (never closes your browser tabs behind your back).
#[tauri::command]
pub(crate) async fn browser_close(
    app: tauri::AppHandle,
    dock: State<'_, BrowserDock>,
) -> Result<BrowserStatus, String> {
    let (saved_pos, saved_size) = {
        let mut st = dock.state.lock().unwrap_or_else(|e| e.into_inner());
        st.docked = false;
        st.watcher_gen += 1;
        let saved = (st.saved_pos.take(), st.saved_size.take());
        st.save();   // the Chrome window id is kept: the next dock reuses that window
        saved
    };
    restore_window(&app, saved_pos, saved_size);
    Ok(BrowserStatus { docked: false })
}

#[tauri::command]
pub(crate) async fn browser_toggle(
    app: tauri::AppHandle,
    dock: State<'_, BrowserDock>,
) -> Result<BrowserStatus, String> {
    let is_docked = dock.state.lock().unwrap_or_else(|e| e.into_inner()).docked;
    if is_docked {
        browser_close(app, dock).await
    } else {
        browser_open(app, dock, None).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_geometry_divides_work_area_in_half_across_scale_factors() {
        // 1512x982 logical Retina display (3024x1964 physical) with 38pt menu bar (76px)
        let g = split_geometry(0, 76, 3024, 1888, 2.0);
        assert_eq!((g.left_phys_x, g.left_phys_y), (0, 76));
        assert_eq!((g.left_phys_w, g.left_phys_h), (1512, 1888));
        assert_eq!((g.chrome_left, g.chrome_top, g.chrome_right, g.chrome_bottom), (756, 38, 1512, 982));

        // Secondary monitor offset to the right at 1x scale
        let g2 = split_geometry(1512, 25, 2560, 1415, 1.0);
        assert_eq!(g2.left_phys_x, 1512);
        assert_eq!(g2.left_phys_w, 1280);
        assert_eq!((g2.chrome_left, g2.chrome_top, g2.chrome_right, g2.chrome_bottom), (2792, 25, 4072, 1440));
    }

    #[test]
    fn dock_state_survives_a_restart() {
        let f = std::env::temp_dir().join(format!("cg-dock-{}.json", std::process::id()));
        assert!(!DockState::load_from(&f).docked, "no file: not docked, no window");
        let st = DockState { docked: true, chrome_window_id: Some(1234), saved_pos: Some((10, 20)), saved_size: Some((1400, 900)), watcher_gen: 7 };
        st.save_to(&f);
        let back = DockState::load_from(&f);
        assert_eq!((back.docked, back.chrome_window_id, back.saved_pos, back.saved_size), (true, Some(1234), Some((10, 20)), Some((1400, 900))));
        assert_eq!(back.watcher_gen, 0, "a new process starts with no watcher");
        std::fs::remove_file(f).unwrap();
    }

    #[test]
    fn validate_http_url_allows_only_clean_web_urls() {
        assert_eq!(validate_http_url("  https://example.com/a?b=1  ").unwrap(), "https://example.com/a?b=1");
        assert_eq!(validate_http_url("HTTP://localhost:3000").unwrap(), "HTTP://localhost:3000");
        for bad in ["", "file:///tmp/x.command", "javascript:alert(1)", "mailto:a@b.com", "https://a.com\nfoo", "ftp://x"] {
            assert!(validate_http_url(bad).is_err(), "{bad} should be refused");
        }
    }
}
