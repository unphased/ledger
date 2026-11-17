use agent_ledger::Ledger;
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    process::{Command, Output},
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Session {
    dir: PathBuf,
    transcript: PathBuf,
}

impl Session {
    fn new(rows: Vec<Value>) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "agent-ledger-amend-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("session.jsonl");
        fs::write(
            &transcript,
            rows.iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        Self { dir, transcript }
    }

    fn run(&self, command: &str, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg(command)
            .arg(&self.transcript)
            .args(args)
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .output()
            .unwrap()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn prompt(id: &str, text: &str) -> Value {
    json!({"type":"user","uuid":id,"message":{"role":"user","content":text}})
}

fn reply(id: &str, text: &str) -> Value {
    json!({"type":"assistant","uuid":id,"message":{"role":"assistant","content":[{"type":"text","text":text}]}})
}

fn trailer(value: Value) -> String {
    format!("<!-- ledger {value} -->")
}

fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn amend(n: usize, k: usize, by: &str, items: Value) -> Value {
    json!({"v":2,"kind":"amend","by":by,"at":{"n":n,"k":k},"items":items})
}

fn log_text(rows: &[Value]) -> String {
    rows.iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

fn assert_rfc3339_utc(ts: &str) {
    let bytes = ts.as_bytes();
    assert!(bytes.len() >= 20, "not an RFC3339 timestamp: {ts}");
    assert!(bytes[0..4].iter().all(u8::is_ascii_digit));
    assert_eq!(&ts[4..5], "-");
    assert!(bytes[5..7].iter().all(u8::is_ascii_digit));
    assert_eq!(&ts[7..8], "-");
    assert!(bytes[8..10].iter().all(u8::is_ascii_digit));
    assert_eq!(&ts[10..11], "T");
    assert!(bytes[11..13].iter().all(u8::is_ascii_digit));
    assert_eq!(&ts[13..14], ":");
    assert!(bytes[14..16].iter().all(u8::is_ascii_digit));
    assert_eq!(&ts[16..17], ":");
    assert!(bytes[17..19].iter().all(u8::is_ascii_digit));
    assert!(ts[19..].ends_with('Z'), "timestamp is not UTC: {ts}");
    assert!(
        ts.len() == 20
            || (ts.as_bytes()[19] == b'.'
                && ts.len() > 21
                && ts.as_bytes()[20..ts.len() - 1]
                    .iter()
                    .all(u8::is_ascii_digit)),
        "invalid fractional seconds: {ts}"
    );
}

fn one_exchange_with_turns() -> Vec<Value> {
    vec![
        prompt("p1", "Question"),
        reply("a1", "Answer"),
        prompt("n1", "<task-notification>First"),
        reply("a2", "First notification"),
    ]
}

#[test]
fn amend_accepts_working_for_new_and_existing_items() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(json!({"items":[{"id":"task","on":"agent","text":"Work"}]})),
        ),
    ]);
    let log = s.dir.join("amends.jsonl");
    let log_path = log.to_str().unwrap();
    stdout(s.run(
        "amend",
        &[
            "--log",
            log_path,
            "--item",
            "task=working",
            "--item",
            "new=working:Background job",
        ],
    ));
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run("show", &["--json", "--log", log_path]))).unwrap();
    assert_eq!(snapshot["items"][0]["on"], "working");
    assert_eq!(snapshot["items"][1]["on"], "working");
    assert!(
        snapshot["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
    assert!(
        stdout(s.run("brief", &["--log", log_path]))
            .contains("- new [working] Background job (#1)")
    );
}

#[test]
fn amend_relation_flags_apply_to_the_single_item_and_replay_as_provenance() {
    let s = Session::new(vec![
        prompt("p1", "Parent"),
        reply(
            "a1",
            &trailer(json!({"items":[{"id":"parent","on":"agent","text":"Parent"}]})),
        ),
        prompt("p2", "Child"),
        reply("a2", "Answer"),
    ]);
    let log = s.dir.join("relations.jsonl");
    let log_path = log.to_str().unwrap();
    stdout(s.run(
        "amend",
        &[
            "--log",
            log_path,
            "--at",
            "2",
            "--item",
            "child=agent:Child",
            "--from",
            "parent",
            "--rel",
            "followup",
        ],
    ));
    let first: Value =
        serde_json::from_str(fs::read_to_string(&log).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!(first["items"][0]["from"], "parent");
    assert_eq!(first["items"][0]["rel"], "followup");

    stdout(s.run(
        "amend",
        &[
            "--log",
            log_path,
            "--at",
            "2",
            "--item",
            "child=dropped:Absorbed",
            "--into",
            "parent",
        ],
    ));
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run("show", &["--json", "--log", log_path]))).unwrap();
    let child = snapshot["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == "child")
        .unwrap();
    assert_eq!(
        child["parents"],
        json!([{"id":"parent","rel":"followup","n":2}])
    );
    assert_eq!(child["into"], "parent");
    assert_eq!(child["history"][0]["from"], "parent");
    assert_eq!(child["history"][1]["into"], "parent");
}

#[test]
fn amend_appends_one_defaulted_record_and_preserves_the_existing_log_prefix() {
    let s = Session::new(vec![
        prompt("p1", "First"),
        reply("a1", "Answer"),
        prompt("p2", "Second"),
        reply("a2", "Answer"),
        prompt("n2", "<task-notification>Follow-up"),
        reply("a3", "Follow-up answer"),
    ]);
    let log = s.dir.join("amends.jsonl");
    let prefix = b"{\"prompt_id\":\"legacy\",\"gist\":\"keep me\"}\n";
    fs::write(&log, prefix).unwrap();

    stdout(s.run(
        "amend",
        &[
            "--log",
            log.to_str().unwrap(),
            "--item",
            "task=agent:Do the work",
            "--item",
            "choice=user:Choose a direction",
            "--gist",
            "Progress note",
            "--thread",
            "Planning",
            "--title",
            "Session title",
        ],
    ));

    let bytes = fs::read(&log).unwrap();
    assert!(bytes.starts_with(prefix), "existing log bytes changed");
    let appended = std::str::from_utf8(&bytes[prefix.len()..]).unwrap();
    let mut lines = appended.lines();
    let record: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert!(lines.next().is_none(), "expected exactly one appended line");
    assert_eq!(record["v"], 2);
    assert_eq!(record["kind"], "amend");
    assert_eq!(record["by"], "you");
    assert_eq!(record["at"], json!({"n":2,"k":2,"promptId":"p2"}));
    assert_eq!(
        record["items"],
        json!([
            {"id":"task","on":"agent","text":"Do the work"},
            {"id":"choice","on":"user","text":"Choose a direction"}
        ])
    );
    assert_eq!(record["gist"], "Progress note");
    assert_eq!(record["thread"], "Planning");
    assert_eq!(record["title"], "Session title");
    assert_rfc3339_utc(record["ts"].as_str().unwrap());
}

#[test]
fn amend_explicit_exchange_defaults_to_last_turn_and_accepts_explicit_turn_and_agent() {
    let s = Session::new(one_exchange_with_turns());
    let default_turn_log = s.dir.join("default-turn.jsonl");
    stdout(s.run(
        "amend",
        &[
            "--log",
            default_turn_log.to_str().unwrap(),
            "--at",
            "1",
            "--item",
            "one=agent:First",
        ],
    ));
    let record: Value = serde_json::from_str(
        fs::read_to_string(&default_turn_log)
            .unwrap()
            .lines()
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(record["at"], json!({"n":1,"k":2,"promptId":"p1"}));

    let explicit_turn_log = s.dir.join("explicit-turn.jsonl");
    stdout(s.run(
        "amend",
        &[
            "--log",
            explicit_turn_log.to_str().unwrap(),
            "--by",
            "agent",
            "--at",
            "1·1",
            "--item",
            "two=user:Second",
        ],
    ));
    let record: Value = serde_json::from_str(
        fs::read_to_string(explicit_turn_log)
            .unwrap()
            .lines()
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(record["at"], json!({"n":1,"k":1,"promptId":"p1"}));
    assert_eq!(record["by"], "agent");
}

#[test]
fn amend_rejects_invalid_on_without_creating_a_log() {
    let s = Session::new(one_exchange_with_turns());
    let log = s.dir.join("invalid-on.jsonl");
    let out = s.run(
        "amend",
        &[
            "--log",
            log.to_str().unwrap(),
            "--item",
            "task=bogus:Do work",
        ],
    );
    assert_eq!(
        out.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!log.exists(), "invalid amend created a log");
}

#[test]
fn amend_rejects_new_item_without_text_without_writing() {
    let s = Session::new(one_exchange_with_turns());
    let log = s.dir.join("missing-text.jsonl");
    let out = s.run(
        "amend",
        &["--log", log.to_str().unwrap(), "--item", "fresh=agent"],
    );
    assert_eq!(
        out.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!log.exists(), "invalid amend created a log");
}

#[test]
fn amend_rejects_out_of_range_at_without_changing_an_existing_log() {
    let s = Session::new(one_exchange_with_turns());
    let log = s.dir.join("out-of-range.jsonl");
    let original = b"existing bytes\n";
    fs::write(&log, original).unwrap();
    let out = s.run(
        "amend",
        &[
            "--log",
            log.to_str().unwrap(),
            "--at",
            "9",
            "--item",
            "task=agent:Do work",
        ],
    );
    assert_eq!(
        out.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(fs::read(&log).unwrap(), original);
}

#[test]
fn amend_rejects_a_request_with_nothing_to_amend_without_creating_a_log() {
    let s = Session::new(one_exchange_with_turns());
    let log = s.dir.join("empty-amend.jsonl");
    let out = s.run("amend", &["--log", log.to_str().unwrap()]);
    assert_eq!(
        out.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!log.exists(), "empty amend created a log");
}

#[test]
fn replay_orders_trailers_then_amends_by_exchange_and_turn_with_amend_file_order() {
    let rows = vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(json!({
                "title":"Trailer one",
                "items":[{"id":"shared","on":"agent","text":"Trailer one"}]
            })),
        ),
        prompt("n1", "<task-notification>Second"),
        reply(
            "a2",
            &trailer(json!({
                "title":"Trailer two",
                "items":[{"id":"shared","on":"done","text":"Trailer two"}]
            })),
        ),
        prompt("n2", "<task-notification>Third"),
        reply(
            "a3",
            &trailer(json!({
                "title":"Trailer three",
                "items":[{"id":"shared","on":"dropped","text":"Trailer three"}]
            })),
        ),
    ];
    let mut first_at_two = amend(
        1,
        2,
        "agent",
        json!([{"id":"shared","on":"agent","text":"Turn two agent"}]),
    );
    first_at_two["title"] = json!("Agent title");
    let mut first_at_one = amend(
        1,
        1,
        "you",
        json!([{"id":"shared","on":"user","text":"Turn one you"}]),
    );
    first_at_one["gist"] = json!("Amended gist");
    first_at_one["thread"] = json!("Amended thread");
    first_at_one["title"] = json!("Amended title");
    let second_at_one = amend(
        1,
        1,
        "agent",
        json!([{"id":"shared","on":"done","text":"Turn one agent"}]),
    );
    let second_at_two = amend(
        1,
        2,
        "you",
        json!([{"id":"shared","on":"user","text":"Turn two you"}]),
    );
    let ledger = Ledger::replay(
        &log_text(&rows),
        &log_text(&[first_at_two, first_at_one, second_at_one, second_at_two]),
    );
    let snapshot = ledger.snapshot("session", "session.jsonl");
    let history = snapshot["items"][0]["history"].as_array().unwrap();
    assert_eq!(history.len(), 7);
    assert!(history.iter().all(|event| event["n"] == 1));
    assert_eq!(
        history
            .iter()
            .map(|event| event["k"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![1, 1, 1, 2, 2, 2, 3]
    );
    assert!(history[0].get("by").is_none(), "trailer history has no by");
    assert_eq!(history[1]["by"], "you");
    assert_eq!(history[2]["by"], "agent");
    assert!(history[3].get("by").is_none(), "trailer history has no by");
    assert_eq!(history[4]["by"], "agent");
    assert_eq!(history[5]["by"], "you");
    assert!(history[6].get("by").is_none(), "trailer history has no by");
    assert_eq!(snapshot["items"][0]["on"], "dropped");
    assert_eq!(snapshot["items"][0]["text"], "Trailer three");
    assert_eq!(snapshot["session"]["title"], "Trailer three");
}

#[test]
fn legacy_and_unresolved_prompt_id_amends_fall_back_to_exchange_and_turn() {
    let rows = vec![
        prompt("p1", "First"),
        reply("a1", "Answer"),
        prompt("p2", "Second"),
        reply("a2", "Answer"),
    ];
    let mut stale_anchor = amend(
        2,
        1,
        "you",
        json!([{"id":"fallback","on":"agent","text":"Fallback"}]),
    );
    stale_anchor["at"]["promptId"] = json!("not-in-this-session");
    let legacy = amend(
        1,
        1,
        "you",
        json!([{"id":"legacy","on":"agent","text":"Legacy"}]),
    );
    let snapshot = Ledger::replay(&log_text(&rows), &log_text(&[legacy, stale_anchor]))
        .snapshot("session", "session.jsonl");
    assert_eq!(snapshot["items"][0]["id"], "legacy");
    assert_eq!(snapshot["items"][0]["n"], 1);
    assert_eq!(snapshot["items"][1]["id"], "fallback");
    assert_eq!(snapshot["items"][1]["n"], 2);
}

#[test]
fn replay_amend_metadata_replaces_exchange_values_and_records_title_at_its_point() {
    let rows = vec![
        prompt("p1", "First"),
        reply(
            "a1",
            &trailer(
                json!({"gist":"Trailer gist","thread":"Trailer thread","title":"Trailer title"}),
            ),
        ),
        prompt("p2", "Second"),
        reply("a2", "Answer"),
    ];
    let mut record = amend(1, 1, "you", json!([]));
    record["gist"] = json!("Amended gist");
    record["thread"] = json!("Amended thread");
    record["title"] = json!("Amended title");
    let snapshot =
        Ledger::replay(&log_text(&rows), &record.to_string()).snapshot("session", "session.jsonl");
    assert_eq!(snapshot["exchanges"][0]["gist"], "Amended gist");
    assert_eq!(snapshot["exchanges"][0]["thread"], "Amended thread");
    assert_eq!(snapshot["session"]["title"], "Amended title");
    assert!(snapshot["titles"].as_array().unwrap().iter().any(|title| {
        title["n"] == 1 && title["title"] == "Amended title" && title["by"] == "you"
    }));
}

#[test]
fn legacy_prompt_id_lines_still_replace_trailers_and_coexist_with_amends() {
    let rows = vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(json!({
                "gist":"Trailer gist",
                "items":[{"id":"trailer","on":"agent","text":"Trailer item"}]
            })),
        ),
    ];
    let legacy = json!({
        "prompt_id":"p1",
        "gist":"Legacy gist",
        "items":[{"id":"legacy","on":"user","text":"Legacy item"}]
    });
    let amended = amend(
        1,
        1,
        "you",
        json!([{"id":"manual","on":"agent","text":"Manual item"}]),
    );
    let snapshot = Ledger::replay(&log_text(&rows), &log_text(&[legacy, amended]))
        .snapshot("session", "session.jsonl");
    assert_eq!(snapshot["exchanges"][0]["gist"], "Legacy gist");
    let items = snapshot["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["legacy", "manual"]
    );
    assert_eq!(items[1]["history"][0]["by"], "you");
    assert!(items[0]["history"][0].get("by").is_none());
}

#[test]
fn delta_marks_user_amendments_but_not_agent_events_and_is_silent_after_acknowledging() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(json!({
                "items":[
                    {"id":"archive","on":"agent","text":"Archive me"},
                    {"id":"drop","on":"user","text":"Drop me"},
                    {"id":"edit","on":"agent","text":"Old text"},
                    {"id":"agent-change","on":"agent","text":"Agent old"}
                ]
            })),
        ),
    ]);
    let log = s.dir.join("amends.jsonl");
    let state = s.dir.join("delivered.json");
    let log_path = log.to_str().unwrap();
    let state_path = state.to_str().unwrap();
    assert_eq!(
        stdout(s.run("delta", &["--log", log_path, "--state", state_path])),
        ""
    );

    let by_you = amend(
        1,
        1,
        "you",
        json!([
            {"id":"archive","on":"done"},
            {"id":"drop","on":"dropped"},
            {"id":"edit","text":"New text"},
            {"id":"fresh","on":"user","text":"Added by you"}
        ]),
    );
    let by_agent = amend(1, 1, "agent", json!([{"id":"agent-change","on":"done"}]));
    fs::write(&log, log_text(&[by_you, by_agent])).unwrap();

    let receipt = stdout(s.run("delta", &["--log", log_path, "--state", state_path]));
    assert!(receipt.contains("✓ archive (archived by you)"), "{receipt}");
    assert!(receipt.contains("✗ drop (archived by you)"), "{receipt}");
    assert!(receipt.contains("✎ edit New text (by you)"), "{receipt}");
    assert!(
        receipt.contains("+ fresh [user] Added by you (by you)"),
        "{receipt}"
    );
    assert!(receipt.contains("✓ agent-change"), "{receipt}");
    assert!(
        !receipt.contains("✓ agent-change (archived by"),
        "{receipt}"
    );
    assert_eq!(
        stdout(s.run("delta", &["--log", log_path, "--state", state_path])),
        ""
    );
}

