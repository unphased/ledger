use serde_json::{Value, json};

/// Replay Claude JSONL and its optional session log into the portable snapshot.
pub fn snapshot(_transcript: &str, _log: &str, _session_id: &str, _path: &str) -> Value {
    json!({})
}
