//! Agent drivers (D-019, D-051): launch commands and icons, read from the repository's drivers/ folder.

// ---------- agent drivers (docs/agent-drivers.md) ----------

/// CHIROGRAPH_DRIVERS if set, else the drivers this app ships (D-058): in a built app its Resources, in a dev build
/// the source tree's (D-051), so a clone works wherever it lives.
pub(crate) fn drivers_dir() -> std::path::PathBuf {
    if let Ok(d) = std::env::var("CHIROGRAPH_DRIVERS") { return d.into() }
    crate::parts::shipped("drivers")
}

pub(crate) fn load_driver(name: &str) -> Result<serde_json::Value, String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
        return Err(format!("bad agent name: {name}"));
    }
    let t = std::fs::read_to_string(drivers_dir().join(format!("{name}.json"))).map_err(|_| format!("no driver for agent '{name}'"))?;
    serde_json::from_str(&t).map_err(|e| format!("driver {name}: {e}"))
}

pub(crate) struct Launch { pub(crate) command: String, pub(crate) hosted: bool }

/// Pure: build the shell command for a mode from a driver's templates.
///   start:<agent> · resume:<agent>:<session_id> · picker:<agent>
///   legacy (Claude-only callers): "claude" · "resume:<uuid>" · "resume-picker"
/// Returns Ok(None) for modes that aren't agent sessions (shell, selftest).
pub(crate) fn build_agent_command(mode: &str, driver_for: &dyn Fn(&str) -> Result<serde_json::Value, String>) -> Result<Option<Launch>, String> {
    let (agent, kind, sid) = if mode == "claude" { ("claude", "start", None) }
        else if mode == "resume-picker" { ("claude", "picker", None) }
        else if let Some(rest) = mode.strip_prefix("start:") { (rest, "start", None) }
        else if let Some(rest) = mode.strip_prefix("picker:") { (rest, "picker", None) }
        else if let Some(rest) = mode.strip_prefix("resume:") {
            match rest.split_once(':') { Some((a, id)) => (a, "resume", Some(id)), None => ("claude", "resume", Some(rest)) }
        } else { return Ok(None) };
    let d = driver_for(agent)?;
    let tpl = d[kind].as_str().ok_or(format!("driver {agent} has no '{kind}' command"))?;
    let command = if let Some(id) = sid {
        // Session ids are interpolated into a shell command: allow only id-shaped strings.
        if id.is_empty() || id.len() > 80 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err("bad session id".into());
        }
        tpl.replace("{session_id}", id)
    } else { tpl.to_string() };
    let hosted = d["capabilities"].as_array().is_some_and(|a| !a.is_empty());
    Ok(Some(Launch { command, hosted }))
}

/// Installed drivers, for the UI: name, family, capabilities, and whether the agent has its own session picker.
#[tauri::command(async)]
pub(crate) fn drivers() -> Vec<serde_json::Value> {
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(drivers_dir()) else { return out };
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().to_string();
        let Some(name) = n.strip_suffix(".json") else { continue };
        if let Ok(d) = load_driver(name) {
            let icon = d["icon"].as_str().and_then(|rel| driver_icon(&drivers_dir(), rel));
            out.push(serde_json::json!({ "name": d["name"], "family": d["family"], "capabilities": d["capabilities"], "picker": d["picker"].is_string(), "icon": icon }));
        }
    }
    out.sort_by(|a, b| (a["name"] != "claude").cmp(&(b["name"] != "claude")).then(a["name"].as_str().cmp(&b["name"].as_str())));
    out
}

/// A driver's icon: an SVG file under `<drivers>/icons/`, returned as markup for the UI to inline.
/// Only plain drawings pass: svg, g, path, circle, rect, title, nothing that runs or links. Anything else is
/// None, and the UI falls back to the agent's name as a text tag.
pub(crate) fn driver_icon(dir: &std::path::Path, rel: &str) -> Option<String> {
    let name = rel.strip_prefix("icons/")?;
    if name.is_empty() || !name.ends_with(".svg") || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') || name.contains("..") { return None }
    let svg = std::fs::read_to_string(dir.join("icons").join(name)).ok()?;
    if svg.len() > 16_000 { return None }
    let lower = svg.to_ascii_lowercase();
    if ["script", "href", "javascript:", "foreignobject", "<style", "<!"].iter().any(|b| lower.contains(b)) { return None }
    // Coloured logos reference their own gradients, masks and filters; any other url() could load something.
    if lower.split("url(").skip(1).any(|rest| !rest.trim_start_matches(['"', '\'']).starts_with('#')) { return None }
    let tags_ok = lower.split('<').skip(1).all(|t| {
        let tag: String = t.trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        ["svg", "g", "path", "circle", "rect", "title", "defs", "lineargradient", "radialgradient", "stop", "mask",
         "filter", "feblend", "feflood", "fegaussianblur"].contains(&tag.as_str())
    });
    let attrs_ok = !lower.split(|c: char| c.is_whitespace()).any(|w| w.starts_with("on"));
    (tags_ok && attrs_ok && lower.trim_start().starts_with("<svg")).then_some(svg)
}
