use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    os::{
        fd::OwnedFd,
        unix::{fs::PermissionsExt, net::UnixStream},
    },
    path::PathBuf,
    process::{Command, Output, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Session {
    dir: PathBuf,
    transcript: PathBuf,
    log: PathBuf,
}

impl Session {
    fn new() -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "tree-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("session.jsonl");
        fs::write(
            &transcript,
            concat!(
                "{\"type\":\"user\",\"uuid\":\"p1\",\"message\":{\"role\":\"user\",\"content\":\"First question\"}}\n",
                "{\"type\":\"assistant\",\"uuid\":\"a1\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"First answer\"}]}}\n",
                "{\"type\":\"user\",\"uuid\":\"p2\",\"message\":{\"role\":\"user\",\"content\":\"Second question\"}}\n",
                "{\"type\":\"assistant\",\"uuid\":\"a2\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Second answer\"}]}}"
            ),
        )
        .unwrap();
        Self {
            log: dir.join("session.log.jsonl"),
            dir,
            transcript,
        }
    }

    fn run(&self, args: &[&str]) -> Output {
        self.run_input(args, "")
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_agent-ledger"));
        command
            .arg("tree")
            .arg(&self.transcript)
            .args(args)
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"));
        command
    }

    fn run_input(&self, args: &[&str], input: &str) -> Output {
        let mut child = self
            .command(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if !input.is_empty() {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(input.as_bytes())
                .unwrap();
        }
        child.wait_with_output().unwrap()
    }

    fn apply(&self, note: &str, by: &str, ops: Value) -> Output {
        self.run_input(
            &[
                "apply",
                "--note",
                note,
                "--by",
                by,
                "--log",
                self.log.to_str().unwrap(),
            ],
            &ops.to_string(),
        )
    }

    fn records(&self) -> Vec<Value> {
        fs::read_to_string(&self.log)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn run_log(&self, args: &[&str]) -> Output {
        let mut full = args.to_vec();
        full.extend(["--log", self.log.to_str().unwrap()]);
        self.run(&full)
    }

    fn show_json(&self) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .args([
                "show",
                self.transcript.to_str().unwrap(),
                "--json",
                "--log",
                self.log.to_str().unwrap(),
            ])
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .output()
            .unwrap()
    }

    fn model(&self, output: &str) -> PathBuf {
        let path = self.dir.join("model stub.sh");
        fs::write(
            &path,
            format!(
                "#!/bin/sh\nprintf '%s' '{}'\n",
                output.replace('\'', "'\\''")
            ),
        )
        .unwrap();
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
        path
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn success(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn snapshot(session: &Session) -> Value {
    serde_json::from_str(&success(session.show_json())).unwrap()
}

#[test]
fn continuation_inherits_only_tree_events_before_the_fork() {
    let rows = [
        json!({"type":"user","uuid":"p1","message":{"role":"user","content":"First"}}),
        json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":"A1"}]}}),
        json!({"type":"user","uuid":"p2","message":{"role":"user","content":"Second"}}),
        json!({"type":"assistant","uuid":"a2","message":{"role":"assistant","content":[{"type":"text","text":"A2"}]}}),
        json!({"type":"user","uuid":"p3","message":{"role":"user","content":"Third"}}),
        json!({"type":"assistant","uuid":"a3","message":{"role":"assistant","content":[{"type":"text","text":"A3"}]}}),
    ];
    let transcript = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let parent_events = [
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":"topic","label":"Original"}),
        json!({"v":2,"kind":"tree","op":"remove-node","by":"you","at":{"n":3,"promptId":"p3"},"id":"topic"}),
    ];
    let child_events = [
        json!({"v":2,"kind":"tree","op":"rename","by":"you","at":{"n":3,"promptId":"p3"},"id":"topic","label":"Continued"}),
        json!({"v":2,"kind":"tree","op":"place","by":"you","at":{"n":3,"promptId":"p3"},"member":"x:p1","node":"topic"}),
    ];
    let ancestor_log = parent_events
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let child_log = child_events
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let inherited = HashSet::from(["p1".into(), "a1".into(), "p2".into(), "a2".into()]);
    let ledger = agent_ledger::Ledger::replay_with_ancestor_logs(
        &transcript,
        &[ancestor_log],
        &child_log,
        &[inherited],
    );
    let snapshot = ledger.snapshot("child", "child.jsonl");
    assert_eq!(snapshot["tree"][0]["label"], "Continued");
    assert_eq!(snapshot["exchanges"][0]["nodes"], json!(["topic"]));
    assert!(
        snapshot["tree"]
            .as_array()
            .unwrap()
            .iter()
            .any(|node| node["id"] == "topic")
    );
}

#[test]
fn cli_appends_one_prompt_anchored_record_per_operation_and_exposes_snapshot_tree() {
    let s = Session::new();
    fs::write(&s.log, "{\"kept\":true}\n").unwrap();

    success(s.run_log(&[
        "op", "add", "--id", "engine", "--label", "Engine", "--note", "start",
    ]));
    success(s.run_log(&["op", "place", "--member", "x:p1", "--node", "engine"]));

    let lines: Vec<_> = fs::read_to_string(&s.log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(
        serde_json::from_str::<Value>(&lines[0]).unwrap()["kept"],
        true
    );
    let add: Value = serde_json::from_str(&lines[1]).unwrap();
    let place: Value = serde_json::from_str(&lines[2]).unwrap();
    assert_eq!(add["v"], 3);
    assert_eq!(add["batch"]["note"], "start");
    assert_ne!(add["batch"]["id"], place["batch"]["id"]);
    assert!(place["batch"].get("note").is_none());
    let ts = add["ts"].as_str().unwrap();
    assert_eq!(&ts[10..11], "T");
    assert!(ts.ends_with('Z'));
    assert_eq!(add["kind"], "tree");
    assert_eq!(add["op"], "add-node");
    assert_eq!(add["by"], "you");
    assert_eq!(add["at"]["promptId"], "p2");
    assert_eq!(place["op"], "place");
    assert_eq!(place["member"], "x:p1");

    let tree = snapshot(&s);
    assert_eq!(tree["api"], 4);
    assert_eq!(tree["tree"][0]["id"], "engine");
    assert_eq!(tree["tree"][0]["depth"], 1);
    assert!(tree["tree"][0]["color"]["fg"].as_str().is_some());
    assert!(tree["tree"][0]["color"]["bg"].as_str().is_some());
    assert_eq!(tree["exchanges"][0]["nodes"], json!(["engine"]));
    let outline = success(s.run_log(&[]));
    assert!(
        outline.contains("- Engine [engine] ↩ 0 ◐ 0 blocking 0"),
        "{outline}"
    );
    assert!(
        outline.contains("Untagged at root: 1 exchanges, 0 items"),
        "{outline}"
    );
}

#[test]
fn pinned_user_placement_ignores_model_move_and_reports_anomaly() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "one", "--label", "One"]));
    success(s.run_log(&["op", "add", "--id", "two", "--label", "Two"]));
    success(s.run_log(&[
        "op", "place", "--member", "x:p1", "--node", "one", "--by", "you",
    ]));
    success(s.run_log(&[
        "op", "place", "--member", "x:p1", "--node", "two", "--by", "model",
    ]));

    let tree = snapshot(&s);
    assert_eq!(tree["exchanges"][0]["nodes"], json!(["one"]));
    assert!(
        tree["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| { a["kind"] == "pinned-member" && a["id"] == "x:p1" })
    );
}

#[test]
fn removed_tree_auto_returns_usage() {
    let s = Session::new();
    let output = s
        .command(&["auto"])
        .env("PATH", &s.dir)
        .env_remove("AGENT_LEDGER_MODEL_COMMAND")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(
        error.starts_with("agent-ledger: usage: agent-ledger tree <session>"),
        "{error}"
    );
    assert!(!s.log.exists());
}

#[test]
fn model_auto_dry_run_writes_nothing_and_real_run_rejects_unknown_targets() {
    let s = Session::new();
    let model = s.model(concat!(
        "[{\"op\":\"add\",\"id\":\"misc\",\"label\":\"Misc\"},",
        "{\"op\":\"place\",\"member\":\"x:p1\",\"node\":\"miscc\"}]"
    ));
    let model_command = format!("'{}'", model.display());

    let dry = success(s.run_log(&["auto", "--command", &model_command, "--dry-run"]));
    assert!(dry.contains("add-node"), "{dry}");
    assert!(!s.log.exists(), "dry-run wrote the log");

    let actual = success(s.run_log(&["auto", "--command", &model_command]));
    assert!(actual.contains("unknown"), "{actual}");
    let log = fs::read_to_string(&s.log).unwrap();
    let lines: Vec<_> = log.lines().collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let event: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(event["op"], "add-node");
    assert_eq!(event["by"], "model");
    assert_eq!(event["batch"]["note"], "auto");
    assert!(
        event["placer"]
            .as_str()
            .unwrap()
            .starts_with(&format!("{model_command}@"))
    );
    assert_eq!(snapshot(&s)["tree"][0]["id"], "misc");
}

#[test]
fn auto_revalidates_against_edits_made_while_the_model_runs() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "a", "--label", "A"]));
    let model = s.model("");
    fs::write(
        &model,
        r#"#!/bin/sh
"$1" tree "$2" op rename --id a --label 'User label' --log "$3" >/dev/null || exit 1
printf '%s' '[{"op":"rename","id":"a","label":"Model label"}]'
"#,
    )
    .unwrap();
    let command = format!(
        "'{}' '{}' '{}' '{}'",
        model.display(),
        env!("CARGO_BIN_EXE_agent-ledger"),
        s.transcript.display(),
        s.log.display()
    );
    success(s.run_log(&["auto", "--command", &command]));
    let records = s.records();
    assert_eq!(records.len(), 3);
    assert_eq!(records[1]["label"], "User label");
    assert_eq!(records[2]["undo"], json!({}));
    let state: Value = serde_json::from_str(&success(s.run_log(&["view", "--json"]))).unwrap();
    assert_eq!(state["tree"][0]["label"], "User label");
    assert_eq!(state["anomalies"][0]["kind"], "user-rename");
    assert_eq!(state["anomalies"].as_array().unwrap().len(), 1);
}

