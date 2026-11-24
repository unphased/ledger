//! Anchor corrections: display-only records that move an item event's reply line.
use agent_ledger::Ledger;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::PathBuf,
    process::{Command, Output},
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Session {
    dir: PathBuf,
    transcript: PathBuf,
    log: PathBuf,
}

impl Session {
    fn new(rows: &[Value]) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "agent-ledger-anchor-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("session.jsonl");
        fs::write(&transcript, join(rows)).unwrap();
        let log = dir.join("log.jsonl");
        Self {
            dir,
            transcript,
            log,
        }
    }

    fn run(&self, command: &str, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg(command)
            .arg(&self.transcript)
            .args(args)
            .arg("--log")
            .arg(&self.log)
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .output()
            .unwrap()
    }

    fn json(&self, command: &str, args: &[&str]) -> Value {
        serde_json::from_str(&stdout(self.run(command, args))).unwrap()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn join(rows: &[Value]) -> String {
    rows.iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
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

/// Reply lines: 0 Intro, 1 "On a Rust engine we go.", 2 Middle, 3 Ending.
/// The item trailer is batched at the end, so the event is unanchored.
fn batched() -> Vec<Value> {
    vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &format!(
                "Intro\nOn a Rust engine we go.\nMiddle\nEnding\n{}",
                trailer(json!({"items":[{"id":"rust","on":"agent","text":"Rust engine"}]}))
            ),
        ),
    ]
}

#[test]
fn exchange_anchor_extents_isolate_list_items_and_table_rows() {
    let cases: &[(&str, &[(usize, usize, usize)])] = &[
        ("**Heading**\n- First\n- Second\n- Third", &[(2, 2, 2)]),
        (
            "- Wrapped\n  continuation one\n  continuation two\n- Next",
            &[(0, 0, 2), (1, 0, 2), (2, 0, 2)],
        ),
        (
            "- Parent\n  - Child\n    child continuation\n  parent continuation\n- Next",
            &[(0, 0, 3), (1, 1, 2), (2, 1, 2), (3, 0, 3)],
        ),
        ("1. First\n2. Second\n3. Third", &[(1, 1, 1)]),
        ("1) First\n2) Second\n3) Third", &[(1, 1, 1)]),
        ("* First\n+ Second\n- Third", &[(1, 1, 1)]),
        ("- First\n\n  Separate paragraph", &[(0, 0, 0), (2, 2, 2)]),
        (
            "  - Indented item\n    continuation\nPlain paragraph",
            &[(0, 0, 1), (1, 0, 1)],
        ),
        (
            "| A | B |\n| --- | --- |\n| one | two |\n| three | four |",
            &[(0, 0, 0), (1, 0, 3), (2, 2, 2), (3, 3, 3)],
        ),
        (
            "Paragraph\ncontinued\n\nOther",
            &[(0, 0, 1), (1, 0, 1), (3, 3, 3)],
        ),
        (
            "```md\n- Not a list item\n| A | B |\n| --- | --- |\n```",
            &[(0, 0, 4), (1, 0, 4), (2, 0, 4), (4, 0, 4)],
        ),
    ];
    for &(text, expected) in cases {
        let s = Session::new(&[prompt("p", "Question"), reply("a", text)]);
        let single = s.json("exchange", &["1", "--turn", "1", "--json"]);
        let batch = s.json("exchange", &["1·1", "--json"]);
        for output in [&single, &batch[0]] {
            for &(line, start, end) in expected {
                assert_eq!(
                    output["anchors"][line],
                    json!({"line":line,"start":start,"end":end}),
                    "reply: {text:?}, line: {line}"
                );
            }
        }
    }
}

#[test]
fn markdown_quotes_match_authored_and_corrected_anchors() {
    for (line, quote) in [
        (
            "2. **Optional: measure the speed.** Run this…",
            "Optional: measure the speed",
        ),
        (
            "- _Optional:_ `measure` the speed",
            "Optional: measure the speed",
        ),
        (
            "> ### Optional: measure the speed",
            "Optional: measure the speed",
        ),
        (
            "| **Optional:** | measure the speed |",
            "Optional: measure the speed",
        ),
    ] {
        let s = Session::new(&[
            prompt("p", "Question"),
            reply(
                "a",
                &format!(
                    "{line}\n{}",
                    trailer(json!({"items":[{"id":"rust","on":"agent","text":"Task","at":quote}]}))
                ),
            ),
        ]);
        let snapshot = s.json("show", &["--json"]);
        assert_eq!(snapshot["items"][0]["history"][0]["line"], 0, "{snapshot}");
        stdout(s.run(
            "anchor",
            &[
                "--item", "rust", "--event", "1·1", "--at", quote, "--by", "agent",
            ],
        ));
    }
}

