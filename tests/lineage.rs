use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, UNIX_EPOCH},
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
        self.run_from(Path::new(env!("CARGO_MANIFEST_DIR")), args)
    }
    fn run_from(&self, cwd: &Path, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .current_dir(cwd)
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
fn fixture_pair() -> (Sandbox, PathBuf, PathBuf, PathBuf) {
    let s = Sandbox::new();
    let parent = s.fixture("parent.jsonl", "parent-id.jsonl");
    let child = s.fixture("child.jsonl", "child-id.jsonl");
    let _parent_log = s.fixture("parent.log.jsonl", "state/parent-id.jsonl");
    let child_log = s.fixture("child.log.jsonl", "child.log.jsonl");
    (s, parent, child, child_log)
}

#[test]
fn child_replays_from_shared_boundary_with_ancestor_log_and_global_exchange_numbers() {
    let (s, parent, child, child_log) = fixture_pair();
    let snapshot: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        child.to_str().unwrap(),
        "--json",
        "--log",
        child_log.to_str().unwrap(),
    ])))
    .unwrap();

    assert_eq!(snapshot["exchanges"].as_array().unwrap().len(), 4);
    assert_eq!(snapshot["exchanges"][0]["promptId"], "p1");
    assert_eq!(snapshot["exchanges"][1]["promptId"], "p2");
    assert_eq!(snapshot["exchanges"][2]["promptId"], "p3");
    assert_eq!(snapshot["exchanges"][3]["promptId"], "p4");
    assert_eq!(snapshot["compactions"][0]["n"], 1);
    assert_eq!(snapshot["items"][0]["id"], "work");
    assert_eq!(snapshot["items"][0]["n"], 1);
    assert_eq!(snapshot["items"][0]["changedN"], 3);
    assert_eq!(snapshot["items"][0]["on"], "done");
    assert_eq!(snapshot["items"][0]["history"][1]["text"], "Parent amend");
    assert_eq!(snapshot["items"][0]["history"][3]["n"], 3);
    assert!(
        snapshot["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["id"] != "wrong")
    );
    assert_eq!(
        snapshot["session"]["parents"],
        json!([{"id":"parent-id","transcript":parent.to_string_lossy()}])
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
    assert!(
        stdout(s.run(&[
            "show",
            child.to_str().unwrap(),
            "--log",
            child_log.to_str().unwrap()
        ]))
        .contains("#4 p4")
    );

    let parent_log = s.0.join("state/parent-id.jsonl");
    let before = fs::read(&parent_log).unwrap();
    stdout(s.run(&[
        "amend",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--at",
        "4",
        "--by",
        "you",
        "--item",
        "next=working:Clarify child work",
    ]));
    assert_eq!(fs::read(&parent_log).unwrap(), before);
    let amended: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        child.to_str().unwrap(),
        "--json",
        "--log",
        child_log.to_str().unwrap(),
    ])))
    .unwrap();
    assert_eq!(amended["items"][1]["on"], "working");
    assert_eq!(amended["items"][1]["text"], "Clarify child work");
    assert!(
        fs::read_to_string(&child_log)
            .unwrap()
            .contains("\"kind\":\"amend\"")
    );
}

