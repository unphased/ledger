use serde_json::{Value, json};
use std::{fs, path::Path};

#[test]
fn snapshots_match_rust_goldens() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut cases: Vec<_> = fs::read_dir(root.join("fixtures"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|case| {
            case.join("transcript.jsonl").is_file() && case.join("expected.json").is_file()
        })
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
        let expected: Value =
            serde_json::from_str(&fs::read_to_string(case.join("expected.json")).unwrap()).unwrap();
        let mut actual = agent_ledger::snapshot(&transcript, &log, "transcript", &path);
        // These historical goldens predate pending metadata and the revised thread view.
        // The current thread projection is covered separately in view_model.rs.
        for exchange in actual["exchanges"].as_array_mut().unwrap() {
            exchange.as_object_mut().unwrap().remove("pendingReason");
            exchange.as_object_mut().unwrap().remove("interruptedBy");
        }
        let mut legacy_threads: Vec<Value> = Vec::new();
        for exchange in actual["exchanges"].as_array().unwrap() {
            let label = if exchange["pending"] == true {
                "(not yet in ledger)"
            } else {
                exchange["thread"].as_str().unwrap()
            };
            if let Some(last) = legacy_threads.last_mut().filter(|t| t["label"] == label) {
                last["exchanges"]
                    .as_array_mut()
                    .unwrap()
                    .push(exchange["n"].clone());
            } else {
                legacy_threads.push(json!({"label":label,"exchanges":[exchange["n"]]}));
            }
        }
        actual["threads"] = json!(legacy_threads);
        if actual != expected {
            failed.push(path.clone());
        }
    }
    assert!(failed.is_empty(), "snapshot mismatches: {failed:?}");
}

#[test]
fn injected_queued_input_is_asserted_separately_from_the_goldens() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let case = root.join("fixtures/replay-basics");
    let transcript = fs::read_to_string(case.join("transcript.jsonl")).unwrap();
    let mut lines = transcript.lines();
    let prompt = lines.next().unwrap();
    let injected = format!(
        "{prompt}\n{}\n{}",
        json!({
            "type": "attachment",
            "uuid": "queued-test",
            "attachment": {
                "type": "queued_command",
                "commandMode": "prompt",
                "prompt": "Mid-turn question"
            }
        }),
        lines.collect::<Vec<_>>().join("\n")
    );
    let path = "fixtures/replay-basics/transcript.jsonl";
    let plain = agent_ledger::snapshot(&transcript, "", "transcript", path);
    let with_input = agent_ledger::snapshot(&injected, "", "transcript", path);

    assert_eq!(
        with_input["exchanges"][0]["promptId"],
        plain["exchanges"][0]["promptId"]
    );
    assert_eq!(
        with_input["exchanges"][0]["turns"][0]["inputs"],
        json!([{"uuid":"queued-test","kind":"you","text":"Mid-turn question"}])
    );
    assert!(plain["exchanges"][0]["turns"][0].get("inputs").is_none());
}
