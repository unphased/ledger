use serde_json::{Value, json};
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
        // Turn inputs, like turns themselves, must not affect the TS parity
        // projection. Inject one after every row without changing the goldens.
        let with_inputs = transcript
            .lines()
            .enumerate()
            .map(|(i, line)| format!("{line}\n{}", json!({
                "type":"attachment", "uuid":format!("queued-{i}"),
                "attachment":{"type":"queued_command","commandMode":"prompt","prompt":"Mid-turn question"}
            })))
            .collect::<Vec<_>>()
            .join("\n");
        normalize(&mut expected);
        for source in [&transcript, &with_inputs] {
            let mut actual = agent_ledger::snapshot(source, &log, "transcript", &path);
            normalize(&mut actual);
            if actual != expected {
                failed.push(path.clone());
            }
        }
    }
    assert!(failed.is_empty(), "snapshot mismatches: {failed:?}");
}
