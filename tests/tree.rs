use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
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
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg("tree")
            .arg(&self.transcript)
            .args(args)
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .output()
            .unwrap()
    }

    fn run_log(&self, args: &[&str]) -> Output {
        let mut full = args.to_vec();
        full.extend(["--log", self.log.to_str().unwrap()]);
        self.run(&full)
    }

    fn model(&self, output: &str) -> PathBuf {
        let path = self.dir.join("model-stub.sh");
        fs::write(&path, format!("#!/bin/sh\nprintf '%s' '{}'\n", output.replace('\'', "'\\''"))).unwrap();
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
    serde_json::from_str(&success(session.run_log(&["--json"]))).unwrap()
}

#[test]
fn cli_appends_one_prompt_anchored_record_per_operation_and_exposes_snapshot_tree() {
    let s = Session::new();
    fs::write(&s.log, "{\"kept\":true}\n").unwrap();

    success(s.run_log(&["op", "add", "--id", "engine", "--label", "Engine"]));
    success(s.run_log(&[
        "op", "place", "--member", "x:p1", "--node", "engine",
    ]));

    let lines: Vec<_> = fs::read_to_string(&s.log).unwrap().lines().map(str::to_owned).collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(serde_json::from_str::<Value>(&lines[0]).unwrap()["kept"], true);
    let add: Value = serde_json::from_str(&lines[1]).unwrap();
    let place: Value = serde_json::from_str(&lines[2]).unwrap();
    assert_eq!(add["v"], 2);
    assert_eq!(add["kind"], "tree");
    assert_eq!(add["op"], "add-node");
    assert_eq!(add["by"], "you");
    assert_eq!(add["at"]["promptId"], "p2");
    assert_eq!(place["op"], "place");
    assert_eq!(place["member"], "x:p1");

    let tree = snapshot(&s);
    assert_eq!(tree["api"], 3);
    assert_eq!(tree["tree"][0]["id"], "engine");
    assert_eq!(tree["tree"][0]["depth"], 1);
    assert!(tree["tree"][0]["color"]["fg"].as_str().is_some());
    assert!(tree["tree"][0]["color"]["bg"].as_str().is_some());
    assert_eq!(tree["exchanges"][0]["nodes"], json!(["engine"]));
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
    assert!(tree["anomalies"].as_array().unwrap().iter().any(|a| {
        a["kind"] == "pinned-member" && a["id"] == "x:p1"
    }));
}

#[test]
fn model_auto_dry_run_writes_nothing_and_real_run_rejects_unknown_targets() {
    let s = Session::new();
    let model = s.model(concat!(
        "[{\"op\":\"add\",\"id\":\"misc\",\"label\":\"Misc\"},",
        "{\"op\":\"place\",\"member\":\"x:p1\",\"node\":\"miscc\"}]"
    ));

    let dry = success(s.run_log(&[
        "auto",
        "--command",
        model.to_str().unwrap(),
        "--dry-run",
    ]));
    assert!(dry.contains("add-node"), "{dry}");
    assert!(!s.log.exists(), "dry-run wrote the log");

    let actual = success(s.run_log(&["auto", "--command", model.to_str().unwrap()]));
    assert!(actual.contains("unknown"), "{actual}");
    let log = fs::read_to_string(&s.log).unwrap();
    let lines: Vec<_> = log.lines().collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let event: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(event["op"], "add-node");
    assert_eq!(event["by"], "model");
    assert_eq!(snapshot(&s)["tree"][0]["id"], "misc");
}

#[test]
fn cycle_and_unknown_node_operations_are_rejected_without_appending() {
    let s = Session::new();
    success(s.run_log(&["op", "add", "--id", "parent", "--label", "Parent"]));
    success(s.run_log(&[
        "op", "add", "--id", "child", "--label", "Child", "--parent", "parent",
    ]));
    let before = fs::read(&s.log).unwrap();

    let cycle = s.run_log(&[
        "op", "move", "--id", "parent", "--parent", "child",
    ]);
    assert!(!cycle.status.success());
    assert!(String::from_utf8_lossy(&cycle.stderr).contains("cycle"));
    let unknown = s.run_log(&[
        "op", "rename", "--id", "chil", "--label", "Renamed",
    ]);
    assert!(!unknown.status.success());
    assert!(String::from_utf8_lossy(&unknown.stderr).contains("child"));
    assert_eq!(fs::read(&s.log).unwrap(), before);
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
    success(s.run_log(&[
        "op", "place", "--member", "follow-up", "--node", "work",
    ]));

    let tree = snapshot(&s);
    assert_eq!(tree["items"][0]["nodes"], json!(["work"]));
    assert_eq!(tree["untagged"]["exchanges"], 2);
    assert_eq!(tree["untagged"]["items"], 0);
}