#[test]
fn delta_reports_by_you_metadata_changes_with_a_numbered_receipt_then_goes_quiet() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(
                json!({"gist":"Original gist","thread":"Original thread","title":"Original title"}),
            ),
        ),
    ]);
    let log = s.dir.join("amends.jsonl");
    let state = s.dir.join("delivered.json");
    let log_path = log.to_str().unwrap();
    let state_path = state.to_str().unwrap();
    assert_eq!(
        stdout(s.run("delta", &["--log", log_path, "--state", state_path])),
        ""
    );

    let mut amendment = amend(1, 1, "you", json!([]));
    amendment["gist"] = json!("Updated gist");
    amendment["thread"] = json!("Updated thread");
    amendment["title"] = json!("Updated title");
    fs::write(&log, amendment.to_string()).unwrap();

    let receipt = stdout(s.run("delta", &["--log", log_path, "--state", state_path]));
    assert!(
        receipt.contains("✎ #1 gist (by you): Updated gist"),
        "{receipt}"
    );
    assert!(
        receipt.contains("✎ #1 thread (by you): Updated thread"),
        "{receipt}"
    );
    assert!(
        receipt.contains("title (by you): Updated title"),
        "{receipt}"
    );
    assert_eq!(
        stdout(s.run("delta", &["--log", log_path, "--state", state_path])),
        ""
    );
}

