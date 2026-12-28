//! Python semantics the hook's output depends on, reproduced so the compiled hook writes what the Python one did.
use serde_json::Value;

/// jq's `//` and the Python hook's `present`: null and false count as missing.
pub fn present(v: &Value) -> bool {
    !matches!(v, Value::Null | Value::Bool(false))
}

/// Python truthiness of a JSON value.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map_or(true, |f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

/// `v in (None, False, "", [], {})`: in Python 0 == False, so a zero counts as empty too.
pub fn py_empty(v: &Value) -> bool {
    !truthy(v)
}

/// Python's `json.dumps(v)` with default settings (", " and ": " separators, ASCII only), for rule keys.
pub fn dumps_default(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => if *b { "true".into() } else { "false".into() },
        Value::Number(n) => {
            if let Some(f) = n.as_f64().filter(|_| n.is_f64()) { py_float(f) } else { n.to_string() }
        }
        Value::String(s) => ascii_string(s),
        Value::Array(a) => format!("[{}]", a.iter().map(dumps_default).collect::<Vec<_>>().join(", ")),
        Value::Object(o) => format!("{{{}}}", o.iter().map(|(k, x)| format!("{}: {}", ascii_string(k), dumps_default(x))).collect::<Vec<_>>().join(", ")),
    }
}

fn py_float(f: f64) -> String {
    if f.fract() == 0.0 && f.abs() < 1e16 { format!("{f:.1}") } else { format!("{f}") }
}

fn ascii_string(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""), '\\' => out.push_str("\\\\"), '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"), '\t' => out.push_str("\\t"), '\u{8}' => out.push_str("\\b"), '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 || (c as u32) > 0x7e => {
                let mut buf = [0u16; 2];
                for u in c.encode_utf16(&mut buf) { out.push_str(&format!("\\u{u:04x}")) }
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// `s[:n]`: the first n characters (code points), not bytes.
pub fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// `os.path.basename`.
pub fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

/// `str.split()` with no argument.
pub fn split_ws(s: &str) -> Vec<&str> {
    s.split(|c: char| c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)).filter(|t| !t.is_empty()).collect()
}

/// `str.strip()` with no argument.
pub fn strip(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c))
}

/// Python's type name for `type(v).__name__` of a JSON-decoded value.
pub fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "NoneType",
        Value::Bool(_) => "bool",
        Value::Number(n) => if n.is_f64() { "float" } else { "int" },
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
    }
}