#[test]
fn cycle_and_unknown_node_operations_are_rejected_without_appending() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "parent", "--label", "Parent"]));
    success(s.run_log(&[
        "op", "add", "--id", "child", "--label", "Child", "--parent", "parent",
    ]));
    let before = fs::read(&s.log).unwrap();

    let cycle = s.run_log(&["op", "move", "--id", "parent", "--parent", "child"]);
    assert!(!cycle.status.success());
    assert!(String::from_utf8_lossy(&cycle.stderr).contains("cycle"));
    let unknown = s.run_log(&["op", "rename", "--id", "chil", "--label", "Renamed"]);
    assert!(!unknown.status.success());
    assert!(String::from_utf8_lossy(&unknown.stderr).contains("child"));
    assert_eq!(fs::read(&s.log).unwrap(), before);
}

#[test]
fn root_is_a_valid_stable_node_id_and_parent_values_are_not_sentinels() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "root", "--label", "Root"]));
    success(s.run_log(&[
        "op", "add", "--id", "branch", "--label", "Branch", "--parent", "root",
    ]));
    let tree = snapshot(&s);
    assert_eq!(tree["tree"][0]["id"], "root");
    assert_eq!(tree["tree"][1]["parent"], "root");
}

#[test]
fn item_ids_are_members_and_unplaced_counts_include_items_and_exchanges() {
    let s = Session::new();
    fs::write(
        &s.log,
        "{\"prompt_id\":\"p1\",\"items\":[{\"id\":\"follow-up\",\"on\":\"user\",\"text\":\"Need confirmation\"}]}\n",
    )
    .unwrap();
    success(s.run_log(&["op", "add", "--id", "work", "--label", "Work"]));
    success(s.run_log(&["op", "place", "--member", "follow-up", "--node", "work"]));

    let tree = snapshot(&s);
    assert_eq!(tree["items"][0]["nodes"], json!(["work"]));
    assert_eq!(tree["untagged"]["exchanges"], 2);
    assert_eq!(tree["untagged"]["items"], 0);
}