#[test]
fn metadata_receipts_use_the_prompt_uuid_when_amend_numbers_are_stale() {
    let s = Session::new(vec![
        prompt("p1", "First"),
        reply("a1", "First answer"),
        prompt("p2", "Second"),
        reply("a2", "Second answer"),
    ]);
    let log = s.dir.join("amends.jsonl");
    let state = s.dir.join("delivered.json");
    let args = [
        "--log",
        log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ];
    assert_eq!(stdout(s.run("delta", &args)), "");

    let mut amendment = amend(1, 1, "you", json!([]));
    amendment["at"]["promptId"] = json!("p2");
    amendment["gist"] = json!("Second exchange updated");
    fs::write(&log, amendment.to_string()).unwrap();

    let receipt = stdout(s.run("delta", &args));
    assert!(
        receipt.contains("✎ #2 gist (by you): Second exchange updated"),
        "{receipt}"
    );
    assert!(!receipt.contains("✎ #1 gist"), "{receipt}");
}

#[test]
fn legacy_receipt_state_does_not_swallow_new_metadata_amends() {
    let s = Session::new(one_exchange_with_turns());
    let log = s.dir.join("log.jsonl");
    let state = s.dir.join("state.json");
    let args = [
        "--log",
        log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ];
    stdout(s.run("delta", &args));
    let mut delivered: Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    delivered.as_object_mut().unwrap().remove("amendCount");
    fs::write(&state, delivered.to_string()).unwrap();
    stdout(s.run(
        "amend",
        &["--log", log.to_str().unwrap(), "--gist", "New gist"],
    ));
    let receipt = stdout(s.run("delta", &args));
    assert!(
        receipt.contains("✎ #1 gist (by you): New gist"),
        "{receipt}"
    );
    assert_eq!(stdout(s.run("delta", &args)), "");
}

