// The Overview, session picker and file rail consume the same append-only hook log.
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

#[derive(Default, Clone, Serialize)]
pub struct Touched {
    rel: String,
    edited: bool,
    last: String,
    count: u64,
}

#[derive(Clone, Serialize)]
pub struct Prompt {
    ts: String,
    text: String,
    words: Vec<String>,
}

#[derive(Default)]
struct Index {
    identity: (u64, u64),
    offset: u64,
    prompts: Vec<(PathBuf, String, Prompt)>, // cwd, session id, hook excerpt in log order
    files: HashMap<PathBuf, Touched>,
    sessions: HashMap<(String, String), String>,
}

impl Index {
    fn refresh(&mut self, path: &Path) -> io::Result<()> {
        let file = match std::fs::File::open(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                *self = Self::default();
                return Ok(());
            }
            other => other?,
        };
        let meta = file.metadata()?;
        let identity = (meta.dev(), meta.ino());
        if identity != self.identity || meta.len() < self.offset {
            *self = Self {
                identity,
                ..Default::default()
            };
        }
        if self.offset == meta.len() {
            return Ok(());
        }
        let mut reader = BufReader::new(file);
        reader.seek(SeekFrom::Start(self.offset))?;
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line)?;
            // Retry a partial final record from the same offset next time.
            if line.last() != Some(&b'\n') {
                break;
            }
            if let Ok(event) = serde_json::from_slice(&line) {
                self.record(event);
            }
            self.offset += n as u64;
        }
        Ok(())
    }

    fn record(&mut self, event: Value) {
        let ts = event["ts"].as_str().unwrap_or_default();
        let cwd = event["cwd"].as_str().unwrap_or_default();
        if let Some(sid) = event["session_id"].as_str() {
            if event["type"] == "prompt"
                || (event["type"].is_null() && event["event"] == "UserPromptSubmit")
            {
                if let Some(text) = event["detail"]["prompt"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                {
                    self.prompts.push((
                        cwd.into(),
                        sid.into(),
                        Prompt {
                            ts: ts.into(),
                            words: vec![],
                            text: text.chars().take(120).collect(),
                        },
                    ));
                }
            }
            let last = self.sessions.entry((cwd.into(), sid.into())).or_default();
            if ts > last.as_str() {
                *last = ts.into();
            }
        }
        let d = &event["detail"];
        let legacy = event["type"].is_null() && event["event"] == "PostToolUse";
        if event["type"] != "tool:post" && !legacy {
            return;
        }
        let edited = match d["op"].as_str() {
            Some("edit") => true,
            Some("read") => false,
            None if legacy => match d["tool"].as_str() {
                Some("Edit" | "Write" | "MultiEdit" | "NotebookEdit") => true,
                Some("Read") => false,
                _ => return,
            },
            _ => return,
        };
        let paths = d["paths"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(&d["path"]));
        for path in paths.iter().filter_map(Value::as_str) {
            let full = Path::new(cwd).join(path);
            if !full.is_absolute() || path.is_empty() {
                continue;
            }
            let t = self.files.entry(full).or_default();
            t.edited |= edited;
            t.count += 1;
            if ts > t.last.as_str() {
                t.last = ts.into();
            }
        }
    }

    fn excerpts(&self, roots: &[&str]) -> HashMap<String, Vec<Prompt>> {
        let mut out = HashMap::<String, Vec<Prompt>>::new();
        for (cwd, sid, prompt) in self.prompts.iter().rev() {
            if roots.iter().any(|root| cwd.starts_with(root)) {
                out.entry(sid.clone()).or_default().push(prompt.clone());
            }
        }
        out
    }

    fn touched(&self, root: &Path, base: &Path) -> Vec<Touched> {
        let mut rows = Vec::new();
        for (path, t) in &self.files {
            if !path.starts_with(root) && !path.starts_with(base) {
                continue;
            }
            let Ok(real) = path.canonicalize() else {
                continue;
            };
            let Ok(rel) = real.strip_prefix(base) else {
                continue;
            };
            rows.push(Touched {
                rel: rel.to_string_lossy().into(),
                ..t.clone()
            });
        }
        rows.sort_by(|a, b| b.last.cmp(&a.last).then(a.rel.cmp(&b.rel)));
        rows.truncate(30);
        rows
    }
}

fn query<T>(read: impl FnOnce(&Index) -> T) -> Result<T, String> {
    static INDEX: LazyLock<Mutex<Index>> = LazyLock::new(Default::default);
    let mut index = INDEX.lock().unwrap();
    index
        .refresh(&super::wb_home().join("events.jsonl"))
        .map_err(|e| e.to_string())?;
    Ok(read(&index))
}

pub fn touched(root: &Path, base: &Path) -> Result<Vec<Touched>, String> {
    query(|index| index.touched(root, base))
}

