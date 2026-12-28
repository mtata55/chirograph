//! Where the helper's files are. Nothing is hard-coded to a checkout: the drivers folder is CHIROGRAPH_DRIVERS
//! if set, else the nearest `drivers/` (with a claude.json) beside or above the helper binary.
use std::path::{Path, PathBuf};

pub fn home() -> PathBuf {
    match std::env::var("CHIROGRAPH_HOME") {
        Ok(h) if !h.is_empty() => PathBuf::from(h),
        _ => PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/".into())).join(".chirograph"),
    }
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.canonicalize().ok()?.parent().map(Path::to_path_buf)
}

/// The nearest folder named `name` that holds `marker`, at or above the helper binary.
fn find_up(name: &str, marker: &str) -> Option<PathBuf> {
    let mut d = exe_dir();
    while let Some(dir) = d {
        let c = dir.join(name);
        if c.join(marker).is_file() { return Some(c) }
        d = dir.parent().map(Path::to_path_buf);
    }
    None
}

pub fn drivers() -> Option<PathBuf> {
    match std::env::var("CHIROGRAPH_DRIVERS") {
        Ok(d) if !d.is_empty() => Some(PathBuf::from(d)),
        _ => find_up("drivers", "claude.json"),
    }
}

/// The Python summariser (D-049), if this install has it: it stays Python for now (D-052).
pub fn summariser() -> Option<PathBuf> {
    find_up("hooks", "chirograph-summarise").map(|h| h.join("chirograph-summarise"))
}