#[test]
fn receipt_attributes_state_and_text_independently() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(json!({
                "items":[{"id":"task","on":"agent","text":"Old"}]
            })),
        ),
    ]);
    let log = s.dir.join("log.jsonl");
    let state = s.dir.join("state.json");
    let args = [
        "--log",
        log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ];
    stdout(s.run("delta", &args));
    stdout(s.run(
        "amend",
        &["--log", log.to_str().unwrap(), "--item", "task=agent:New"],
    ));
    stdout(s.run(
        "amend",
        &[
            "--log",
            log.to_str().unwrap(),
            "--by",
            "agent",
            "--item",
            "task=done",
        ],
    ));
    let receipt = stdout(s.run("delta", &args));
    assert!(receipt.contains("✎ task New (by you)"), "{receipt}");
    assert!(receipt.contains("✓ task"), "{receipt}");
    assert!(!receipt.contains("archived by you"), "{receipt}");
    stdout(s.run(
        "amend",
        &[
            "--log",
            log.to_str().unwrap(),
            "--by",
            "agent",
            "--item",
            "task=done:Agent text",
        ],
    ));
    stdout(s.run(
        "amend",
        &["--log", log.to_str().unwrap(), "--item", "task=agent"],
    ));
    let receipt = stdout(s.run("delta", &args));
    assert!(receipt.contains("→ task [agent] (by you)"), "{receipt}");
    assert!(receipt.contains("✎ task Agent text\n"), "{receipt}");
    assert!(!receipt.contains("Agent text (by you)"), "{receipt}");
}

