use serde_json::{json, Value};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

// Only consume files created with the helper's exact naming convention (hooks/src/request.rs), inside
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
        if !matches!(kind, "open" | "run" | "browse")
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

fn drop_dir() -> String {
    format!("/tmp/chirograph-{}", unsafe { libc::getuid() })
}

pub fn pending(since: u64) -> Result<Vec<Value>, String> {
    take(Path::new(&drop_dir()), since).map_err(|e| e.to_string())
}

// The app's answer to a request that carried a reply token (`chirograph open` waits for it), so the sender can
// report what happened instead of assuming. Same private directory and checks as `take`.
fn answer_in(dir: &Path, token: &str, answer: &Value) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if token.len() != 16 || !token.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let md = dir.symlink_metadata()?;
    if !md.is_dir() || md.uid() != unsafe { libc::getuid() } || md.mode() & 0o077 != 0 {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let body = answer.to_string();
    if body.len() > 2048 {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let tmp = dir.join(format!(".reply-{token}.tmp"));
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    f.write_all(body.as_bytes())?;
    std::fs::rename(&tmp, dir.join(format!("reply-{token}.json")))
}

pub fn answer(token: &str, answer: &Value) -> Result<(), String> {
    answer_in(Path::new(&drop_dir()), token, answer).map_err(|e| e.to_string())
}

#[test]
fn answers_only_valid_tokens_in_the_private_directory() {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("cg-answers-{}", std::process::id()));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    answer_in(&dir, "abcdEFGH12345678", &json!({"where":"beside"})).unwrap();
    let got: Value = serde_json::from_slice(&std::fs::read(dir.join("reply-abcdEFGH12345678.json")).unwrap()).unwrap();
    assert_eq!(got["where"], "beside");
    for bad in ["../../etc/x", "short", "abcdEFGH1234567/"] {
        assert!(answer_in(&dir, bad, &json!({})).is_err(), "{bad} should be refused");
    }
    std::fs::remove_dir_all(dir).unwrap();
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
        ("browse", 3, "web00001"),
    ] {
        std::fs::write(
            dir.join(format!("{kind}-request-{ts}-{id}.json")),
            json!({"ts":ts}).to_string(),
        )
        .unwrap();
    }
    let batch = take(&dir, 2).unwrap();
    assert_eq!(batch.len(), 3);
    assert_eq!(batch[0]["kind"], "open");
    assert_eq!(batch[1]["kind"], "open");
    assert_eq!(batch[2]["kind"], "browse");
    assert!(take(&dir, 2).unwrap().is_empty());
    std::fs::remove_dir(dir).unwrap();
}
