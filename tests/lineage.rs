use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "lineage-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn fixture(&self, name: &str, dest: &str) -> PathBuf {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures/session-lineage")
            .join(name);
        let target = self.0.join(dest);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::copy(source, &target).unwrap();
        target
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")))
            .args(args)
            .env("HOME", &self.0)
            .env("LEDGER_DIR", self.0.join("state"))
            .env("XDG_CACHE_HOME", self.0.join("cache"))
            .env("CLAUDE_CONFIG_DIR", self.0.join("claude"))
            .output()
            .unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn snapshot(s: &Sandbox, args: &[&str]) -> Value {
    serde_json::from_str(&stdout(s.run(args))).unwrap()
}

fn compact(uuid: &str) -> Value {
    json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"compactMetadata":{"trigger":"auto","preTokens":100,"postTokens":10}})
}

fn prompt(uuid: &str, text: &str) -> Value {
    json!({"type":"user","uuid":uuid,"message":{"role":"user","content":text}})
}

fn reply(uuid: &str, text: &str) -> Value {
    json!({"type":"assistant","uuid":uuid,"message":{"role":"assistant","content":[{"type":"text","text":text}]}})
}

#[test]
fn lineage_stitching_preserves_turn_and_input_timestamps() {
    let s = Sandbox::new();
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    let mut parent_prompt = prompt("p1", "Parent");
    parent_prompt["timestamp"] = json!("2025-01-01T00:00:00Z");
    let mut input = json!({"type":"attachment","uuid":"q1","attachment":{"type":"queued_command","prompt":"Mid-turn","commandMode":"prompt"}});
    input["timestamp"] = json!("2025-01-01T00:00:01Z");
    let mut parent_reply = reply("f1", "Parent answer");
    parent_reply["timestamp"] = json!("2025-01-01T00:00:02Z");
    let mut boundary = compact("shared-boundary");
    boundary["timestamp"] = json!("2025-01-01T00:00:03Z");
    write_rows(
        &parent,
        [
            parent_prompt,
            input,
            parent_reply,
            boundary,
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-id"}),
        ],
    );
    let mut child_prompt = prompt("p2", "Child");
    child_prompt["timestamp"] = json!("2025-01-02T00:00:00Z");
    let mut child_reply = reply("f2", "Child answer");
    child_reply["timestamp"] = json!("2025-01-02T00:00:01Z");
    write_rows(
        &child,
        [compact("shared-boundary"), child_prompt, child_reply],
    );

    let result = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert_eq!(
        result["exchanges"][0]["turns"][0]["startTs"],
        "2025-01-01T00:00:00Z"
    );
    assert_eq!(
        result["exchanges"][0]["turns"][0]["finalTs"],
        "2025-01-01T00:00:02Z"
    );
    assert_eq!(
        result["exchanges"][0]["turns"][0]["inputs"][0]["ts"],
        "2025-01-01T00:00:01Z"
    );
    assert_eq!(
        result["exchanges"][1]["turns"][0]["startTs"],
        "2025-01-02T00:00:00Z"
    );
    assert_eq!(
        result["exchanges"][1]["turns"][0]["finalTs"],
        "2025-01-02T00:00:01Z"
    );
}