#[test]
fn default_log_path_and_repeated_cli_amends_keep_history_and_state_receipt_suffix() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &trailer(json!({
                "items":[{"id":"task","on":"user","text":"Old"}]
            })),
        ),
    ]);
    let state = s.dir.join("state.json");
    let delta = ["--state", state.to_str().unwrap()];
    stdout(s.run("delta", &delta));
    stdout(s.run("amend", &["--item", "task=agent"]));
    let receipt = stdout(s.run("delta", &delta));
    assert!(receipt.contains("→ task [agent] (by you)"), "{receipt}");
    let log = s.dir.join(".local/state/ledger/session.jsonl");
    let prefix = fs::read(&log).unwrap();
    stdout(s.run("amend", &["--item", "task=agent:New: with colon"]));
    let bytes = fs::read(&log).unwrap();
    assert!(bytes.starts_with(&prefix));
    assert_eq!(
        bytes
            .split(|&b| b == b'\n')
            .filter(|l| !l.is_empty())
            .count(),
        2
    );
    let snapshot: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    let history = snapshot["items"][0]["history"].as_array().unwrap();
    assert_eq!(history.len(), 3);
    assert_eq!(history[1]["by"], "you");
    assert_eq!(history[2]["by"], "you");
    assert_eq!(history[2]["text"], "New: with colon");
    assert!(stdout(s.run("delta", &delta)).contains("✎ task New: with colon (by you)"));
}

