//! The tmux host (D-029): agent sessions live in tmux, so quitting or restarting the app never ends them.

use super::*;

// ---------- tmux host (D-029): agent sessions live in tmux, so quitting or restarting the app never kills them ----------

#[cfg(not(test))]
pub(crate) const TMUX_SOCKET: &str = "chirograph";
#[cfg(test)]
pub(crate) const TMUX_SOCKET: &str = "chirograph-tests";
pub(crate) const TMUX_CONF: &str = "# Written by Chirograph at launch (D-029). Agent sessions run here so they outlive the app.
# tmux stays invisible: no status bar, no prefix key (it never steals a keystroke), no Esc delay.
set -g prefix None
set -g prefix2 None
unbind-key C-b
set -g status off
set -s escape-time 0
set -g history-limit 50000
set -g mouse on
set -g focus-events on
set -s extended-keys on
set -g allow-passthrough on
set -g window-size latest
set -g aggressive-resize on
set -g default-terminal tmux-256color
set -as terminal-features ',xterm-256color:RGB:hyperlinks:clipboard:extkeys'
set -g exit-empty on
# A mouse selection is copied to the Mac clipboard.
bind -T copy-mode MouseDragEnd1Pane send -X copy-pipe-and-cancel pbcopy
bind -T copy-mode-vi MouseDragEnd1Pane send -X copy-pipe-and-cancel pbcopy
";

/// The tmux that hosts agent sessions (D-029), first found of: CHIROGRAPH_TMUX; the copy bundled beside the app's
/// executable (D-052); this source tree's build (app/vendor/tmux/build.sh); then Homebrew's. Found once per process.
pub(crate) fn tmux_bin() -> Option<&'static str> {
    static BIN: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        let triple = if cfg!(target_arch = "aarch64") { "aarch64-apple-darwin" } else { "x86_64-apple-darwin" };
        let beside = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join("tmux")));
        let built = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries").join(format!("tmux-{triple}"));
        std::env::var("CHIROGRAPH_TMUX").ok().filter(|s| !s.is_empty()).map(std::path::PathBuf::from).into_iter()
            .chain(beside).chain([built, "/opt/homebrew/bin/tmux".into(), "/usr/local/bin/tmux".into()])
            .find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
    }).as_deref()
}

pub(crate) fn tmux_conf() -> std::path::PathBuf {
    #[cfg(test)]
    let f = std::env::temp_dir().join(format!("cg-tmux-{}.conf", std::process::id()));
    #[cfg(not(test))]
    let f = wb_home().join("tmux.conf");
    if std::fs::read_to_string(&f).ok().as_deref() != Some(TMUX_CONF) {
        let _ = std::fs::create_dir_all(f.parent().unwrap());
        let _ = std::fs::write(&f, TMUX_CONF);
    }
    f
}

/// Run a tmux command against Chirograph's private server.
pub(crate) fn tmux(args: &[&str]) -> Result<String, String> {
    let bin = tmux_bin().ok_or("tmux is not installed")?;
    let conf = tmux_conf();
    let out = std::process::Command::new(bin).args(["-L", TMUX_SOCKET, "-f"]).arg(&conf).args(args)
        .output().map_err(|e| e.to_string())?;
    if !out.status.success() { return Err(String::from_utf8_lossy(&out.stderr).trim().to_string()) }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

pub(crate) fn tmux_attach_cmd(name: &str) -> Result<CommandBuilder, String> {
    let bin = tmux_bin().ok_or("tmux is not installed")?;
    let mut c = CommandBuilder::new(bin);
    c.arg("-L"); c.arg(TMUX_SOCKET); c.arg("-f"); c.arg(tmux_conf()); c.args(["attach-session", "-t", name]);
    Ok(c)
}

pub(crate) fn tmux_pane_pid(name: &str) -> Option<u32> {
    tmux(&["display-message", "-p", "-t", name, "#{pane_pid}"]).ok().and_then(|s| s.trim().parse().ok())
}

pub(crate) fn valid_tmux_name(n: &str) -> bool {
    n.starts_with("cg-") && n.len() < 80 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Agent sessions still running in tmux, for re-attaching after an app restart.
#[tauri::command(async)]
pub(crate) fn tmux_sessions() -> Vec<serde_json::Value> {
    let Ok(out) = tmux(&["list-sessions", "-F", "#{session_name}\t#{pane_pid}\t#{@cg_meta}"]) else { return vec![] };
    out.lines().filter_map(|l| {
        let mut f = l.splitn(3, '\t');
        let (name, pid, meta) = (f.next()?, f.next()?, f.next().unwrap_or(""));
        if !valid_tmux_name(name) { return None }
        Some(serde_json::json!({ "name": name, "pid": pid.parse::<u32>().ok(),
            "meta": serde_json::from_str::<serde_json::Value>(meta).unwrap_or(serde_json::Value::Null) }))
    }).collect()
}

/// The title each agent pane has set for itself (OSC 0/2, kept by tmux as pane_title), by tmux session name.
/// One tmux call; polled with the session list so the rail can name sessions the way the agent does.
#[tauri::command(async)]
pub(crate) fn tmux_titles() -> std::collections::HashMap<String, String> {
    let Ok(out) = tmux(&["list-panes", "-a", "-F", "#{session_name}\t#{pane_title}\t#{host}\t#{host_short}"]) else { return Default::default() };
    out.lines().filter_map(|l| {
        let mut f = l.split('\t');
        let (name, title, host, short) = (f.next()?, f.next()?, f.next().unwrap_or(""), f.next().unwrap_or(""));
        (valid_tmux_name(name) && is_title(title, host, short)).then(|| (name.to_string(), title.chars().take(200).collect()))
    }).collect()
}

/// A pane title the agent set. tmux starts every pane titled with the host name, so an agent that never sets a
/// title (Antigravity) would otherwise be named after the machine.
pub(crate) fn is_title(title: &str, host: &str, short: &str) -> bool {
    let t = title.trim();
    !t.is_empty() && t != host && t != short
}

/// Keep a tmux session's metadata current (e.g. the agent's session id once it's known).
#[tauri::command]
pub(crate) fn tmux_set_meta(name: String, meta: serde_json::Value) -> Result<(), String> {
    if !valid_tmux_name(&name) { return Err("bad tmux session name".into()) }
    tmux(&["set-option", "-t", &name, "@cg_meta", &meta.to_string()]).map(|_| ())
}
