use serde_json::{json, Value};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

// Only consume files created with request.sh's exact naming convention, inside
// this user's private drop directory. Old requests must never be replayed.
fn take(dir: &Path, since: u64) -> std::io::Result<Vec<Value>> {
    let md = match dir.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        other => other?,
    };
    if !md.is_dir() || md.uid() != unsafe { libc::getuid() } || md.mode() & 0o077 != 0 {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir)?.flatten() {
        let name = entry.file_name();
        let Some((kind, suffix)) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|s| s.split_once("-request-"))
        else {
            continue;
        };
        let Some((ts, id)) = suffix.split_once('-') else {
            continue;
        };
        if !matches!(kind, "open" | "run")
            || id.len() != 8
            || !id.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            continue;
        }
        let Ok(ts) = ts.parse::<u64>() else { continue };
        if !entry.file_type()?.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        let Ok(payload) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if payload["ts"] != ts || std::fs::remove_file(entry.path()).is_err() {
            continue;
        }
        if ts >= since {
            out.push(json!({"kind":kind,"payload":payload}));
        }
    }
    out.sort_by_key(|r| r["payload"]["ts"].as_u64());
    Ok(out)
}

pub fn pending(since: u64) -> Result<Vec<Value>, String> {
    let dir = format!("/tmp/chirograph-{}", unsafe { libc::getuid() });
    take(Path::new(&dir), since).map_err(|e| e.to_string())
}

#[test]
fn consumes_distinct_requests_once_without_replaying_stale_commands() {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("cg-requests-{}", std::process::id()));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    for (kind, ts, id) in [
        ("run", 1, "old00000"),
        ("open", 2, "file0001"),
        ("open", 2, "file0002"),
    ] {
        std::fs::write(
            dir.join(format!("{kind}-request-{ts}-{id}.json")),
            json!({"ts":ts}).to_string(),
        )
        .unwrap();
    }
    let batch = take(&dir, 2).unwrap();
    assert_eq!(batch.len(), 2);
    assert!(batch.iter().all(|r| r["kind"] == "open"));
    assert!(take(&dir, 2).unwrap().is_empty());
    std::fs::remove_dir(dir).unwrap();
}