fn write_rows(path: &Path, rows: impl IntoIterator<Item = Value>) {
    fs::write(
        path,
        rows.into_iter()
            .map(|row| row.to_string())
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
}

#[test]
fn child_uses_parent_continued_in_marker_and_replays_with_global_numbers() {
    let s = Sandbox::new();
    let parent = s.fixture("parent.jsonl", "parent-id.jsonl");
    let child = s.fixture("child.jsonl", "child-id.jsonl");
    s.fixture("parent.log.jsonl", "state/parent-id.jsonl");
    let child_log = s.fixture("child.log.jsonl", "child.log.jsonl");

    let snapshot = snapshot(
        &s,
        &[
            "show",
            child.to_str().unwrap(),
            "--json",
            "--log",
            child_log.to_str().unwrap(),
        ],
    );
    assert_eq!(snapshot["session"]["parents"][0]["id"], "parent-id");
    assert_eq!(
        snapshot["session"]["parents"][0]["transcript"],
        parent.to_string_lossy().as_ref()
    );
    assert_eq!(
        snapshot["exchanges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|exchange| exchange["promptId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["p1", "p2", "p3", "p4"]
    );
    assert_eq!(snapshot["items"][0]["n"], 1);
    assert_eq!(snapshot["items"][0]["changedN"], 3);
    assert_eq!(snapshot["items"][0]["on"], "done");
    assert_eq!(snapshot["items"][0]["history"][1]["text"], "Parent amend");
    assert!(
        snapshot["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["id"] != "wrong")
    );

    let exchange = stdout(s.run(&[
        "exchange",
        child.to_str().unwrap(),
        "1",
        "--log",
        child_log.to_str().unwrap(),
    ]));
    assert!(exchange.contains("Parent request"), "{exchange}");
    assert!(exchange.contains("Parent answer"), "{exchange}");
}

#[test]
fn receipt_acknowledges_a_new_parent_relabel_without_repeating_child_relabels() {
    let s = Sandbox::new();
    let parent = s.fixture("parent.jsonl", "parent-id.jsonl");
    let child = s.fixture("child.jsonl", "child-id.jsonl");
    let (parent, child) = (parent.to_str().unwrap(), child.to_str().unwrap());
    let state = s.0.join("receipt.json");
    let delta = ["delta", child, "--state", state.to_str().unwrap()];
    stdout(s.run(&delta));
    stdout(s.run(&[
        "threads",
        child,
        "relabel",
        "--from",
        "3",
        "--to",
        "4",
        "--label",
        "Child label",
    ]));
    let receipt = stdout(s.run(&delta));
    assert!(
        receipt.contains("≡ threads #3–4 → \"Child label\""),
        "{receipt}"
    );
    stdout(s.run(&[
        "threads",
        parent,
        "relabel",
        "--from",
        "1",
        "--to",
        "1",
        "--label",
        "Parent label",
    ]));
    let receipt = stdout(s.run(&delta));
    assert!(
        receipt.contains("≡ threads #1–1 → \"Parent label\""),
        "{receipt}"
    );
    assert!(!receipt.contains("Child label"), "{receipt}");
    assert!(stdout(s.run(&delta)).is_empty());
}

#[test]
fn amend_anchor_prompt_uuid_survives_later_lineage_stitching() {
    let s = Sandbox::new();
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    let child_log = s.0.join("child-amends.jsonl");
    write_rows(
        &parent,
        [
            prompt("parent-prompt", "Parent exchange"),
            reply("parent-reply", "Parent answer"),
            compact("shared-boundary"),
        ],
    );
    write_rows(
        &child,
        [
            compact("shared-boundary"),
            prompt("child-prompt", "Child exchange"),
            reply("child-reply", "Child answer"),
        ],
    );

    // Before the continued-in marker exists, the child prompt is exchange #1.
    stdout(s.run(&[
        "amend",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--at",
        "1",
        "--item",
        "anchored=agent:Stable anchor",
    ]));
    let record: Value = serde_json::from_str(
        fs::read_to_string(&child_log)
            .unwrap()
            .lines()
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(record["at"], json!({"n":1,"k":1,"promptId":"child-prompt"}));

    write_rows(
        &parent,
        [
            prompt("parent-prompt", "Parent exchange"),
            reply("parent-reply", "Parent answer"),
            compact("shared-boundary"),
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-id"}),
        ],
    );
    let cache = s.0.join("cache/agent-ledger/child-id.lineage.json");
    let _ = fs::remove_file(cache);
    let snapshot = snapshot(
        &s,
        &[
            "show",
            child.to_str().unwrap(),
            "--json",
            "--log",
            child_log.to_str().unwrap(),
        ],
    );
    assert_eq!(snapshot["exchanges"][0]["promptId"], "parent-prompt");
    assert_eq!(snapshot["exchanges"][1]["promptId"], "child-prompt");
    assert_eq!(snapshot["items"][0]["id"], "anchored");
    assert_eq!(snapshot["items"][0]["n"], 2);
}

#[test]
fn sibling_continuations_with_a_shared_compaction_uuid_resolve_to_their_parent() {
    let s = Sandbox::new();
    let parent = s.0.join("parent-id.jsonl");
    write_rows(
        &parent,
        [
            prompt("before", "Parent exchange"),
            reply("answer", "Parent answer"),
            compact("same-boundary"),
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-one"}),
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-two"}),
        ],
    );
    let one = s.0.join("child-one.jsonl");
    let two = s.0.join("child-two.jsonl");
    write_rows(
        &one,
        [compact("same-boundary"), prompt("one-prompt", "One")],
    );
    write_rows(
        &two,
        [compact("same-boundary"), prompt("two-prompt", "Two")],
    );

    for (child, other) in [(&one, "child-two"), (&two, "child-one")] {
        let result = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
        assert_eq!(result["session"]["parents"][0]["id"], "parent-id");
        assert_ne!(result["session"]["parents"][0]["id"], other);
    }
}

#[test]
fn lineage_recurses_through_grandparents_nearest_first() {
    let s = Sandbox::new();
    let grand = s.0.join("grand-id.jsonl");
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    write_rows(
        &grand,
        [
            prompt("g1", "Grandparent"),
            reply("ga1", "Root answer"),
            json!({"type":"continued-in","sessionId":"grand-id","continuedInSessionId":"parent-id"}),
        ],
    );
    write_rows(
        &parent,
        [
            compact("parent-boundary"),
            prompt("p1", "Parent"),
            reply("pa1", "Parent answer"),
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-id"}),
        ],
    );
    write_rows(&child, [compact("child-boundary"), prompt("c1", "Child")]);

    let result = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert_eq!(
        result["session"]["parents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|parent| parent["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["parent-id", "grand-id"]
    );
    assert_eq!(result["exchanges"].as_array().unwrap().len(), 3);
}

#[test]
fn grandparent_resumed_amend_cannot_target_a_parent_exchange() {
    let s = Sandbox::new();
    let grand = s.0.join("grand-id.jsonl");
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    write_rows(
        &grand,
        [
            prompt("g1", "Grandparent exchange"),
            reply("ga1", "Grandparent answer"),
            json!({"type":"continued-in","sessionId":"grand-id","continuedInSessionId":"parent-id"}),
            prompt("resumed-g2", "Grandparent resumed"),
            reply("resumed-ga2", "Resumed answer"),
        ],
    );
    write_rows(
        &parent,
        [
            compact("parent-boundary"),
            prompt("p1", "Parent exchange"),
            reply(
                "pa1",
                &format!(
                    "Parent answer\n<!-- ledger {} -->",
                    json!({"items":[{"id":"work","on":"agent","text":"Parent work"}]})
                ),
            ),
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-id"}),
        ],
    );
    write_rows(
        &child,
        [compact("child-boundary"), prompt("c1", "Child exchange")],
    );

    let state = s.0.join("state");
    fs::create_dir_all(&state).unwrap();
    fs::write(
        state.join("grand-id.jsonl"),
        json!({"v":2,"kind":"amend","by":"you","at":{"n":2,"k":1},"gist":"Resumed grandparent gist","items":[{"id":"work","on":"done","text":"Resumed grandparent amend"},{"id":"grand-resumed-only","on":"agent","text":"Must be excluded"}]}).to_string(),
    )
    .unwrap();
    fs::write(
        state.join("parent-id.jsonl"),
        json!({"v":2,"kind":"amend","by":"you","at":{"n":2,"k":1},"items":[{"id":"work","on":"working","text":"Parent amend"}]}).to_string(),
    )
    .unwrap();

    let result = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert_eq!(
        result["exchanges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|exchange| exchange["promptId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["g1", "p1", "c1"]
    );
    assert_eq!(result["items"][0]["on"], "working");
    assert_eq!(result["items"][0]["text"], "Parent amend");
    assert_eq!(result["exchanges"][1]["gist"], "");
    assert!(
        result["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["id"] != "grand-resumed-only")
    );
}

#[test]
fn missing_parent_is_cached_briefly_then_rechecked() {
    let s = Sandbox::new();
    let child = s.0.join("child-id.jsonl");
    write_rows(&child, [compact("boundary")]);
    let cache_path = s.0.join("cache/agent-ledger/child-id.lineage.json");

    let first = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert!(first["session"].get("parents").is_none());
    let mut cache: Value = serde_json::from_slice(&fs::read(&cache_path).unwrap()).unwrap();
    assert_eq!(cache["parents"], json!([]));
    assert!(cache["checkedAt"].as_u64().is_some());

    write_rows(
        &s.0.join("parent-id.jsonl"),
        [json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-id"})],
    );
    let cached_negative = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert!(cached_negative["session"].get("parents").is_none());

    cache["checkedAt"] = json!(0);
    fs::write(&cache_path, cache.to_string()).unwrap();
    let checked_again = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert_eq!(checked_again["session"]["parents"][0]["id"], "parent-id");

    fs::remove_file(s.0.join("parent-id.jsonl")).unwrap();
    let missing_file = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert!(missing_file["session"].get("parents").is_none());
}

#[test]
fn session_ids_still_resolve_from_projects_and_log_headers() {
    let s = Sandbox::new();
    let projects = s.0.join("claude/projects/project");
    fs::create_dir_all(&projects).unwrap();
    write_rows(
        &projects.join("project-session.jsonl"),
        [prompt("project-prompt", "Project session")],
    );
    let project_result = snapshot(&s, &["show", "project-session", "--json"]);
    assert_eq!(project_result["session"]["id"], "project-session");

    let transcript = s.0.join("header-transcript.jsonl");
    write_rows(&transcript, [prompt("header-prompt", "Header session")]);
    let state = s.0.join("state/header-session.jsonl");
    fs::create_dir_all(state.parent().unwrap()).unwrap();
    fs::write(
        state,
        json!({"v":1,"harness":"claude","transcript":transcript}).to_string(),
    )
    .unwrap();
    let header_result = snapshot(&s, &["show", "header-session", "--json"]);
    assert_eq!(header_result["session"]["id"], "header-session");
    assert_eq!(header_result["exchanges"][0]["promptId"], "header-prompt");
}

#[test]
fn ordinary_transcript_does_not_search_or_cache_sibling_lineage() {
    let s = Sandbox::new();
    let ordinary = s.0.join("ordinary-id.jsonl");
    write_rows(&ordinary, [prompt("ordinary-id", "Ordinary session")]);
    write_rows(
        &s.0.join("sibling.jsonl"),
        [json!({"type":"continued-in","sessionId":"sibling","continuedInSessionId":"ordinary-id"})],
    );

    let result = snapshot(&s, &["show", ordinary.to_str().unwrap(), "--json"]);
    assert!(result["session"].get("parents").is_none());
    assert!(
        !s.0.join("cache/agent-ledger/ordinary-id.lineage.json")
            .exists()
    );
}

#[test]
fn parent_resumed_after_fork_and_its_later_amends_are_excluded() {
    let s = Sandbox::new();
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    write_rows(
        &parent,
        [
            prompt("p1", "Before fork"),
            reply("a1", "Before answer"),
            json!({"type":"continued-in","sessionId":"parent-id","continuedInSessionId":"child-id"}),
            prompt("resumed-prompt", "Parent resumed"),
            reply("resumed-answer", "Parent's later exchange"),
        ],
    );
    write_rows(
        &child,
        [
            compact("boundary"),
            prompt("child-prompt", "Child exchange"),
            reply(
                "child-answer",
                &format!(
                    "Child answer\n<!-- ledger {} -->",
                    json!({"items":[{"id":"child-work","on":"agent","text":"Child-owned work"}]})
                ),
            ),
        ],
    );
    let parent_log = s.0.join("state/parent-id.jsonl");
    fs::create_dir_all(parent_log.parent().unwrap()).unwrap();
    fs::write(
        &parent_log,
        json!({"v":2,"kind":"amend","by":"you","at":{"n":1,"k":1,"promptId":"resumed-prompt"},"items":[{"id":"child-work","on":"working","text":"Parent future amend"}]}).to_string(),
    )
    .unwrap();

    let result = snapshot(&s, &["show", child.to_str().unwrap(), "--json"]);
    assert_eq!(result["exchanges"].as_array().unwrap().len(), 2);
    assert!(
        result["exchanges"]
            .as_array()
            .unwrap()
            .iter()
            .all(|exchange| exchange["promptId"] != "resumed-prompt")
    );
    assert_eq!(result["items"][0]["on"], "agent");
    assert_eq!(result["items"][0]["text"], "Child-owned work");
    assert_eq!(result["items"][0]["n"], 2);
    assert_eq!(result["items"][0]["history"].as_array().unwrap().len(), 1);
}

#[test]
fn receipt_reports_lineage_change_once_then_resumes_normal_receipts() {
    let s = Sandbox::new();
    let parent = s.fixture("parent.jsonl", "parent-id.jsonl");
    let child = s.fixture("child.jsonl", "child-id.jsonl");
    let _ = parent;
    let child_log = s.fixture("child.log.jsonl", "child.log.jsonl");
    let state = s.0.join("delivered.json");
    fs::write(
        &state,
        json!({"lastN":4,"compactions":0,"items":{},"anomalies":[],"amendCount":0,"lineage":["old-parent"]}).to_string(),
    )
    .unwrap();

    let args = [
        "delta",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ];
    assert_eq!(
        stdout(s.run(&args)).trim(),
        "Ledger continued from parent-id (2 earlier exchanges)."
    );
    assert_eq!(stdout(s.run(&args)), "");

    use std::io::Write;
    let mut transcript = fs::OpenOptions::new().append(true).open(&child).unwrap();
    writeln!(transcript, "{}", prompt("p5", "After baseline")).unwrap();
    writeln!(
        transcript,
        "{}",
        reply(
            "a5",
            &format!(
                "New item\n<!-- ledger {} -->",
                json!({"items":[{"id":"after","on":"agent","text":"After baseline"}]})
            )
        )
    )
    .unwrap();
    let receipt = stdout(s.run(&args));
    assert!(!receipt.contains("Ledger continued from"), "{receipt}");
    assert!(
        receipt.contains("+ after [agent] After baseline"),
        "{receipt}"
    );
}
