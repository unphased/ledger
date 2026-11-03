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
        let actual = agent_ledger::snapshot(&transcript, &log, "transcript", &path);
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
