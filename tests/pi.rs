use serde_json::Value;
use std::{fs, path::PathBuf, process::Command};

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/pi-session/transcript.jsonl")
}

#[test]
fn pi_replays_only_the_active_tree_branch_and_maps_rows_to_ledger_events() {
    let transcript = fs::read_to_string(fixture()).unwrap();
    let snapshot = agent_ledger::snapshot(
        &transcript,
        "",
        "12345678-1234-5678-9abc-123456789abc",
        "pi-session.jsonl",
    );

    assert_eq!(snapshot["session"]["harness"], "pi");
    assert_eq!(
        snapshot["session"]["id"],
        "12345678-1234-5678-9abc-123456789abc"
    );
    let exchanges = snapshot["exchanges"].as_array().unwrap();
    assert_eq!(exchanges.len(), 3);
    assert_eq!(exchanges[0]["promptId"], "a0000001");
    assert_eq!(exchanges[0]["finalId"], "a0000002");
    assert_eq!(exchanges[0]["gist"], "First reply");
    assert_eq!(exchanges[0]["turns"][0]["startId"], "a0000001");
    assert_eq!(exchanges[0]["turns"][0]["finalId"], "a0000002");
    assert_eq!(exchanges[2]["prompt"], "Active branch prompt");
    assert_eq!(exchanges[2]["promptId"], "a0000009");
    assert_eq!(exchanges[2]["finalId"], "a000000a");
    assert!(exchanges[0]["turns"][0].get("inputs").is_none());
    assert!(exchanges.iter().all(|exchange| {
        !exchange["prompt"]
            .as_str()
            .unwrap()
            .contains("Abandoned branch")
    }));

    let item = &snapshot["items"][0];
    assert_eq!(item["id"], "pi-item");
    assert_eq!(item["on"], "done");
    assert_eq!(item["history"][0]["line"], 0);
    assert_eq!(item["history"][0]["lineId"], "a0000002");
    assert_eq!(item["history"][1]["k"], 1);
    assert_eq!(snapshot["compactions"][0]["n"], 2);
    assert_eq!(snapshot["compactions"][0]["preTokens"], 12000);
}

#[test]
fn pi_paths_and_session_ids_resolve_to_header_id_and_session_files() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join(format!("pi-resolve-{}", std::process::id()));
    let session_id = "12345678-1234-5678-9abc-123456789abc";
    let sessions = root.join(".pi/agent/sessions/--tmp-pi-ledger");
    fs::create_dir_all(&sessions).unwrap();
    let path = sessions.join(format!("2026-01-01T00-00-00-000Z_{session_id}.jsonl"));
    fs::copy(fixture(), &path).unwrap();

    let run = |input: &str| {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .args(["show", input, "--json"])
            .env("HOME", &root)
            .env_remove("LEDGER_DIR")
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", root.join("cache"))
            .output()
            .unwrap()
    };
    for input in [session_id.to_owned(), path.to_string_lossy().into_owned()] {
        let output = run(&input);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let snapshot: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(snapshot["session"]["id"], session_id);
        assert_eq!(snapshot["session"]["harness"], "pi");
        assert_eq!(snapshot["exchanges"].as_array().unwrap().len(), 3);
    }
    fs::remove_dir_all(root).unwrap();
}