#[test]
fn unanchored_raise_nudges_once_and_clears_after_correction() {
    let s = Session::new(&[]);
    let state = s.dir.join("receipt.json");
    let state = state.to_str().unwrap();
    stdout(s.run("delta", &["--state", state]));
    fs::write(&s.transcript, join(&batched())).unwrap();
    let snapshot = s.json("show", &["--json"]);
    let anomalies = snapshot["anomalies"].as_array().unwrap();
    assert_eq!(anomalies.len(), 1, "{snapshot}");
    assert_eq!(anomalies[0]["kind"], "unanchored-raise");
    let detail = "Item \"rust\" raised in #1·1 has no anchor; anchor it with the ledger tool action \"anchor\" (id, n, k, at).";
    assert_eq!(anomalies[0]["detail"], detail);
    let receipt = stdout(s.run("delta", &["--state", state]));
    assert_eq!(receipt.matches(detail).count(), 1, "{receipt}");
    assert!(receipt.contains('!'), "{receipt}");
    assert!(!stdout(s.run("delta", &["--state", state])).contains(detail));
    stdout(s.run(
        "anchor",
        &[
            "--item",
            "rust",
            "--event",
            "1·1",
            "--at",
            "On a Rust engine",
            "--by",
            "agent",
        ],
    ));
    assert!(
        !s.json("show", &["--json"])["anomalies"]
            .to_string()
            .contains("unanchored-raise")
    );
    assert!(!stdout(s.run("delta", &["--state", state])).contains(detail));
    stdout(s.run("anchor", &["--item", "rust", "--event", "1·1", "--clear"]));
    assert_eq!(
        stdout(s.run("delta", &["--state", state]))
            .matches(detail)
            .count(),
        1
    );
}

/// A receipt state written before the nudge existed holds none of the old raises' anomalies;
/// the next receipt nudges only raises since that receipt, never the whole history.
#[test]
fn receipt_skips_anomalies_before_the_last_receipt() {
    let batched_reply = |id: &str, item: &str| {
        reply(
            id,
            &format!(
                "Intro\nEnding\n{}\n{}\n{}",
                trailer(json!({"items":[{"id":item,"on":"agent","text":"Task"}]})),
                trailer(json!({"gist":format!("{item} first")})),
                trailer(json!({"gist":format!("{item} second")}))
            ),
        )
    };
    let mut rows = vec![
        prompt("p1", "One"),
        batched_reply("a1", "old"),
        prompt("p2", "Two"),
    ];
    let s = Session::new(&rows);
    let state = s.dir.join("receipt.json");
    stdout(s.run("delta", &["--state", state.to_str().unwrap()]));
    let mut delivered: Value = serde_json::from_str(&fs::read_to_string(&state).unwrap()).unwrap();
    delivered["anomalies"] = json!([]);
    fs::write(&state, delivered.to_string()).unwrap();
    rows.extend([batched_reply("a2", "new"), prompt("p3", "Three")]);
    fs::write(&s.transcript, join(&rows)).unwrap();
    let receipt = stdout(s.run("delta", &["--state", state.to_str().unwrap()]));
    assert!(
        receipt.contains("Item \"new\" raised in #2·1 has no anchor"),
        "{receipt}"
    );
    assert!(!receipt.contains("Item \"old\""), "{receipt}");
    // Every anomaly kind follows the same window, not just the nudge.
    assert!(receipt.contains("\"new second\""), "{receipt}");
    assert!(!receipt.contains("\"old second\""), "{receipt}");
}

/// Flood protection: however many anomalies arrive at once, a receipt spends ~1k tokens on them.
#[test]
fn receipt_caps_anomaly_lines() {
    let s = Session::new(&[]);
    let state = s.dir.join("receipt.json");
    let state = state.to_str().unwrap();
    stdout(s.run("delta", &["--state", state]));
    let items: Vec<_> = (0..80)
        .map(|i| json!({"id":format!("flood-{i}"),"on":"agent","text":"Task"}))
        .collect();
    let rows = vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &format!("Intro\nEnding\n{}", trailer(json!({"items":items}))),
        ),
    ];
    fs::write(&s.transcript, join(&rows)).unwrap();
    let receipt = stdout(s.run("delta", &["--state", state]));
    let shown: Vec<_> = receipt
        .lines()
        .filter(|line| line.starts_with("! #"))
        .collect();
    let bytes: usize = shown.iter().map(|line| line.len() + 1).sum();
    assert!(!shown.is_empty() && bytes <= 4000, "{receipt}");
    assert!(
        receipt.contains(&format!("! …and {} more anomalies; `agent-ledger show <session> --json` lists them all (.anomalies)", 80 - shown.len())),
        "{receipt}"
    );
}

