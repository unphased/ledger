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
            .join(format!("lineage-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn fixture(&self, name: &str, dest: &str) -> PathBuf {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/session-lineage").join(name);
        let target = self.0.join(dest);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::copy(source, &target).unwrap();
        target
    }
    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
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
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}
fn stdout(output: Output) -> String {
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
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
        "show", child.to_str().unwrap(), "--json", "--log", child_log.to_str().unwrap(),
    ]))).unwrap();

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
    assert_eq!(snapshot["items"][0]["history"][0]["text"], "Parent amend");
    assert_eq!(snapshot["items"][0]["history"][2]["n"], 3);
    assert!(snapshot["items"].as_array().unwrap().iter().all(|item| item["id"] != "wrong"));
    assert_eq!(snapshot["session"]["parents"], json!([{"id":"parent-id","transcript":parent.to_string_lossy()}]));

    let exchange = stdout(s.run(&["exchange", child.to_str().unwrap(), "1", "--log", child_log.to_str().unwrap()]));
    assert!(exchange.contains("Parent request"), "{exchange}");
    assert!(exchange.contains("Parent answer"), "{exchange}");
    assert_eq!(stdout(s.run(&["show", child.to_str().unwrap(), "--log", child_log.to_str().unwrap()])).contains("#4 p4"), true);
}

#[test]
fn normal_transcripts_ignore_matching_siblings_and_deleted_cached_parents_rescan() {
    let s = Sandbox::new();
    let normal = s.0.join("normal-id.jsonl");
    fs::write(&normal, json!({"type":"user","uuid":"not-a-boundary","message":{"role":"user","content":"Normal"}}).to_string()).unwrap();
    let sibling = s.0.join("sibling.jsonl");
    fs::write(&sibling, json!({"type":"system","subtype":"compact_boundary","uuid":"not-a-boundary","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}).to_string()).unwrap();
    let snapshot: Value = serde_json::from_str(&stdout(s.run(&["show", normal.to_str().unwrap(), "--json"]))).unwrap();
    assert!(snapshot["session"].get("parents").is_none());

    let (s, parent, child, child_log) = fixture_pair();
    let cache_file = s.0.join("cache/agent-ledger/child-id.lineage.json");
    let first: Value = serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json", "--log", child_log.to_str().unwrap()]))).unwrap();
    assert_eq!(first["session"]["parents"][0]["id"], "parent-id");
    assert!(cache_file.exists(), "lineage result should be cached");
    fs::remove_file(parent).unwrap();
    let second: Value = serde_json::from_str(&stdout(s.run(&["show", child.to_str().unwrap(), "--json", "--log", child_log.to_str().unwrap()]))).unwrap();
    assert!(second["session"].get("parents").is_none());
    assert_eq!(second["exchanges"].as_array().unwrap().len(), 3);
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
    let snapshot: Value = serde_json::from_str(&stdout(s.run(&["show", "child", "--json"]))).unwrap();
    assert_eq!(snapshot["session"]["parents"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect::<Vec<_>>(), ["parent", "grand"]);
    assert_eq!(snapshot["session"]["parents"][0]["transcript"], parent.to_string_lossy().as_ref());

    let cyclic_x = s.0.join("cycle-x.jsonl");
    let cyclic_y = s.0.join("cycle-y.jsonl");
    fs::write(&cyclic_x, format!("{}\n{}", json!({"type":"system","subtype":"compact_boundary","uuid":"x-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}), json!({"type":"system","subtype":"compact_boundary","uuid":"y-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}))).unwrap();
    fs::write(&cyclic_y, format!("{}\n{}", json!({"type":"system","subtype":"compact_boundary","uuid":"y-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}), json!({"type":"system","subtype":"compact_boundary","uuid":"x-fork","compactMetadata":{"trigger":"auto","preTokens":10,"postTokens":1}}))).unwrap();
    let cycle: Value = serde_json::from_str(&stdout(s.run(&["show", cyclic_x.to_str().unwrap(), "--json"]))).unwrap();
    assert_eq!(cycle["session"]["parents"].as_array().unwrap().len(), 1);
    assert_eq!(cycle["session"]["parents"][0]["id"], "cycle-y");
}

#[test]
fn delta_rebaselines_lineage_once_and_seeds_from_parent_receipt_when_child_is_missing() {
    let (s, _parent, child, child_log) = fixture_pair();
    let child_state = s.0.join("old-child.delivered.json");
    fs::write(&child_state, json!({"lastN":2,"compactions":0,"items":{},"anomalies":[]}).to_string()).unwrap();
    let output = stdout(s.run(&["delta", child.to_str().unwrap(), "--log", child_log.to_str().unwrap(), "--state", child_state.to_str().unwrap()]));
    assert_eq!(output.trim(), "Ledger continued from parent-id (1 earlier exchanges).");
    assert_eq!(stdout(s.run(&["delta", child.to_str().unwrap(), "--log", child_log.to_str().unwrap(), "--state", child_state.to_str().unwrap()])), "");

    let parent_state = s.0.join("cache/agent-ledger/parent-id.delivered.json");
    fs::create_dir_all(parent_state.parent().unwrap()).unwrap();
    fs::write(&parent_state, json!({"lastN":1,"compactions":1,"items":{"work":{"on":"agent","text":"Do work"}},"anomalies":[]}).to_string()).unwrap();
    let fresh_child_state = s.0.join("fresh-child.delivered.json");
    let seeded = stdout(s.run(&["delta", child.to_str().unwrap(), "--log", child_log.to_str().unwrap(), "--state", fresh_child_state.to_str().unwrap()]));
    assert_eq!(seeded.trim(), "Ledger continued from parent-id (1 earlier exchanges).");
    assert_eq!(stdout(s.run(&["delta", child.to_str().unwrap(), "--log", child_log.to_str().unwrap(), "--state", fresh_child_state.to_str().unwrap()])), "");
}