#[test]
fn model_auto_accepts_a_fenced_or_chatty_json_array() {
    for wrapped in [
        "```json\n[{\"op\":\"add\",\"id\":\"misc\",\"label\":\"Misc\"}]\n```",
        "Here are the operations:\n[{\"op\":\"add\",\"id\":\"misc\",\"label\":\"Misc\"}]\nDone.",
    ] {
        let s = Session::new();
        let model = s.model(wrapped);
        let model_command = format!("'{}'", model.display());
        let dry = success(s.run_log(&["auto", "--command", &model_command, "--dry-run"]));
        assert!(dry.contains("add-node"), "{dry}");
    }
}

#[test]
fn apply_is_labelled_and_validates_the_whole_batch_before_writing() {
    let s = Session::new();
    let bad = s.apply(
        "bad",
        "agent",
        json!([
            {"op":"add-node","id":"a","label":"A"},
            {"op":"merge","from":"a","into":"missing"}
        ]),
    );
    assert!(!bad.status.success());
    let error = String::from_utf8_lossy(&bad.stderr);
    assert!(
        error.contains("op 2") && error.contains("merge") && error.contains("missing"),
        "{error}"
    );
    assert!(!s.log.exists());
    success(s.apply(
        "seed map",
        "agent",
        json!([
            {"op":"add-node","id":"a","label":"A"},
            {"op":"add-node","id":"b","label":"B","parent":"a"}
        ]),
    ));
    let records = s.records();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0]["batch"], records[1]["batch"]);
    assert_eq!(records[1]["batch"]["note"], "seed map");
    assert_eq!(records[1]["by"], "agent");
    assert_eq!(records[0]["undo"]["nodes"]["a"], Value::Null);
    assert!(records[0]["undo"]["nodes"].get("a").is_some());
    assert_eq!(snapshot(&s)["tree"][1]["parent"], "a");
}