/// Same reply with a mid-reply trailer after line 0, so the event is placed on line 0.
fn placed() -> Vec<Value> {
    vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &format!(
                "Intro\n{}\nOn a Rust engine we go.\nMiddle\nEnding",
                trailer(json!({"items":[{"id":"rust","on":"agent","text":"Rust engine"}]}))
            ),
        ),
    ]
}

fn record(by: &str, spec: Value) -> Value {
    let mut value = json!({"v":2,"kind":"anchor","by":by,"target":{"id":"rust","n":1,"k":1}});
    for (key, field) in spec.as_object().unwrap() {
        value[key] = field.clone();
    }
    value
}

fn snapshot(rows: &[Value], log: &[Value]) -> Value {
    Ledger::replay(&join(rows), &join(log)).snapshot("session", "session.jsonl")
}

fn event(snapshot: &Value) -> Value {
    snapshot["items"][0]["history"][0].clone()
}

fn without_anchor_fields(mut snapshot: Value) -> Value {
    for item in snapshot["items"].as_array_mut().unwrap() {
        for change in item["history"].as_array_mut().unwrap() {
            for key in ["line", "lineId", "anchor", "anchorBy"] {
                change.as_object_mut().unwrap().remove(key);
            }
        }
        item.as_object_mut().unwrap().remove("events");
    }
    snapshot.as_object_mut().unwrap().remove("exchanges");
    snapshot
}

#[test]
fn anchor_record_changes_only_the_event_line() {
    let rows = batched();
    let mut plain = snapshot(&rows, &[]);
    assert!(event(&plain).get("line").is_none());
    assert_eq!(plain["anomalies"][0]["kind"], "unanchored-raise");
    plain.as_object_mut().unwrap().remove("anomalies");
    let anchored = snapshot(&rows, &[record("you", json!({"at":"On a Rust engine"}))]);
    assert!(anchored.get("anomalies").is_none());
    let change = event(&anchored);
    assert_eq!(change["line"], 1);
    assert_eq!(change["lineId"], "a1");
    assert_eq!(change["anchor"], "corrected");
    assert_eq!(change["anchorBy"], "you");
    assert_eq!(
        without_anchor_fields(plain),
        without_anchor_fields(anchored)
    );
}

#[test]
fn line_form_and_by_agent_are_recorded() {
    let s = snapshot(&batched(), &[record("agent", json!({"line":2}))]);
    assert_eq!(event(&s)["line"], 2);
    assert_eq!(event(&s)["anchorBy"], "agent");
}

#[test]
fn the_last_record_for_a_target_wins() {
    let s = snapshot(
        &batched(),
        &[
            record("you", json!({"at":"On a Rust engine"})),
            record("agent", json!({"line":3})),
        ],
    );
    assert_eq!(event(&s)["line"], 3);
    assert_eq!(event(&s)["anchorBy"], "agent");
}

#[test]
fn a_correction_beats_the_original_placement() {
    let before = snapshot(&placed(), &[]);
    assert_eq!(event(&before)["line"], 0);
    let s = snapshot(&placed(), &[record("you", json!({"at":"Ending"}))]);
    assert_eq!(event(&s)["line"], 3);
    assert_eq!(event(&s)["anchor"], "corrected");
}

#[test]
fn clear_restores_the_original_anchor_or_no_anchor() {
    let s = snapshot(
        &placed(),
        &[
            record("you", json!({"line":3})),
            record("you", json!({"clear":true})),
        ],
    );
    assert_eq!(event(&s)["line"], 0);
    assert_ne!(event(&s)["anchor"], "corrected");
    let s = snapshot(
        &batched(),
        &[
            record("you", json!({"line":3})),
            record("you", json!({"clear":true})),
        ],
    );
    assert!(event(&s).get("line").is_none());
    assert!(event(&s).get("anchor").is_none());
}

