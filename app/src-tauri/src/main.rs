// Chirograph spike: real `claude` in an embedded PTY + xterm.js inside Tauri.
// PTYs live in the Rust process, not the webview: each keeps a ring buffer of recent output and an
// optional subscriber, so a reloaded page (dev hot reload) re-attaches to live sessions instead of killing them.

mod events;
mod requests;
mod pty;
mod tmux;
mod drivers;
mod store;
mod files;
mod overview;
mod sessions;
mod browser;
mod awake;
mod parts;
use {pty::*, tmux::*, drivers::*, store::*, files::*, overview::*, sessions::*, browser::*, awake::*};

use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::State;

/// Open a link from terminal output in the default app (browser for http/https).
/// Only these schemes; spawned directly (no shell), so the URL can't inject a command.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    // No file:// (D-058): a link in agent output must not open, or run, a local file through Launch Services.
    // Files inside a project open in the viewer instead.
    if !["http://", "https://", "mailto:"].iter().any(|p| lower.starts_with(p)) {
        return Err(format!("refusing to open non-web link: {url}"));
    }
    if url.chars().any(|c| c.is_control()) { return Err("bad url".into()) }
    std::process::Command::new("/usr/bin/open").arg(&url).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Send an NSTextFinder action (1 show the find bar, 2 next match, 3 previous) to the window's WKWebView, which
/// implements macOS's text finder. Checked with respondsToSelector first, so a WebKit without it ignores ⌘F
/// instead of raising an Objective-C exception.
#[cfg(target_os = "macos")]
fn text_finder(app: &tauri::AppHandle, action: isize) {
    use tauri::Manager;
    let Some(w) = app.webview_windows().into_values().next() else { return };
    let _ = w.with_webview(move |pv| unsafe {
        use objc2::{msg_send, runtime::AnyObject, sel};
        let wk = pv.inner() as *mut AnyObject;
        if wk.is_null() { return }
        let ok: bool = msg_send![wk, respondsToSelector: sel!(performTextFinderAction:)];
        let Some(mtm) = objc2::MainThreadMarker::new() else { return };
        if !ok { return }
        let item = objc2_app_kit::NSMenuItem::new(mtm);
        item.setTag(action);
        let _: () = msg_send![wk, performTextFinderAction: &*item];
    });
}
#[cfg(not(target_os = "macos"))]
fn text_finder(_app: &tauri::AppHandle, _action: isize) {}

struct AppearanceMenu { system: tauri::menu::CheckMenuItem<tauri::Wry>, light: tauri::menu::CheckMenuItem<tauri::Wry>, dark: tauri::menu::CheckMenuItem<tauri::Wry> }