#[test]
fn retracting_three_merges_and_then_retracting_the_retraction_round_trips() {
    let s = Session::new();
    success(s.apply(
        "setup",
        "agent",
        json!([
            {"op":"add-node","id":"a","label":"A"}, {"op":"add-node","id":"b","label":"B"},
            {"op":"add-node","id":"c","label":"C"}, {"op":"add-node","id":"d","label":"D"},
            {"op":"add-node","id":"child","label":"Child","parent":"a"},
            {"op":"link","node":"a","other":"d"}, {"op":"link","node":"b","other":"c"},
            {"op":"focus","nodes":["a","c"]}, {"op":"place","member":"x:p1","node":"c"}
        ]),
    ));
    success(s.run_log(&["op", "place", "--member", "x:p1", "--node", "a"]));
    success(s.run_log(&[
        "op", "place", "--member", "x:p2", "--node", "b", "--by", "model",
    ]));
    success(s.run_log(&["op", "focus", "--nodes", "a,b"]));
    let original = canonical(&s);
    success(s.apply(
        "condense",
        "agent",
        json!([
            {"op":"merge","from":"a","into":"b"},
            {"op":"merge","from":"b","into":"c"},
            {"op":"merge","from":"c","into":"d"}
        ]),
    ));
    let merged = canonical(&s);
    assert_ne!(original, merged);
    let events = s.records();
    let target = events.last().unwrap()["batch"]["id"].as_str().unwrap();
    success(s.run_log(&["retract", "--batch", target]));
    let restored = canonical(&s);
    assert_eq!(restored, original);
    assert_eq!(
        restored["placements"]["x:p1"],
        json!([{"node":"c","by":"agent"},{"node":"a","by":"you"}])
    );
    assert_eq!(restored["placements"]["x:p2"][0]["by"], "model");
    let records = s.records();
    assert_eq!(records.len(), events.len() + 3);
    assert!(
        records[events.len()..]
            .iter()
            .all(|event| event["retracts"] == target && event["undo"].is_object())
    );
    let retraction = records.last().unwrap()["batch"]["id"].as_str().unwrap();
    success(s.run_log(&["retract", "--batch", retraction]));
    assert_eq!(canonical(&s), merged);
}

fn canonical(s: &Session) -> Value {
    agent_ledger::Ledger::replay(
        &fs::read_to_string(&s.transcript).unwrap(),
        &fs::read_to_string(&s.log).unwrap(),
    )
    .tree_state()
    .canonical()
}

#[test]
fn retract_reports_conflicting_revisions_and_writes_nothing() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "a", "--label", "A"]));
    success(s.run_log(&["op", "rename", "--id", "a", "--label", "New A"]));
    success(s.run_log(&["op", "place", "--member", "x:p1", "--node", "a"]));
    let before = fs::read(&s.log).unwrap();
    let invalid = s.run_log(&["retract", "--rev", "1"]);
    assert!(!invalid.status.success());
    let error = String::from_utf8_lossy(&invalid.stderr);
    assert!(error.contains("conflicting revisions: 2, 3"), "{error}");
    assert_eq!(fs::read(&s.log).unwrap(), before);
}