#[test]
fn normal_transcripts_ignore_matching_siblings_and_deleted_cached_parents_rescan() {
    let s = Sandbox::new();
    let normal = s.0.join("normal-id.jsonl");
    fs::write(
        &normal,
        json!({"type":"user","uuid":"not-a-boundary","message":{"role":"user","content":"Normal"}})
            .to_string(),
    )
    .unwrap();
    let sibling = s.0.join("sibling.jsonl");
    fs::write(&sibling, json!({"type":"system","subtype":"compact_boundary","uuid":"not-a-boundary","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string()).unwrap();
    let snapshot: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        normal.to_str().unwrap(),
        "--json",
    ])))
    .unwrap();
    assert!(snapshot["session"].get("parents").is_none());

    let continuation = s.0.join("late-child.jsonl");
    fs::write(&continuation, json!({"type":"system","subtype":"compact_boundary","uuid":"late-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string()).unwrap();
    let before_parent: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        continuation.to_str().unwrap(),
        "--json",
    ])))
    .unwrap();
    assert!(before_parent["session"].get("parents").is_none());
    std::thread::sleep(std::time::Duration::from_millis(25));
    fs::write(
        s.0.join("late-parent.jsonl"),
        json!({"type":"user","uuid":"late-fork","message":{"role":"user","content":"Late parent"}})
            .to_string(),
    )
    .unwrap();
    let after_parent: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        continuation.to_str().unwrap(),
        "--json",
    ])))
    .unwrap();
    assert_eq!(after_parent["session"]["parents"][0]["id"], "late-parent");

    let (s, parent, child, child_log) = fixture_pair();
    let cache_file = s.0.join("cache/agent-ledger/child-id.lineage.json");
    let first: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        child.to_str().unwrap(),
        "--json",
        "--log",
        child_log.to_str().unwrap(),
    ])))
    .unwrap();
    assert_eq!(first["session"]["parents"][0]["id"], "parent-id");
    assert!(cache_file.exists(), "lineage result should be cached");
    fs::remove_file(parent).unwrap();
    let second: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        child.to_str().unwrap(),
        "--json",
        "--log",
        child_log.to_str().unwrap(),
    ])))
    .unwrap();
    assert!(second["session"].get("parents").is_none());
    assert_eq!(second["exchanges"].as_array().unwrap().len(), 3);
}