#[test]
fn an_unresolvable_record_is_an_anomaly_and_is_ignored() {
    let s = snapshot(&placed(), &[record("you", json!({"at":"no such text"}))]);
    assert_eq!(event(&s)["line"], 0);
    assert_ne!(event(&s)["anchor"], "corrected");
    assert!(
        s["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["kind"] == "anchor-not-found" && a["id"] == "rust")
    );
    let s = snapshot(&batched(), &[record("you", json!({"line":99}))]);
    assert!(event(&s).get("line").is_none());
    assert!(s["anomalies"].to_string().contains("anchor-not-found"));
}

fn with_trailer_anchors(anchors: Value) -> Vec<Value> {
    let mut rows = batched();
    rows.push(prompt("p2", "Next"));
    rows.push(reply(
        "a2",
        &format!("Fine.\n{}", trailer(json!({"anchors":anchors}))),
    ));
    rows
}

#[test]
fn trailer_anchors_behave_like_the_cli_record_and_never_touch_state() {
    let via_trailer = snapshot(
        &with_trailer_anchors(json!([{"id":"rust","n":1,"k":1,"at":"On a Rust engine"}])),
        &[],
    );
    let via_record = snapshot(
        &with_trailer_anchors(json!([])),
        &[record("agent", json!({"at":"On a Rust engine"}))],
    );
    assert_eq!(event(&via_trailer), event(&via_record));
    assert_eq!(event(&via_trailer)["anchor"], "corrected");
    assert_eq!(event(&via_trailer)["anchorBy"], "agent");
    assert_eq!(via_trailer["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        via_trailer["items"][0]["history"].as_array().unwrap().len(),
        1
    );
    assert_eq!(via_trailer["items"][0]["on"], "agent");
}

#[test]
fn trailer_anchors_support_line_and_clear_and_bad_entries_are_anomalies() {
    let s = snapshot(
        &with_trailer_anchors(json!([
            {"id":"rust","n":1,"k":1,"line":3},
            {"id":"ghost","n":1,"k":1,"at":"Intro"},
            {"n":1,"k":1,"at":"Intro"},
            {"id":"rust","n":1,"k":1}
        ])),
        &[],
    );
    assert_eq!(event(&s)["line"], 3);
    let kinds: Vec<_> = s["anomalies"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["kind"] == "anchor-not-found")
        .collect();
    assert_eq!(kinds.len(), 3, "{kinds:?}");
    let s = snapshot(
        &with_trailer_anchors(json!([
            {"id":"rust","n":1,"k":1,"line":3},
            {"id":"rust","n":1,"k":1,"clear":true}
        ])),
        &[],
    );
    assert!(event(&s).get("line").is_none());
}

#[test]
fn ancestor_anchor_records_beyond_the_fork_are_dropped_like_amends() {
    let rows = vec![
        prompt("p1", "One"),
        reply(
            "a1",
            &format!(
                "Intro\nBody\n{}",
                trailer(json!({"items":[{"id":"rust","on":"agent","text":"Rust"}]}))
            ),
        ),
        prompt("p2", "Two"),
        reply(
            "a2",
            &format!(
                "Intro two\nBody two\n{}",
                trailer(json!({"items":[{"id":"later","on":"agent","text":"Later"}]}))
            ),
        ),
    ];
    let mut kept = record("you", json!({"line":1}));
    kept["target"]["promptId"] = json!("p1");
    let mut dropped = record("you", json!({"line":1}));
    dropped["target"] = json!({"id":"later","n":2,"k":1,"promptId":"p2"});
    let ledger = Ledger::replay_with_ancestor_logs(
        &join(&rows),
        &[join(&[kept, dropped])],
        "",
        &[HashSet::from(["p1".to_owned()])],
    );
    let s = ledger.snapshot("session", "session.jsonl");
    let by_id = |id: &str| {
        s["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap()["history"][0]
            .clone()
    };
    assert_eq!(by_id("rust")["anchor"], "corrected");
    assert!(by_id("later").get("anchor").is_none());
    assert!(!s["anomalies"].to_string().contains("anchor-not-found"));
}

#[test]
fn cli_appends_one_record_and_replay_applies_it() {
    let s = Session::new(&batched());
    let out = s.run(
        "anchor",
        &["--item", "rust", "--event", "1", "--at", "On a Rust engine"],
    );
    stdout(out);
    let log = fs::read_to_string(&s.log).unwrap();
    assert_eq!(log.lines().count(), 1);
    let record: Value = serde_json::from_str(log.lines().next().unwrap()).unwrap();
    assert_eq!(record["v"], 2);
    assert_eq!(record["kind"], "anchor");
    assert_eq!(record["by"], "you");
    assert_eq!(record["target"]["id"], "rust");
    assert_eq!(record["target"]["n"], 1);
    assert_eq!(record["target"]["k"], 1);
    assert_eq!(record["at"], "On a Rust engine");
    let shown = s.json("show", &["--json"]);
    assert_eq!(shown["items"][0]["history"][0]["line"], 1);
    stdout(s.run(
        "anchor",
        &[
            "--item", "rust", "--event", "1·1", "--line", "3", "--by", "agent",
        ],
    ));
    stdout(s.run("anchor", &["--item", "rust", "--event", "1", "--clear"]));
    assert_eq!(fs::read_to_string(&s.log).unwrap().lines().count(), 3);
    let shown = s.json("show", &["--json"]);
    assert!(shown["items"][0]["history"][0].get("line").is_none());
}

#[test]
fn cli_validation_failures_exit_2_and_append_nothing() {
    let s = Session::new(&batched());
    let cases: Vec<Vec<&str>> = vec![
        vec!["--item", "ghost", "--event", "1", "--at", "Intro"],
        vec!["--item", "rust", "--event", "9", "--at", "Intro"],
        vec!["--item", "rust", "--event", "1·5", "--at", "Intro"],
        vec!["--item", "rust", "--event", "1", "--line", "99"],
        vec!["--item", "rust", "--event", "1", "--at", "not in the reply"],
        vec!["--item", "rust", "--event", "1"],
        vec!["--item", "rust", "--event", "1", "--at", "Intro", "--clear"],
        vec!["--event", "1", "--at", "Intro"],
    ];
    for args in cases {
        let out = s.run("anchor", &args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(!s.log.exists(), "{args:?} wrote a record");
    }
}

#[test]
fn cli_rejects_an_event_where_the_item_has_no_event() {
    let mut rows = batched();
    rows.push(prompt("p2", "Next"));
    rows.push(reply("a2", "Plain answer"));
    let s = Session::new(&rows);
    let out = s.run(
        "anchor",
        &["--item", "rust", "--event", "2", "--at", "Plain"],
    );
    assert_eq!(out.status.code(), Some(2));
    assert!(!s.log.exists());
}

#[test]
fn exchange_json_reports_corrected_placements_and_stops_guessing_them() {
    let s = Session::new(&batched());
    stdout(s.run("anchor", &["--item", "rust", "--event", "1", "--line", "2"]));
    let out = s.json("exchange", &["1", "--json"]);
    assert_eq!(
        out["placements"],
        json!([{"id":"rust","line":2,"anchor":"corrected","by":"you"}])
    );
    assert_eq!(out["guesses"], json!([]));
}

#[test]
fn receipt_adds_one_anchor_line_and_nothing_else() {
    let s = Session::new(&batched());
    let state = s.dir.join("state.json");
    let state = state.to_str().unwrap();
    stdout(s.run("delta", &["--state", state]));
    stdout(s.run(
        "anchor",
        &["--item", "rust", "--event", "1", "--at", "On a Rust engine"],
    ));
    let receipt = stdout(s.run("delta", &["--state", state]));
    assert!(
        receipt.contains("⚓ rust #1·1 → \"On a Rust engine"),
        "{receipt}"
    );
    assert_eq!(receipt.matches('⚓').count(), 1, "{receipt}");
    assert!(!receipt.contains("+ rust"), "{receipt}");
}

#[test]
fn side_log_records_matching_no_exchange_are_orphan_anomalies() {
    // An amend for exchange #9 (only #1 exists), an amend for a turn #1·4 that does not exist,
    // and an anchor record whose promptId and number both miss: each is ignored and reported once.
    let log = [
        json!({"v":2,"kind":"amend","by":"you","at":{"n":9,"k":1,"promptId":"gone"},"items":[{"id":"rust","on":"done"}]}),
        json!({"v":2,"kind":"amend","by":"you","at":{"n":1,"k":4},"items":[{"id":"rust","on":"done"}]}),
        json!({"v":2,"kind":"anchor","by":"you","target":{"id":"rust","n":7,"k":1,"promptId":"gone"},"at":"On a Rust engine"}),
    ];
    let s = snapshot(&batched(), &log);
    assert_eq!(s["items"][0]["on"], "agent");
    let orphans: Vec<_> = s["anomalies"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["kind"] == "orphan-record")
        .collect();
    assert_eq!(orphans.len(), 3, "{orphans:?}");
    let detail = |needle: &str| {
        orphans
            .iter()
            .any(|a| a["detail"].as_str().unwrap().contains(needle))
    };
    assert!(detail("amend record at #9·1"));
    assert!(detail("amend record at #1·4"));
    assert!(detail("anchor record at #7·1"));
    assert!(orphans.iter().all(|a| a["n"] == 0));
}