#[test]
fn retract_of_nonlatest_disjoint_revision_preserves_later_node_order() {
    let s = Session::new();
    success(s.apply(
        "seed",
        "you",
        json!([
            {"op":"add-node","id":"a","label":"A"}, {"op":"add-node","id":"b","label":"B"}
        ]),
    ));
    success(s.run_log(&["op", "remove", "--id", "a"]));
    success(s.run_log(&["op", "add", "--id", "c", "--label", "C"]));
    success(s.run_log(&["retract", "--rev", "3"]));
    assert_eq!(
        snapshot(&s)["tree"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["a", "b", "c"]
    );
    assert_eq!(canonical(&s)["retired"], json!([]));
}

#[test]
fn unrelated_links_sharing_an_endpoint_do_not_conflict() {
    let s = Session::new();
    success(s.apply(
        "seed",
        "you",
        json!([
            {"op":"add-node","id":"a","label":"A"}, {"op":"add-node","id":"b","label":"B"},
            {"op":"add-node","id":"c","label":"C"}, {"op":"link","node":"a","other":"b"},
            {"op":"link","node":"a","other":"c"}
        ]),
    ));
    success(s.run_log(&["retract", "--rev", "4"]));
    assert_eq!(snapshot(&s)["links"], json!([{"node":"a","other":"c"}]));
    let conflict = s.run_log(&["retract", "--rev", "1"]);
    assert!(!conflict.status.success());
    assert!(String::from_utf8_lossy(&conflict.stderr).contains("conflicting revisions: "));
}

#[test]
fn legacy_conflict_sees_a_write_shadowed_by_exchange_order() {
    let s = Session::new();
    let rows = [
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1},"id":"x","label":"Original"}),
        json!({"v":2,"kind":"tree","op":"rename","by":"you","at":{"n":2},"id":"x","label":"Late"}),
        json!({"v":2,"kind":"tree","op":"rename","by":"you","at":{"n":1},"id":"x","label":"Early"}),
    ];
    let before = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(&s.log, &before).unwrap();
    assert_eq!(snapshot(&s)["tree"][0]["label"], "Late");
    let conflict = s.run_log(&["retract", "--rev", "2"]);
    assert!(!conflict.status.success());
    assert!(String::from_utf8_lossy(&conflict.stderr).contains("conflicting revisions: 3"));
    assert_eq!(fs::read_to_string(&s.log).unwrap(), before);

    success(s.run_log(&["retract", "--rev", "3"]));
    let conflict = s.run_log(&["retract", "--rev", "2"]);
    assert!(!conflict.status.success());
    assert!(String::from_utf8_lossy(&conflict.stderr).contains("conflicting revisions: 4"));
}

#[test]
fn a_malformed_suffix_cannot_invalidate_an_earlier_compensation() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "a", "--label", "A"]));
    success(s.run_log(&["retract", "--rev", "1"]));
    let output = |args| -> Value { serde_json::from_str(&success(s.run_log(args))).unwrap() };
    let prefix = output(&["view", "--json"]);
    let records = s.records();
    let mut corrupt = records[0].clone();
    corrupt["batch"]["id"] = records[1]["batch"]["id"].clone();
    let mut file = fs::OpenOptions::new().append(true).open(&s.log).unwrap();
    writeln!(file, "{corrupt}").unwrap();
    assert_eq!(output(&["view", "--at", "2", "--json"]), prefix);
    assert_eq!(output(&["view", "--json"])["tree"][0]["id"], "a");
}