/// Apply the page's appearance choice natively: the window's own look (title bar, menus, the page's
/// prefers-color-scheme) and the View › Appearance checkmarks. "system" follows macOS.
#[tauri::command]
fn set_appearance(app: tauri::AppHandle, menu: State<AppearanceMenu>, pref: String) -> Result<(), String> {
    let theme = match pref.as_str() { "light" => Some(tauri::Theme::Light), "dark" => Some(tauri::Theme::Dark), "system" => None, _ => return Err("pref is system, light or dark".into()) };
    app.set_theme(theme);
    for (item, on) in [(&menu.system, pref == "system"), (&menu.light, pref == "light"), (&menu.dark, pref == "dark")] {
        item.set_checked(on).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Ptys::default())
        .manage(BrowserDock::default())
        .manage(KeepAwake::default())
        .setup(|app| {
            // Install the helper, drivers and commands into the Chirograph home, then each agent's hooks (D-058).
            parts::install_in_background();
            // Standard macOS menu => Cmd+C / Cmd+V / Cmd+Q work in the webview.
            let menu = tauri::menu::Menu::default(app.handle())?;
            // View › Appearance: System (follow macOS) / Light / Dark, the Mac convention. The page owns the
            // choice (localStorage) and calls set_appearance, which keeps these checkmarks and the window in step.
            use tauri::menu::{CheckMenuItem, MenuItem, PredefinedMenuItem, Submenu};
            use tauri::Manager;
            let h = app.handle();
            let system = CheckMenuItem::with_id(h, "appearance:system", "System", true, true, None::<&str>)?;
            let light = CheckMenuItem::with_id(h, "appearance:light", "Light", true, false, None::<&str>)?;
            let dark = CheckMenuItem::with_id(h, "appearance:dark", "Dark", true, false, None::<&str>)?;
            let toggle = MenuItem::with_id(h, "appearance:toggle", "Switch Light/Dark", true, Some("CmdOrCtrl+Shift+L"))?;
            let sep = PredefinedMenuItem::separator(h)?;
            let sub = Submenu::with_items(h, "Appearance", true, &[&system, &light, &dark, &sep, &toggle])?;
            let view = menu.items()?.iter().find_map(|k| k.as_submenu().filter(|s| s.text().map(|t| t == "View").unwrap_or(false)).cloned());
            match view { Some(v) => v.append(&sub)?, None => menu.append(&sub)? }
            // Edit › Find: macOS's own find bar for the page (NSTextFinder via the web view), as in Safari.
            let find = MenuItem::with_id(h, "find:1", "Find…", true, Some("CmdOrCtrl+F"))?;
            let next = MenuItem::with_id(h, "find:2", "Find Next", true, Some("CmdOrCtrl+G"))?;
            let prev = MenuItem::with_id(h, "find:3", "Find Previous", true, Some("CmdOrCtrl+Shift+G"))?;
            let edit = menu.items()?.iter().find_map(|k| k.as_submenu().filter(|s| s.text().map(|t| t == "Edit").unwrap_or(false)).cloned());
            if let Some(e) = edit { e.append(&PredefinedMenuItem::separator(h)?)?; e.append_items(&[&find, &next, &prev])?; }
            app.manage(AppearanceMenu { system, light, dark });
            app.set_menu(menu)?;
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(FILE_SCHEME, |_ctx, request, responder| {
            let path = request.uri().path().to_string();
            let range = request.headers().get("range").and_then(|v| v.to_str().ok()).map(String::from);
            std::thread::spawn(move || {
                let (status, headers, body) = serve_file(&path, range.as_deref());
                let mut res = tauri::http::Response::builder().status(status);
                for (k, v) in headers { res = res.header(k, v); }
                responder.respond(res.body(body).unwrap_or_else(|_| tauri::http::Response::new(Vec::new())));
            });
        })
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            if let Some(choice) = event.id().as_ref().strip_prefix("appearance:") { let _ = app.emit("appearance", choice.to_string()); }
            if let Some(n) = event.id().as_ref().strip_prefix("find:").and_then(|n| n.parse::<isize>().ok()) { text_finder(app, n); }
        })
        .invoke_handler(tauri::generate_handler![default_cwd, projects, add_project, set_appearance, fs_stat, fs_walk, set_project_meta, tmux_titles, sessions, search_prompts, drivers, tmux_sessions, tmux_set_meta, fs_list, fs_read, fs_mtime, touched_files, overview, open_in_editor, read_json, take_requests, answer_request, list_dir, set_archived, end_external, open_external, load_open, save_open, load_workstreams, save_workstreams, pty_spawn, pty_list, pty_attach, pty_forget, pty_write, pty_resize, pty_kill, browser_open, browser_close, browser_toggle, browser_status, keep_awake])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    /// Prints the overview for the real ~/.chirograph config: `cargo test overview_real -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn overview_real() {
        for f in super::overview_facts().unwrap() { println!("{}", serde_json::to_string(&f).unwrap()); }
    }

    #[test]
    fn overview_staleness() {
        use super::{state_stale, DAY_MS};
        let t = 1_000 * DAY_MS;
        assert!(!state_stale(t, t, 0));                       // written with the last commit
        assert!(!state_stale(t, t + DAY_MS / 2, 0));          // within a day: not stale
        assert!(state_stale(t, t + 2 * DAY_MS, 0));           // a later commit
        assert!(state_stale(t, t, t + 9 * DAY_MS));           // uncommitted work since
        assert!(!state_stale(0, t, t));                       // no state file: "none", not "stale"
    }

    #[test]
    fn tmux_host_lifecycle() {
        if super::tmux_bin().is_none() { eprintln!("tmux not installed; skipping"); return; }
        let name = &format!("cg-test-{}", std::process::id())[..];
        super::tmux(&["new-session", "-d", "-s", name, "-x", "80", "-y", "24", "-c", "/tmp",
            "/usr/bin/env", "TERM_PROGRAM=Chirograph", "/bin/sh", "-c", "exec sleep 30"]).unwrap();
        super::tmux_set_meta(name.into(), serde_json::json!({"project": "p", "agent": "claude", "sid": "abc"})).unwrap();
        let s = super::tmux_sessions();
        let me = s.iter().find(|x| x["name"] == name).expect("session listed");
        assert_eq!(me["meta"]["agent"], "claude");
        let pid = me["pid"].as_u64().expect("pane pid") as u32;
        assert_eq!(super::tmux_pane_pid(name), Some(pid));
        assert!(super::pid_alive(pid as i64), "agent runs with no viewer attached");
        assert!(super::tmux_set_meta("evil; rm -rf ~".into(), serde_json::json!({})).is_err(), "names are validated");
        super::tmux(&["kill-session", "-t", name]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!super::pid_alive(pid as i64), "kill-session ends the agent");
        std::fs::remove_file(super::tmux_conf()).unwrap();
    }

    #[test]
    fn snapshot_recreates_the_screen() {
        // An inline-TUI-style stream: text, colours, a cursor-relative redraw over earlier lines.
        let mut a = vt100::Parser::new(10, 40, 0);
        a.process(b"line one\r\nline two\r\n\x1b[31mred\x1b[0m status\r\n");
        a.process(b"\x1b[2A\r\x1b[2Kline TWO redrawn\x1b[2B\r> prompt");
        a.process(b"\x1b[?2004h");   // bracketed paste on (an input mode the page would otherwise lose)
        let snap = super::screen_snapshot(&a);
        let mut b = vt100::Parser::new(10, 40, 0);
        b.process(&snap);
        assert_eq!(a.screen().contents(), b.screen().contents(), "visible text");
        assert_eq!(a.screen().cursor_position(), b.screen().cursor_position(), "cursor");
        assert!(b.screen().bracketed_paste(), "input mode restored");
        assert!(b.screen().contents().contains("line TWO redrawn") && !b.screen().contents().contains("line two"));

        // Full-screen app on the alternate screen: the snapshot puts the fresh terminal there too.
        let mut c = vt100::Parser::new(5, 20, 0);
        c.process(b"shell\x1b[?1049h\x1b[Hfullscreen app");
        let mut d = vt100::Parser::new(5, 20, 0);
        d.process(&super::screen_snapshot(&c));
        assert!(d.screen().alternate_screen());
        assert_eq!(c.screen().contents(), d.screen().contents());
    }

    #[test]
    fn claude_commands_unchanged_through_driver() {
        // Step 2a: the Claude driver must produce exactly the commands the app used before.
        let claude: serde_json::Value = serde_json::from_str(r#"{"start":"claude","resume":"claude --resume {session_id}","picker":"claude --resume"}"#).unwrap();
        let d = |n: &str| if n == "claude" { Ok(claude.clone()) } else { Err(format!("no driver {n}")) };
        let sid = "fba94756-71f6-40d7-8eaf-2585835be8db";
        let b = |m: &str| super::build_agent_command(m, &d).map(|spec| spec.map(|launch| launch.command));
        assert_eq!(b("claude").unwrap().unwrap(), "claude");
        assert_eq!(b("start:claude").unwrap().unwrap(), "claude");
        assert_eq!(b(&format!("resume:{sid}")).unwrap().unwrap(), format!("claude --resume {sid}"));
        assert_eq!(b(&format!("resume:claude:{sid}")).unwrap().unwrap(), format!("claude --resume {sid}"));
        assert_eq!(b("resume-picker").unwrap().unwrap(), "claude --resume");
        assert_eq!(b("picker:claude").unwrap().unwrap(), "claude --resume");
        assert!(b("shell").unwrap().is_none());
        assert!(b("resume:claude:abc;rm -rf ~").is_err(), "shell injection via session id");
        assert!(b("start:nope").is_err(), "unknown agent");
    }

    #[test]
    fn cached_json_follows_the_file() {
        let f = std::env::temp_dir().join(format!("cg-cache-{}.json", std::process::id()));
        std::fs::write(&f, r#"[{"name":"a"}]"#).unwrap();
        assert_eq!(super::read_cached(&f).unwrap()[0]["name"], "a");
        assert_eq!(super::read_cached(&f).unwrap()[0]["name"], "a");
        std::thread::sleep(std::time::Duration::from_millis(5));
        std::fs::write(&f, r#"[{"name":"bb"}]"#).unwrap();
        assert_eq!(super::read_cached(&f).unwrap()[0]["name"], "bb");
        std::fs::remove_file(f).unwrap();
    }

    #[test]
    fn host_name_is_not_a_title() {
        assert!(!super::is_title("Example-MacBook-Pro.local", "Example-MacBook-Pro.local", "Example-MacBook-Pro"));
        assert!(!super::is_title("Example-MacBook-Pro", "Example-MacBook-Pro.local", "Example-MacBook-Pro"));
        assert!(!super::is_title("  ", "h", "h"));
        assert!(super::is_title("Audit codebase", "Example-MacBook-Pro.local", "Example-MacBook-Pro"));
    }

    #[test]
    fn driver_icons_are_plain_drawings() {
        let dir = std::env::temp_dir().join(format!("cg-ic-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("icons")).unwrap();
        let w = |n: &str, s: &str| std::fs::write(dir.join("icons").join(n), s).unwrap();
        w("ok.svg", r#"<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>X</title><path d="M0 0h24v24z" fill="currentColor"/></svg>"#);
        w("script.svg", r#"<svg><script>alert(1)</script></svg>"#);
        w("onload.svg", r#"<svg onload="alert(1)"><path d="M0 0"/></svg>"#);
        w("link.svg", r#"<svg><a href="x"><path d="M0 0"/></a></svg>"#);
        w("img.svg", r#"<svg><image xlink:href="data:x"/></svg>"#);
        w("grad.svg", r##"<svg><defs><linearGradient id="g"><stop stop-color="#f00"/></linearGradient></defs><path d="M0 0" fill="url(#g)"/></svg>"##);
        w("remote.svg", r#"<svg><path d="M0 0" fill="url(https://x.io/a)"/></svg>"#);
        w("quoted.svg", r#"<svg><path d="M0 0" style="fill:url('data:x')"/></svg>"#);
        assert!(super::driver_icon(&dir, "icons/ok.svg").is_some());
        assert!(super::driver_icon(&dir, "icons/grad.svg").is_some());
        for bad in ["icons/remote.svg", "icons/quoted.svg", "icons/script.svg", "icons/onload.svg", "icons/link.svg", "icons/img.svg", "icons/../ok.svg", "ok.svg", "icons/missing.svg", "/etc/passwd"] {
            assert!(super::driver_icon(&dir, bad).is_none(), "{bad} should be refused");
        }
        // the shipped icons pass
        let real = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../drivers");
        for n in ["claude", "codex", "grok", "antigravity"] { assert!(super::driver_icon(&real, &format!("icons/{n}.svg")).is_some(), "{n}"); }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn onboarding_meta() {
        let names = vec!["Earn".to_string(), "Capital".to_string()];
        let mut p = serde_json::json!({"name": "a", "path": "/x", "onboard": true, "goal": "old"});
        super::apply_meta(&mut p, "Earn", "compound", "  Ship it.  ", &names).unwrap();
        assert_eq!(p, serde_json::json!({"name": "a", "path": "/x", "area": "Earn", "mode": "compound", "goal": "Ship it."}));
        // skip: nothing set, the card goes, empty fields are removed
        let mut q = serde_json::json!({"name": "b", "path": "/y", "onboard": true});
        super::apply_meta(&mut q, "", "", "", &names).unwrap();
        assert_eq!(q, serde_json::json!({"name": "b", "path": "/y"}));
        // refused, and nothing changes
        let before = p.clone();
        assert!(super::apply_meta(&mut p, "Fame", "", "", &names).is_err());
        assert!(super::apply_meta(&mut p, "", "hustle", "", &names).is_err());
        assert!(super::apply_meta(&mut p, "", "", "two\nlines", &names).is_err());
        assert!(super::apply_meta(&mut p, "", "", &"x".repeat(201), &names).is_err());
        assert_eq!(p, before);
    }

    #[test]
    fn new_project_gate() {
        let tmp = std::env::temp_dir().join(format!("cg-np-{}", std::process::id()));
        let home = tmp.join("home");
        for d in ["Code/a", "Code/b/a", ".ssh/x", "Code/.hidden"] { std::fs::create_dir_all(home.join(d)).unwrap(); }
        std::fs::write(home.join("Code/file.txt"), "x").unwrap();
        let h = std::fs::canonicalize(&home).unwrap();
        let none: Vec<serde_json::Value> = vec![];
        let (n, p) = super::check_new_project(&home.join("Code/a"), &home, &none).unwrap();
        assert_eq!(n, "a"); assert_eq!(p, h.join("Code/a").to_string_lossy());
        // same basename gets a suffix; same path is refused
        let ex = vec![serde_json::json!({"name": "a", "path": p})];
        assert_eq!(super::check_new_project(&home.join("Code/b/a"), &home, &ex).unwrap().0, "a 2");
        assert!(super::check_new_project(&home.join("Code/a"), &home, &ex).is_err());
        // refused: home itself, hidden folders, outside home, files, missing
        assert!(super::check_new_project(&home, &home, &none).is_err());
        assert!(super::check_new_project(&home.join(".ssh/x"), &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/.hidden"), &home, &none).is_err());
        assert!(super::check_new_project(&tmp, &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/file.txt"), &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/nope"), &home, &none).is_err());
        assert!(super::check_new_project(&home.join("Code/a/../../.ssh/x"), &home, &none).is_err());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn files_stay_inside_the_project() {
        let tmp = std::env::temp_dir().join(format!("cg-test-{}", std::process::id()));
        let home = tmp.join("home"); let proj = tmp.join("proj"); let outside = tmp.join("outside");
        for d in [&home, &proj.join("memos"), &outside] { std::fs::create_dir_all(d).unwrap(); }
        std::fs::write(proj.join("memos/a.md"), "# memo").unwrap();
        std::fs::write(outside.join("secret.txt"), "nope").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), proj.join("link.txt")).unwrap();
        let root = proj.to_string_lossy().to_string();
        let secondary = proj.join("memos");
        let config = serde_json::json!([{"name":"p","path":root,"also":[secondary]}]);
        std::fs::write(home.join("projects.json"), config.to_string()).unwrap();
        std::env::set_var("CHIROGRAPH_HOME", &home);
        assert_eq!(super::fs_read(secondary.to_string_lossy().into(), "a.md".into()).unwrap().text, "# memo");
        assert!(super::fs_read(secondary.to_string_lossy().into(), "../link.txt".into()).is_err());

        assert_eq!(super::fs_read(root.clone(), "memos/a.md".into()).unwrap().text, "# memo");
        assert!(super::fs_read(root.clone(), "../outside/secret.txt".into()).is_err(), "dot-dot escape");
        assert!(super::fs_read(root.clone(), "link.txt".into()).is_err(), "symlink escape");
        assert!(super::fs_read(root.clone(), outside.join("secret.txt").to_string_lossy().to_string()).is_err(), "absolute path");
        assert!(super::fs_read(outside.to_string_lossy().to_string(), "secret.txt".into()).is_err(), "unconfigured root");
        let names: Vec<String> = super::fs_list(root.clone(), "".into()).unwrap().into_iter().map(|e| e.name).collect();
        assert!(names.contains(&"memos".to_string()));

        // chirofile://: the same confinement, a fixed list of types, byte ranges
        use base64::Engine;
        let b64 = |r: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r);
        std::fs::write(proj.join("memos/clip.mp4"), b"0123456789").unwrap();
        std::fs::write(proj.join("memos/r p.html"), "<p>hi</p>").unwrap();
        std::fs::write(outside.join("leak.png"), b"png").unwrap();
        let (st, _, body) = super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), None);
        assert_eq!((st, body.as_slice()), (200, &b"0123456789"[..]));
        let (st, h, body) = super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), Some("bytes=2-5"));
        assert_eq!((st, body.as_slice()), (206, &b"2345"[..]));
        assert!(h.iter().any(|(k, v)| *k == "Content-Range" && v == "bytes 2-5/10"));
        assert_eq!(super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), Some("bytes=-3")).2, b"789");
        assert_eq!(super::serve_file(&format!("/{}/memos/clip.mp4", b64(&root)), Some("bytes=20-")).0, 416);
        let (st, h, _) = super::serve_file(&format!("/{}/memos/r%20p.html", b64(&root)), None);
        assert_eq!(st, 200, "percent-encoded name");
        assert!(h.iter().any(|(k, v)| *k == "Content-Security-Policy" && v.contains("sandbox")), "html is sandboxed");
        assert_eq!(super::serve_file(&format!("/{}/memos/a.md", b64(&root)), None).0, 415, "not a rendered type");
        assert_eq!(super::serve_file(&format!("/{}/../outside/leak.png", b64(&root)), None).0, 403, "dot-dot escape");
        assert_eq!(super::serve_file(&format!("/{}/%2E%2E/outside/leak.png", b64(&root)), None).0, 403, "encoded dot-dot");
        assert_eq!(super::serve_file(&format!("/{}/leak.png", b64(&outside.to_string_lossy())), None).0, 403, "unconfigured root");
        // ⌘P's file list: inside the project only, no symlinked escapes, no skipped folders; other hidden folders are listed
        std::fs::create_dir_all(proj.join(".git")).unwrap(); std::fs::write(proj.join(".git/config"), "x").unwrap();
        std::fs::create_dir_all(proj.join(".chirograph")).unwrap(); std::fs::write(proj.join(".chirograph/logo.html"), "x").unwrap();
        std::fs::create_dir_all(proj.join(".cache/x")).unwrap(); std::fs::write(proj.join(".cache/x/blob"), "x").unwrap();
        std::fs::create_dir_all(proj.join("node_modules/m")).unwrap(); std::fs::write(proj.join("node_modules/m/i.js"), "x").unwrap();
        let all = super::walk_project(&root).unwrap();
        assert!(all.contains(&"memos/a.md".to_string()) && all.contains(&"memos/clip.mp4".to_string()));
        assert!(!all.iter().any(|f| f.starts_with(".git/") || f.starts_with("node_modules") || f.starts_with(".cache") || f == "link.txt"), "{all:?}");
        assert!(all.contains(&".chirograph/logo.html".to_string()), "hidden folders are listed: {all:?}");
        assert!(super::walk_project(&outside.to_string_lossy()).is_err(), "unconfigured root");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn chrono_like_matches_known_dates() {
        assert_eq!(super::chrono_like(0), "1970-01-01T00:00:00Z");
        assert_eq!(super::chrono_like(1797261381009), "2026-12-14T15:16:21Z");
        assert_eq!(super::chrono_like(951782400000), "2000-02-29T00:00:00Z");
    }
}
