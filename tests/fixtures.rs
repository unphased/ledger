use std::{fs, path::Path};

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
        let expected: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(case.join("expected.json")).unwrap()).unwrap();
        let mut actual = agent_ledger::snapshot(&transcript, &log, "transcript", &path);
        actual.as_object_mut().unwrap().remove("anomalies");
        if actual != expected {
            failed.push(path);
        }
    }
    assert!(failed.is_empty(), "snapshot mismatches: {failed:?}");
}