#[test]
fn retract_refuses_to_restore_an_edge_that_would_create_a_cycle() {
    let s = Session::new();
    success(s.apply(
        "seed",
        "agent",
        json!([
            {"op":"add-node","id":"old-root","label":"Old Root"},
            {"op":"add-node","id":"old-parent","label":"Old Parent","parent":"old-root"},
            {"op":"add-node","id":"x","label":"X","parent":"old-parent"},
            {"op":"add-node","id":"y","label":"Y","parent":"x"},
            {"op":"move-node","id":"x"}
        ]),
    ));
    success(s.run_log(&["op", "move", "--id", "old-root", "--parent", "y"]));
    let before = fs::read(&s.log).unwrap();
    let output = s.run_log(&["retract", "--rev", "5"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("conflicting revisions: 6"));
    assert_eq!(fs::read(&s.log).unwrap(), before);
}

#[test]
fn retraction_can_target_a_legacy_record_by_revision() {
    let s = Session::new();
    fs::write(
        &s.log,
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1},"id":"a","label":"A"})
            .to_string(),
    )
    .unwrap();
    assert_eq!(snapshot(&s)["tree"][0]["id"], "a");
    success(s.run_log(&["retract", "--rev", "1"]));
    assert_eq!(snapshot(&s)["tree"], json!([]));
    success(s.run_log(&["retract", "--rev", "2"]));
    assert_eq!(snapshot(&s)["tree"][0]["id"], "a");
}

#[test]
fn view_at_counts_only_physical_tree_records_and_rewinds_diagnostics() {
    let s = Session::new();
    fs::write(&s.log, format!("{}\n{}\n", json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1},"id":"a","label":"A"}), json!({"v":2,"kind":"amend","by":"you","at":{"n":1}}))).unwrap();
    success(s.run_log(&["op", "place", "--node", "a", "--member", "x:p1"]));
    success(s.run_log(&[
        "op", "unplace", "--node", "a", "--member", "x:p1", "--by", "model",
    ]));
    success(s.run_log(&["op", "rename", "--id", "a", "--label", "Renamed"]));
    let view = |rev: &str| -> Value {
        serde_json::from_str(&success(s.run_log(&["view", "--at", rev, "--json"]))).unwrap()
    };
    assert_eq!(view("0")["tree"], json!([]));
    assert_eq!(view("2")["tree"][0]["label"], "A");
    assert_eq!(view("2")["anomalies"], json!([]));
    assert_eq!(view("3")["treeRevision"], 3);
    assert_eq!(view("3")["anomalies"][0]["kind"], "pinned-member");
    assert!(success(s.run_log(&["view", "--at", "4"])).contains("Renamed"));
    assert!(!s.run_log(&["view", "--at", "5"]).status.success());
}