#[test]
fn validation_is_atomic_for_every_invalid_field_and_historical_unknown_id() {
    let s = Session::new(vec![
        prompt("p1", "First"),
        reply("a1", &trailer(json!({}))),
        prompt("p2", "Second"),
        reply(
            "a2",
            &trailer(json!({
                "items":[{"id":"future","on":"agent","text":"Later"}]
            })),
        ),
    ]);
    let log = s.dir.join("log.jsonl");
    let prefix = b"{\"prompt_id\":\"unrelated\"}\n";
    fs::write(&log, prefix).unwrap();
    let cases: &[&[&str]] = &[
        &["--at", "0", "--gist", "No"],
        &["--at", "1·0", "--gist", "No"],
        &["--at", "1·2", "--gist", "No"],
        &["--at", "1·x", "--gist", "No"],
        &["--by", "other", "--gist", "No"],
        &["--at", "1", "--item", "future=done"],
        &["--item", "new=agent:Valid first", "--item", "missing=done"],
        &["--item", "=agent:Empty id"],
    ];
    for case in cases {
        let mut args = vec!["--log", log.to_str().unwrap()];
        args.extend_from_slice(case);
        let out = s.run("amend", &args);
        assert_eq!(out.status.code(), Some(2), "{case:?}");
        assert_eq!(fs::read(&log).unwrap(), prefix, "{case:?}");
    }
}