// Feed only scoped prompt text to grep, one line per excerpt. Keep ids, dates,
// commands and file paths out of the searchable text. No shell or temporary files.
fn grep_prompts(
    mut groups: HashMap<String, Vec<Prompt>>,
    words: &[String],
) -> Result<HashMap<String, Vec<Prompt>>, String> {
    use std::process::{Command, Stdio};
    let mut lines = String::new();
    let mut rows = Vec::new();
    for prompt in groups.values_mut().flatten() {
        lines.push_str(&prompt.text.replace(['\n', '\r', '\0'], " ").to_lowercase());
        lines.push('\n');
        rows.push(prompt);
    }
    if rows.is_empty() {
        return Ok(groups);
    }
    for word in words {
        let mut child = Command::new("/usr/bin/grep")
            .env("LC_ALL", "C")
            .args(["-nF", "-e", &word.to_lowercase()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut input = child.stdin.take().unwrap();
        // Drain stdout while writing so a large result cannot fill both pipes.
        let bytes = lines.as_bytes();
        let output = std::thread::scope(|scope| -> io::Result<_> {
            let writer = scope.spawn(move || input.write_all(bytes));
            let result = child.wait_with_output()?;
            writer.join().unwrap()?;
            Ok(result)
        })
        .map_err(|e| e.to_string())?;
        if output.status.code() == Some(1) {
            continue;
        }
        if !output.status.success() {
            return Err("grep failed".into());
        }
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let n = line
                .split_once(':')
                .and_then(|(n, _)| n.parse::<usize>().ok())
                .and_then(|n| n.checked_sub(1))
                .ok_or("Invalid grep result")?;
            rows.get_mut(n)
                .ok_or("Invalid grep line")?
                .words
                .push(word.clone());
        }
    }
    groups.retain(|_, prompts| {
        prompts.retain(|p| !p.words.is_empty());
        !prompts.is_empty()
    });
    Ok(groups)
}

pub fn prompts(roots: &[&str], words: Vec<String>) -> Result<HashMap<String, Vec<Prompt>>, String> {
    if words.is_empty() {
        return Ok(HashMap::new());
    }
    if words.len() > 32
        || words
            .iter()
            .any(|w| w.is_empty() || w.len() > 512 || w.contains(char::is_whitespace))
    {
        return Err("Invalid search terms".into());
    }
    // Release the shared event index before starting any processes.
    grep_prompts(query(|index| index.excerpts(roots))?, &words)
}

pub fn counts(roots: &[(&str, &str)], since: &str) -> Result<HashMap<String, u32>, String> {
    query(|index| {
        let mut seen: HashMap<&str, HashSet<&str>> = HashMap::new();
        for ((cwd, sid), ts) in &index.sessions {
            if ts.as_str() < since {
                continue;
            }
            if let Some((name, _)) = roots
                .iter()
                .filter(|(_, p)| Path::new(cwd).starts_with(p))
                .max_by_key(|(_, p)| p.len())
            {
                seen.entry(name).or_default().insert(sid);
            }
        }
        seen.into_iter()
            .map(|(n, set)| (n.to_owned(), set.len() as u32))
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn prompt_history_is_scoped_newest_first_and_excludes_tool_input() {
        let mut index = Index::default();
        for (cwd, kind, text) in [
            ("/a", "prompt", "first"),
            ("/a/sub", "prompt", "second"),
            ("/abc", "prompt", "outside"),
            ("/a", "tool:post", "ignored"),
        ] {
            index.record(serde_json::json!({"session_id":"one","ts":"2026-01-02T23:10:00Z","cwd":cwd,"type":kind,"detail":{"prompt":text}}));
        }
        index.record(serde_json::json!({"session_id":"two","cwd":"/other","event":"UserPromptSubmit","detail":{"prompt":"x".repeat(140)}}));
        let hits = index.excerpts(&["/a", "/other"]);
        assert_eq!(
            hits["one"]
                .iter()
                .map(|p| p.text.as_str())
                .collect::<Vec<_>>(),
            ["second", "first"]
        );
        assert_eq!(hits["one"][0].ts, "2026-01-02T23:10:00Z");
        assert_eq!(hits["two"][0].text.len(), 120);
        assert!(index.excerpts(&[]).is_empty());
    }

    #[test]
    fn grep_matches_literal_words_per_prompt() {
        let mut index = Index::default();
        for (id, text) in [
            ("a", "Travel\nplans"),
            ("a", "Budget [x]"),
            ("b", "unrelated"),
        ] {
            index.record(serde_json::json!({"session_id":id,"cwd":"/p","type":"prompt","detail":{"prompt":text}}));
        }
        let hits = grep_prompts(
            index.excerpts(&["/p"]),
            &["TRAV".into(), "[x]".into(), "-v".into(), "missing".into()],
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits["a"][0].words, ["[x]"]);
        assert_eq!(hits["a"][1].words, ["TRAV"]);
    }

    #[test]
    fn only_completed_operations_count() {
        let mut index = Index::default();
        for kind in ["tool:pre", "tool:failed", "permission"] {
            index.record(
                serde_json::json!({"type":kind,"cwd":"/a","detail":{"op":"edit","path":"one"}}),
            );
        }
        assert!(index.files.is_empty());
        index.record(serde_json::json!({"type":"tool:post","cwd":"/a","detail":{"op":"edit","path":"one","paths":["one","two"]}}));
        assert_eq!(index.files.len(), 2);
        assert_eq!(index.files[Path::new("/a/one")].count, 1);
        index.record(
            serde_json::json!({"event":"PostToolUse","detail":{"tool":"Read","path":"/a/legacy"}}),
        );
        assert!(!index.files[Path::new("/a/legacy")].edited);
    }

    #[test]
    fn reads_complete_records_once_and_resets_on_truncation() {
        let path = std::env::temp_dir().join(format!("cg-log-{}", std::process::id()));
        let mut f = std::fs::File::create_new(&path).unwrap();
        let mut index = Index::default();
        write!(
            f,
            "{}",
            serde_json::json!({"type":"tool:post","detail":{"op":"read","path":"/one"}})
        )
        .unwrap();
        index.refresh(&path).unwrap();
        assert!(index.files.is_empty());
        writeln!(f).unwrap();
        index.refresh(&path).unwrap();
        index.refresh(&path).unwrap();
        assert_eq!(index.files[Path::new("/one")].count, 1);
        f.set_len(0).unwrap();
        index.refresh(&path).unwrap();
        assert!(index.files.is_empty());
        std::fs::remove_file(path).unwrap();
    }
}