#[test]
fn legacy_log_groups_consecutive_prompt_and_author_runs_and_retracts_them() {
    let s = Session::new();
    let legacy = |prompt, by, operation: Value| {
        let mut row = operation;
        row["v"] = json!(2);
        row["kind"] = json!("tree");
        row["at"] = json!({"promptId":prompt});
        row["by"] = json!(by);
        row
    };
    let mut rows = vec![
        legacy("p1", "you", json!({"op":"add-node","id":"a","label":"A"})),
        json!({"v":2,"kind":"amend","by":"you","at":{"n":1}}),
        legacy("p1", "you", json!({"op":"add-node","id":"b","label":"B"})),
        legacy("p1", "agent", json!({"op":"add-node","id":"c","label":"C"})),
        legacy(
            "p2",
            "agent",
            json!({"op":"place","member":"x:p1","node":"a"}),
        ),
        legacy(
            "p2",
            "you",
            json!({"op":"place","member":"x:p2","node":"b"}),
        ),
    ];
    let write_rows = |rows: &[Value]| {
        fs::write(
            &s.log,
            rows.iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
    };
    write_rows(&rows);
    let before = canonical(&s);
    rows.extend([
        legacy("p2", "agent", json!({"op":"merge","from":"a","into":"b"})),
        legacy("p2", "agent", json!({"op":"merge","from":"b","into":"c"})),
    ]);
    write_rows(&rows);
    let read =
        || -> Vec<Value> { serde_json::from_str(&success(s.run_log(&["log", "--json"]))).unwrap() };
    let batches = read();
    let bounds: Vec<_> = batches
        .iter()
        .map(|batch| json!([batch["firstRevision"], batch["lastRevision"], batch["by"]]))
        .collect();
    assert_eq!(
        bounds,
        vec![
            json!([1, 2, "you"]),
            json!([3, 3, "agent"]),
            json!([4, 4, "agent"]),
            json!([5, 5, "you"]),
            json!([6, 7, "agent"])
        ]
    );
    let first = batches[0]["id"].as_str().unwrap();
    let mut later = batches[4].clone();
    assert!(first.starts_with("legacy:"));
    let untouched = fs::read(&s.log).unwrap();
    let failure = s.run_log(&["retract", "--batch", first]);
    assert!(!failure.status.success());
    assert!(String::from_utf8_lossy(&failure.stderr).contains("conflicting revisions:"));
    assert_eq!(fs::read(&s.log).unwrap(), untouched);

    assert_ne!(canonical(&s), before);
    let target = later["id"].as_str().unwrap();
    success(s.run_log(&["retract", "--batch", target]));
    assert_eq!(canonical(&s), before);
    let after = read();
    assert_eq!(after[4]["id"], target);
    assert_eq!(after[5]["opCounts"], json!({"retract":2}));
    later["retracted"] = json!(true);
    later["retractedCount"] = json!(2);
    assert_eq!(after[4], later);

    // A revision selector still undoes one record within a group. Older
    // compensations used the singleton id and offset 1 for the same record.
    write_rows(&rows[..rows.len() - 1]);
    let one_merge = canonical(&s);
    write_rows(&rows);
    success(s.run_log(&["retract", "--rev", "7"]));
    assert_eq!(canonical(&s), one_merge);
    let mut compensation = s.records().pop().unwrap();
    assert_eq!(compensation["target"], 2);
    compensation["retracts"] = json!("legacy:9323549da866f74d:1");
    compensation["target"] = json!(1);
    rows.push(compensation);
    write_rows(&rows);
    assert_eq!(canonical(&s), one_merge);
    assert_eq!(read()[4]["retractedCount"], 1);
}

#[test]
fn tree_log_and_view_exit_quietly_when_stdout_is_closed() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "a", "--label", "A"]));
    for args in [
        &["log"][..],
        &["log", "--json"],
        &["view"],
        &["view", "--json"],
    ] {
        let (reader, writer) = UnixStream::pair().unwrap();
        drop(reader);
        let output = s
            .command(args)
            .args(["--log", s.log.to_str().unwrap()])
            .stdout(Stdio::from(OwnedFd::from(writer)))
            .output()
            .unwrap();
        assert!(
            output.status.success() && output.stderr.is_empty(),
            "{args:?}: {output:?}"
        );
    }
}

#[test]
fn log_summarizes_batches_and_effective_retraction_status() {
    let s = Session::new();
    success(s.apply(
        "topics",
        "agent",
        json!([
            {"op":"add-node","id":"a","label":"A"}, {"op":"add-node","id":"b","label":"B"}
        ]),
    ));
    let records = s.records();
    let target = records[0]["batch"]["id"].as_str().unwrap();
    let read =
        || -> Value { serde_json::from_str(&success(s.run_log(&["log", "--json"]))).unwrap() };
    success(s.run_log(&["retract", "--rev", "2"]));
    let first = read();
    assert_eq!(first[0]["id"], target);
    assert_eq!(first[0]["firstRevision"], 1);
    assert_eq!(first[0]["lastRevision"], 2);
    assert_eq!(first[0]["ts"], records[0]["ts"]);
    assert_eq!(first[0]["by"], "agent");
    assert_eq!(first[0]["placer"], Value::Null);
    assert_eq!(first[0]["note"], "topics");
    assert_eq!(first[0]["opCounts"], json!({"add-node":2}));
    assert_eq!(first[0]["retracted"], false);
    assert_eq!(first[0]["retractedCount"], 1);
    assert_eq!(first[1]["retracts"], target);
    success(s.run_log(&["retract", "--rev", "3"]));
    let second = read();
    assert_eq!(second[0]["retractedCount"], 0);
    assert_eq!(second[1]["retracted"], true);
    assert_eq!(second[2]["retracts"], first[1]["id"]);
    let text = success(s.run_log(&["log"]));
    assert!(
        text.contains("topics") && text.contains("retracted") && text.contains("retracts"),
        "{text}"
    );
}

#[test]
fn a_tampered_undo_is_reported_without_changing_the_tree() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "a", "--label", "A"]));
    let mut event = s.records().remove(0);
    event["undo"] = json!({});
    fs::write(&s.log, event.to_string()).unwrap();
    let tree = snapshot(&s);
    assert_eq!(tree["tree"][0]["id"], "a");
    assert!(
        tree["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["kind"] == "undo-mismatch")
    );
}