#[test]
fn relative_bare_filename_discovers_sibling_parent() {
    let s = Sandbox::new();
    fs::write(
        s.0.join("parent.jsonl"),
        json!({"type":"user","uuid":"relative-fork","message":{"role":"user","content":"Parent"}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        s.0.join("child.jsonl"),
        json!({"type":"system","subtype":"compact_boundary","uuid":"relative-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string(),
    )
    .unwrap();
    let snapshot: Value = serde_json::from_str(&stdout(
        s.run_from(&s.0, &["show", "child.jsonl", "--json"]),
    ))
    .unwrap();
    assert_eq!(snapshot["session"]["parents"][0]["id"], "parent");
}

#[test]
fn partial_lineage_cache_rescans_when_a_grandparent_is_added() {
    let s = Sandbox::new();
    let parent = s.0.join("parent.jsonl");
    let child = s.0.join("child.jsonl");
    let compact = |uuid: &str| {
        json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string()
    };
    fs::write(
        &parent,
        format!("{}\n{}", compact("parent-fork"), compact("child-fork")),
    )
    .unwrap();
    fs::write(&child, compact("child-fork")).unwrap();
    let first: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(first["session"]["parents"].as_array().unwrap().len(), 1);

    std::thread::sleep(std::time::Duration::from_millis(25));
    fs::write(s.0.join("grandparent.jsonl"), compact("parent-fork")).unwrap();
    let second: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(second["session"]["parents"].as_array().unwrap().len(), 2);
    assert_eq!(second["session"]["parents"][1]["id"], "grandparent");
}

#[test]
fn parent_amendments_are_filtered_by_the_effective_turn_start() {
    let s = Sandbox::new();
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    let compact = json!({"type":"system","subtype":"compact_boundary","uuid":"fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string();
    let prompt = |uuid: &str, text: &str| {
        json!({"type":"user","uuid":uuid,"message":{"role":"user","content":text}}).to_string()
    };
    let reply = |uuid: &str| {
        json!({"type":"assistant","uuid":uuid,"message":{"role":"assistant","content":[{"type":"text","text":"Reply"}]}}).to_string()
    };
    fs::write(
        &parent,
        [
            compact.clone(),
            prompt("p1", "Question"),
            reply("a1"),
            prompt("parent-notify", "<task-notification>Parent continuation"),
            reply("a2"),
        ]
        .join("\n"),
    )
    .unwrap();
    fs::write(
        &child,
        [
            compact,
            prompt("p1", "Question"),
            reply("a1"),
            prompt("child-notify", "<task-notification>Child continuation"),
            reply("a3"),
        ]
        .join("\n"),
    )
    .unwrap();
    let parent_log = s.0.join("state/parent-id.jsonl");
    fs::create_dir_all(parent_log.parent().unwrap()).unwrap();
    fs::write(&parent_log, json!({"v":2,"kind":"amend","by":"you","at":{"n":1,"k":2},"items":[{"id":"parent-turn-only","on":"agent","text":"Wrong branch"}]}).to_string()).unwrap();

    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(
        snapshot["exchanges"][0]["turns"][1]["startId"],
        "child-notify"
    );
    assert!(
        snapshot["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["id"] != "parent-turn-only")
    );
}

#[test]
fn lineage_walks_grandparents_nearest_first_and_resolves_session_ids() {
    let s = Sandbox::new();
    let projects = s.0.join("claude/projects/project");
    fs::create_dir_all(&projects).unwrap();
    let grandparent = projects.join("grand.jsonl");
    let parent = projects.join("parent.jsonl");
    let child = projects.join("child.jsonl");
    fs::write(&grandparent, format!("{}\n{}", json!({"type":"system","subtype":"compact_boundary","uuid":"grand-root","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}), json!({"type":"system","subtype":"compact_boundary","uuid":"parent-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}))).unwrap();
    fs::write(&parent, format!("{}\n{}", json!({"type":"system","subtype":"compact_boundary","uuid":"parent-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}), json!({"type":"system","subtype":"compact_boundary","uuid":"child-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}))).unwrap();
    fs::write(&child, format!("{}\n{}", json!({"type":"system","subtype":"compact_boundary","uuid":"child-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}), json!({"type":"user","uuid":"last","message":{"role":"user","content":"Latest"}}))).unwrap();
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", "child", "--json"]))).unwrap();
    assert_eq!(
        snapshot["session"]["parents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["parent", "grand"]
    );
    assert_eq!(
        snapshot["session"]["parents"][0]["transcript"],
        parent.to_string_lossy().as_ref()
    );

    let header_transcript = s.0.join("state-resolved.jsonl");
    fs::write(&header_transcript, json!({"type":"user","uuid":"header-prompt","message":{"role":"user","content":"Resolved from log header"}}).to_string()).unwrap();
    let header = s.0.join("state/header-session.jsonl");
    fs::create_dir_all(header.parent().unwrap()).unwrap();
    fs::write(
        &header,
        format!(
            "{}\n{}",
            json!({"v":1,"harness":"claude","transcript":header_transcript}),
            json!({"prompt_id":"header-prompt","gist":"Header session log"})
        ),
    )
    .unwrap();
    let header_show = stdout(s.run(&["show", "header-session"]));
    assert!(header_show.contains("Header session log"), "{header_show}");

    let cyclic_x = s.0.join("cycle-x.jsonl");
    let cyclic_y = s.0.join("cycle-y.jsonl");
    let cyclic_z = s.0.join("cycle-z.jsonl");
    let compact = |uuid: &str| {
        json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string()
    };
    fs::write(
        &cyclic_z,
        json!({"type":"user","uuid":"y-fork","message":{"role":"user","content":"Grandparent"}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        &cyclic_y,
        format!("{}\n{}", compact("y-fork"), compact("x-fork")),
    )
    .unwrap();
    fs::write(
        &cyclic_x,
        format!("{}\n{}", compact("x-fork"), compact("y-fork")),
    )
    .unwrap();
    let cycle: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        cyclic_x.to_str().unwrap(),
        "--json",
    ])))
    .unwrap();
    assert_eq!(cycle["session"]["parents"].as_array().unwrap().len(), 2);
    assert_eq!(cycle["session"]["parents"][0]["id"], "cycle-y");
    assert_eq!(cycle["session"]["parents"][1]["id"], "cycle-z");
}

#[test]
fn ancestor_amend_targets_keep_global_numbers_through_a_grandparent_join() {
    let s = Sandbox::new();
    let grandparent = s.0.join("grand.jsonl");
    let parent = s.0.join("parent.jsonl");
    let child = s.0.join("child.jsonl");
    let compact = |uuid: &str| json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"compactMetadata":{"trigger":"auto","preTokens":100,"postTokens":10}});
    let prompt = |id: &str, text: &str| json!({"type":"user","uuid":id,"message":{"role":"user","content":text}});
    let reply = |id: &str, text: &str| json!({"type":"assistant","uuid":id,"message":{"role":"assistant","content":[{"type":"text","text":text}]}});
    let parent_trailer = format!(
        "Parent reply\n<!-- ledger {} -->",
        json!({"items":[{"id":"global-work","on":"agent","text":"Parent work"}]})
    );
    let close_trailer = format!(
        "Closed\n<!-- ledger {} -->",
        json!({"items":[{"id":"global-work","on":"done"}]})
    );
    let write_rows = |path: &Path, rows: Vec<Value>| {
        fs::write(
            path,
            rows.iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap()
    };
    write_rows(
        &grandparent,
        vec![
            prompt("p1", "One"),
            reply("a1", "One answer"),
            prompt("p2", "Two"),
            reply("a2", "Two answer"),
            compact("inner-fork"),
        ],
    );
    write_rows(
        &parent,
        vec![
            compact("inner-fork"),
            prompt("p3", "Parent work"),
            reply("a3", &parent_trailer),
            compact("outer-fork"),
            prompt("p4", "Copied tail"),
            reply("a4", "Copied answer"),
        ],
    );
    write_rows(
        &child,
        vec![
            compact("outer-fork"),
            prompt("p4", "Copied tail"),
            reply("a4", "Copied answer"),
            prompt("p5", "Continue"),
            reply("a5", &close_trailer),
        ],
    );
    let parent_log = s.0.join("state/parent.jsonl");
    fs::create_dir_all(parent_log.parent().unwrap()).unwrap();
    fs::write(&parent_log, json!({"v":2,"kind":"amend","by":"you","at":{"n":3,"k":1},"items":[{"id":"global-work","on":"working","text":"Parent global amend"}]}).to_string()).unwrap();
    let child_log = s.0.join("child.log.jsonl");
    fs::write(&child_log, "").unwrap();

    let snapshot: Value = serde_json::from_str(&stdout(s.run(&[
        "show",
        child.to_str().unwrap(),
        "--json",
        "--log",
        child_log.to_str().unwrap(),
    ])))
    .unwrap();
    assert_eq!(snapshot["exchanges"].as_array().unwrap().len(), 5);
    assert_eq!(
        snapshot["session"]["parents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["parent", "grand"]
    );
    assert_eq!(snapshot["items"][0]["on"], "done");
    assert_eq!(snapshot["items"][0]["history"][1]["n"], 3);
    assert_eq!(
        snapshot["items"][0]["history"][1]["text"],
        "Parent global amend"
    );
}

#[test]
fn non_object_records_cannot_end_a_parent_at_a_matching_array_value() {
    let s = Sandbox::new();
    let parent = s.0.join("parent.jsonl");
    let child = s.0.join("child.jsonl");
    let compact = json!({"type":"system","subtype":"compact_boundary","uuid":"array-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string();
    let prompt = |uuid: &str| {
        json!({"type":"user","uuid":uuid,"message":{"role":"user","content":uuid}}).to_string()
    };
    let reply = |uuid: &str| {
        json!({"type":"assistant","uuid":uuid,"message":{"role":"assistant","content":[{"type":"text","text":"Reply"}]}}).to_string()
    };
    fs::write(
        &parent,
        [
            prompt("p1"),
            reply("a1"),
            json!(["array-fork"]).to_string(),
            prompt("p2"),
            reply("a2"),
            compact.clone(),
        ]
        .join("\n"),
    )
    .unwrap();
    fs::write(&child, [compact, prompt("p3"), reply("a3")].join("\n")).unwrap();

    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(
        snapshot["exchanges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|exchange| exchange["promptId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["p1", "p2", "p3"]
    );
    assert_eq!(snapshot["compactions"][0]["n"], 2);
}

#[test]
fn legacy_negative_lineage_cache_is_invalidated_after_scan_algorithm_changes() {
    let s = Sandbox::new();
    let parent = s.0.join("parent.jsonl");
    let child = s.0.join("child-id.jsonl");
    fs::write(
        &parent,
        json!({"type":"user","uuid":"legacy-fork","message":{"role":"user","content":"Parent"}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        &child,
        json!({"type":"system","subtype":"compact_boundary","uuid":"legacy-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string(),
    )
    .unwrap();
    let cache = s.0.join("cache/agent-ledger/child-id.lineage.json");
    fs::create_dir_all(cache.parent().unwrap()).unwrap();
    let directory_mtime = fs::metadata(&s.0)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        .to_string();
    fs::write(
        cache,
        json!({
            "child": child.canonicalize().unwrap(),
            "firstUuid": "legacy-fork",
            "parents": [],
            "directoryMtime": directory_mtime,
        })
        .to_string(),
    )
    .unwrap();

    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(snapshot["session"]["parents"][0]["id"], "parent");
}

#[test]
fn sibling_search_uses_fork_time_and_scans_large_candidate_files() {
    let s = Sandbox::new();
    let fork_time = UNIX_EPOCH + Duration::from_secs(1_900_000_000);
    let parent = s.0.join("parent.jsonl");
    let boundary = json!({"type":"user","uuid":"far-fork","timestamp":"2030-03-17T17:46:40Z","message":{"role":"user","content":"Shared parent record"}}).to_string();
    fs::write(
        &parent,
        format!(
            "{}\n{boundary}\n{}",
            " ".repeat(12 * 1024 * 1024),
            " ".repeat(12 * 1024 * 1024)
        ),
    )
    .unwrap();
    fs::File::open(&parent)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(fork_time + Duration::from_secs(10)))
        .unwrap();

    for index in 0..64 {
        let sibling = s.0.join(format!("newer-unrelated-{index:03}.jsonl"));
        fs::write(
            &sibling,
            json!({"type":"user","uuid":format!("unrelated-{index}"),"message":{"role":"user","content":"Unrelated"}}).to_string(),
        )
        .unwrap();
        fs::File::open(sibling)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(fork_time + Duration::from_secs(3600)))
            .unwrap();
    }

    let child = s.0.join("child.jsonl");
    fs::write(
        &child,
        json!({"type":"system","subtype":"compact_boundary","uuid":"far-fork","timestamp":"2030-03-17T17:46:40Z","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string(),
    )
    .unwrap();
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(snapshot["session"]["parents"][0]["id"], "parent");
}

#[test]
fn sibling_search_is_bounded_to_the_newest_candidates() {
    let s = Sandbox::new();
    fs::write(
        s.0.join("z-old-parent.jsonl"),
        json!({"type":"user","uuid":"bounded-fork","message":{"role":"user","content":"Parent"}})
            .to_string(),
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(25));
    for index in 0..64 {
        fs::write(s.0.join(format!("candidate-{index:03}.jsonl")), "{}\n").unwrap();
    }
    let child = s.0.join("child.jsonl");
    fs::write(
        &child,
        json!({"type":"system","subtype":"compact_boundary","uuid":"bounded-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string(),
    )
    .unwrap();
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert!(snapshot["session"].get("parents").is_none());
}

#[test]
fn sibling_search_prefers_the_newest_matching_transcript() {
    let s = Sandbox::new();
    let older = s.0.join("older.jsonl");
    let newer = s.0.join("newer.jsonl");
    let child = s.0.join("new-child.jsonl");
    let shared =
        json!({"type":"user","uuid":"same-fork","message":{"role":"user","content":"Parent"}})
            .to_string();
    let boundary = json!({"type":"system","subtype":"compact_boundary","uuid":"same-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string();
    fs::write(&older, &shared).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(25));
    fs::write(&newer, &shared).unwrap();
    fs::write(&child, &boundary).unwrap();
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(snapshot["session"]["parents"][0]["id"], "newer");
}

#[test]
fn three_generation_receipt_cursor_skips_only_parent_acknowledged_amendments() {
    let s = Sandbox::new();
    let grandparent = s.0.join("grand-id.jsonl");
    let parent = s.0.join("parent-id.jsonl");
    let child = s.0.join("child-id.jsonl");
    let compact = |uuid: &str| {
        json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string()
    };
    let prompt = |uuid: &str, text: &str| {
        json!({"type":"user","uuid":uuid,"message":{"role":"user","content":text}}).to_string()
    };
    let reply = |uuid: &str| {
        json!({"type":"assistant","uuid":uuid,"message":{"role":"assistant","content":[{"type":"text","text":"Reply"}]}}).to_string()
    };
    fs::write(
        &grandparent,
        [
            prompt("g1", "Root"),
            reply("ga1"),
            compact("g-fork"),
            prompt("old-p2", "Old branch"),
            reply("old-a2"),
        ]
        .join("\n"),
    )
    .unwrap();
    fs::write(
        &parent,
        [
            compact("g-fork"),
            prompt("p2", "Parent branch"),
            reply("pa2"),
            compact("p-fork"),
            prompt("p3", "Shared parent tail"),
            reply("pa3"),
        ]
        .join("\n"),
    )
    .unwrap();
    fs::write(
        &child,
        [
            compact("p-fork"),
            prompt("p3", "Shared parent tail"),
            reply("pa3"),
            prompt("p4", "Child work"),
            reply("ca4"),
        ]
        .join("\n"),
    )
    .unwrap();

    let state_dir = s.0.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(state_dir.join("grand-id.jsonl"), format!("{}\n{}", json!({"v":2,"kind":"amend","by":"you","at":{"n":1,"k":1},"gist":"Grandparent acknowledged"}), json!({"v":2,"kind":"amend","by":"you","at":{"n":2,"k":1},"gist":"Discarded branch"}))).unwrap();
    fs::write(
        state_dir.join("parent-id.jsonl"),
        json!({"v":2,"kind":"amend","by":"you","at":{"n":3,"k":1},"gist":"Parent acknowledged"})
            .to_string(),
    )
    .unwrap();
    let child_log = s.0.join("child.log.jsonl");
    fs::write(
        &child_log,
        json!({"v":2,"kind":"amend","by":"you","at":{"n":4,"k":1},"gist":"New child metadata"})
            .to_string(),
    )
    .unwrap();
    let parent_state = s.0.join("cache/agent-ledger/parent-id.delivered.json");
    fs::create_dir_all(parent_state.parent().unwrap()).unwrap();
    fs::write(
        &parent_state,
        json!({"lastN":3,"compactions":0,"items":{},"anomalies":[],"amendCount":2}).to_string(),
    )
    .unwrap();

    let receipt = stdout(
        s.run(&[
            "delta",
            child.to_str().unwrap(),
            "--log",
            child_log.to_str().unwrap(),
            "--state",
            s.0.join("three-generation.delivered.json")
                .to_str()
                .unwrap(),
        ]),
    );
    assert!(
        receipt.contains("✎ #4 gist (by you): New child metadata"),
        "{receipt}"
    );
    assert!(
        !receipt.contains("✎ #1 gist (by you): Grandparent acknowledged"),
        "{receipt}"
    );
    assert!(
        !receipt.contains("✎ #3 gist (by you): Parent acknowledged"),
        "{receipt}"
    );
}

#[test]
fn sibling_search_checks_a_bounded_tail_for_late_compaction_boundaries() {
    let s = Sandbox::new();
    let parent = s.0.join("parent.jsonl");
    let record =
        json!({"type":"user","uuid":"late-boundary","message":{"role":"user","content":"Parent"}})
            .to_string();
    fs::write(
        &parent,
        format!(
            "{}\n{record}\n{}",
            " ".repeat(8 * 1024 * 1024),
            " ".repeat(3 * 1024 * 1024),
        ),
    )
    .unwrap();
    let child = s.0.join("child.jsonl");
    fs::write(
        &child,
        json!({"type":"system","subtype":"compact_boundary","uuid":"late-boundary","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string(),
    )
    .unwrap();
    let snapshot: Value =
        serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(snapshot["session"]["parents"][0]["id"], "parent");
}

#[test]
fn seeded_receipt_translates_parent_amendment_cursor_after_filtered_entries() {
    let (s, _parent, child, child_log) = fixture_pair();
    fs::write(
        &child_log,
        json!({"v":2,"kind":"amend","by":"you","at":{"n":4,"k":1},"gist":"Child-only metadata"})
            .to_string(),
    )
    .unwrap();
    let parent_state = s.0.join("cache/agent-ledger/parent-id.delivered.json");
    fs::create_dir_all(parent_state.parent().unwrap()).unwrap();
    fs::write(
        &parent_state,
        json!({"lastN":2,"compactions":0,"items":{},"anomalies":[],"amendCount":2}).to_string(),
    )
    .unwrap();
    let state = s.0.join("translated-cursor.delivered.json");
    let receipt = stdout(s.run(&[
        "delta",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ]));
    assert!(
        receipt.contains("✎ #4 gist (by you): Child-only metadata"),
        "{receipt}"
    );
}

#[test]
fn seeded_cursor_preserves_parent_only_entries_ahead_of_unacknowledged_parent_amends() {
    let (s, _parent, child, child_log) = fixture_pair();
    let parent_log = s.0.join("state/parent-id.jsonl");
    fs::write(
        &parent_log,
        format!(
            "{}\n{}",
            json!({"v":2,"kind":"amend","by":"you","at":{"n":3,"k":1},"gist":"Parent-only acknowledged"}),
            json!({"v":2,"kind":"amend","by":"you","at":{"n":2,"k":1},"gist":"Parent amend not yet acknowledged"}),
        ),
    )
    .unwrap();
    let parent_state = s.0.join("cache/agent-ledger/parent-id.delivered.json");
    fs::create_dir_all(parent_state.parent().unwrap()).unwrap();
    fs::write(
        &parent_state,
        json!({"lastN":2,"compactions":0,"items":{},"anomalies":[],"amendCount":1}).to_string(),
    )
    .unwrap();
    let state = s.0.join("parent-cursor.delivered.json");
    let receipt = stdout(s.run(&[
        "delta",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ]));
    assert!(
        receipt.contains("✎ #2 gist (by you): Parent amend not yet acknowledged"),
        "{receipt}"
    );
    assert!(
        !receipt.contains("✎ #3 gist (by you): Parent-only acknowledged"),
        "{receipt}"
    );
}

#[test]
fn delta_rebaselines_lineage_once_and_seeds_from_parent_receipt_when_child_is_missing() {
    let (s, _parent, child, child_log) = fixture_pair();
    let child_state = s.0.join("old-child.delivered.json");
    fs::write(
        &child_state,
        json!({"lastN":2,"compactions":0,"items":{},"anomalies":[]}).to_string(),
    )
    .unwrap();
    let output = stdout(s.run(&[
        "delta",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--state",
        child_state.to_str().unwrap(),
    ]));
    assert_eq!(
        output.trim(),
        "Ledger continued from parent-id (2 earlier exchanges)."
    );
    assert_eq!(
        stdout(s.run(&[
            "delta",
            child.to_str().unwrap(),
            "--log",
            child_log.to_str().unwrap(),
            "--state",
            child_state.to_str().unwrap()
        ])),
        ""
    );
    use std::io::Write;
    let mut transcript = fs::OpenOptions::new().append(true).open(&child).unwrap();
    writeln!(
        transcript,
        "{}",
        json!({"type":"user","uuid":"p5","message":{"role":"user","content":"New after baseline"}})
    )
    .unwrap();
    let trailer = format!(
        "New item\n<!-- ledger {} -->",
        json!({"items":[{"id":"after","on":"agent","text":"After baseline"}]})
    );
    writeln!(transcript, "{}", json!({"type":"assistant","uuid":"a5","message":{"role":"assistant","content":[{"type":"text","text":trailer}]}})).unwrap();
    let receipt = stdout(s.run(&[
        "delta",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--state",
        child_state.to_str().unwrap(),
    ]));
    assert!(receipt.contains("Ledger receipt since #4"), "{receipt}");
    assert!(
        receipt.contains("+ after [agent] After baseline"),
        "{receipt}"
    );
    assert!(!receipt.contains("Ledger continued from"), "{receipt}");
    assert_eq!(
        stdout(s.run(&[
            "delta",
            child.to_str().unwrap(),
            "--log",
            child_log.to_str().unwrap(),
            "--state",
            child_state.to_str().unwrap()
        ])),
        ""
    );

    let parent_state = s.0.join("cache/agent-ledger/parent-id.delivered.json");
    fs::create_dir_all(parent_state.parent().unwrap()).unwrap();
    fs::write(&parent_state, json!({"lastN":1,"compactions":1,"items":{"work":{"on":"agent","text":"Do work"}},"anomalies":[]}).to_string()).unwrap();
    let fresh_child_state = s.0.join("fresh-child.delivered.json");
    let seeded = stdout(s.run(&[
        "delta",
        child.to_str().unwrap(),
        "--log",
        child_log.to_str().unwrap(),
        "--state",
        fresh_child_state.to_str().unwrap(),
    ]));
    assert!(
        seeded.contains("Ledger continued from parent-id (2 earlier exchanges)."),
        "{seeded}"
    );
    assert!(seeded.contains("✓ work"), "{seeded}");
    assert!(seeded.contains("+ next [agent] Child work"), "{seeded}");
    assert!(!seeded.contains("+ work"), "{seeded}");
    assert_eq!(
        stdout(s.run(&[
            "delta",
            child.to_str().unwrap(),
            "--log",
            child_log.to_str().unwrap(),
            "--state",
            fresh_child_state.to_str().unwrap()
        ])),
        ""
    );
}
