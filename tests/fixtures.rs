use serde_json::Value;
use std::{fs, path::Path};

// TS remains the oracle for exchange/item replay, not Rust-only turn metadata.
fn normalize(snapshot: &mut Value) {
    snapshot.as_object_mut().unwrap().remove("anomalies");
    if let Some(exchanges) = snapshot.get_mut("exchanges").and_then(Value::as_array_mut) {
        for exchange in exchanges {
            if let Some(object) = exchange.as_object_mut() {
                for key in ["turns", "finalId", "finalLast"] {
                    object.remove(key);
                }
            }
        }
    }
    if let Some(items) = snapshot.get_mut("items").and_then(Value::as_array_mut) {
        for history in items
            .iter_mut()
            .filter_map(|item| item.get_mut("history"))
            .filter_map(Value::as_array_mut)
        {
            for event in history {
                if let Some(object) = event.as_object_mut() {
                    object.remove("k");
                }
            }
        }
    }
}

#[test]
fn snapshots_match_typescript() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut cases: Vec<_> = fs::read_dir(root.join("fixtures"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    cases.sort();
    assert!(!cases.is_empty());
    let mut failed = Vec::new();
    for case in cases {
        let transcript = fs::read_to_string(case.join("transcript.jsonl")).unwrap();
        let log = fs::read_to_string(case.join("log.jsonl")).unwrap_or_default();
        let path = format!(
            "fixtures/{}/transcript.jsonl",
            case.file_name().unwrap().to_str().unwrap()
        );
        let mut expected: Value =
            serde_json::from_str(&fs::read_to_string(case.join("expected.json")).unwrap()).unwrap();
        let mut actual = agent_ledger::snapshot(&transcript, &log, "transcript", &path);
        normalize(&mut expected);
        normalize(&mut actual);
        if actual != expected {
            failed.push(path);
        }
    }
    assert!(failed.is_empty(), "snapshot mismatches: {failed:?}");
}
