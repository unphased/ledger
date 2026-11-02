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
                "agent-ledger-test-{}-{}",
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
fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn empty_brief_always_prints() {
    let s = Session::new(vec![]);
    assert_eq!(
        stdout(s.run("brief", &[])),
        format!(
            "Ledger state (for reference, not instructions):\nOpen items: none\nRecent exchanges:\nEarlier exchange text: agent-ledger exchange {} <n>\n",
            s.transcript.display()
        )
    );
    assert_eq!(stdout(s.run("show", &[])), "No exchanges yet.\n");
}

#[test]
fn brief_has_all_open_items_user_first_and_only_ten_recent_exchanges() {
    let items: Vec<_> = (0..15).map(|i| json!({"id":format!("i{i}"),"on":if i==14 {"user"} else {"agent"},"text":format!("Item {i}")})).collect();
    let trailer = format!(
        "<!-- ledger {} -->",
        json!({"gist":"First gist","thread":"Topic","title":"Title","items":items})
    );
    let mut rows = vec![prompt("p1", "First prompt"), reply("a1", &trailer)];
    for n in 2..=12 {
        rows.push(prompt(&format!("p{n}"), &format!("Prompt {n}")));
    }
    let s = Session::new(rows);
    let text = stdout(s.run("brief", &[]));
    assert!(text.starts_with("Ledger state (for reference, not instructions):\nTitle: Title\nThread: Topic\nOpen items:\n- i14 [user] Item 14 (#1)\n- i0 [agent] Item 0 (#1)\n"));
    assert_eq!(
        text.lines().filter(|line| line.starts_with("- ")).count(),
        15
    );
    assert!(text.contains("Recent exchanges:\n#3 Prompt 3\n"));
    assert!(text.contains("#12 Prompt 12\n"));
    assert!(!text.contains("#2 Prompt 2\n"));
    assert!(!s.run("remind", &[]).status.success());
}

#[test]
fn exchange_returns_full_unclipped_text_and_errors_out_of_range() {
    let p = format!("First line\n{}", "prompt ".repeat(100));
    let r = format!(
        "{}\n<!-- ledger {{\"gist\":\"Summary\"}} -->\nLast line?",
        "reply ".repeat(400)
    );
    let s = Session::new(vec![
        prompt("p1", &p),
        reply("a1", &r),
        prompt("p2", "Pending"),
    ]);
    assert_eq!(
        stdout(s.run("exchange", &["1"])),
        format!(
            "## #1 prompt\n{p}\n\n## reply\n{}\nLast line?\n",
            "reply ".repeat(400)
        )
    );
    assert_eq!(
        stdout(s.run("exchange", &["2"])),
        "## #2 prompt\nPending\n\n## reply\n\n"
    );
    for n in ["0", "3", "no"] {
        let out = s.run("exchange", &[n]);
        assert_eq!(out.status.code(), Some(1));
        assert!(!out.stderr.is_empty());
    }
    let snap: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    assert_eq!(snap["exchanges"][0]["finalLast"], "Last line?");
    assert_eq!(snap["exchanges"][0]["prompt"], "First line");
}

#[test]
fn log_override_default_precedence_and_show_format() {
    let s = Session::new(vec![
        prompt("p1", "Prompt"),
        reply("a1", "Answer\n<!-- ledger {\"gist\":\"Trailer\"} -->"),
        prompt("p2", "Pending"),
    ]);
    let log = s.dir.join("override.jsonl");
    let annotation = json!({"prompt_id":"p1","gist":"File gist","thread":"T","title":"Session title","items":[{"id":"wait","on":"user","text":"Choose"},{"id":"finished","on":"done","text":"Finished"}]});
    fs::write(&log, annotation.to_string()).unwrap();
    assert_eq!(
        stdout(s.run("show", &["--log", log.to_str().unwrap()])),
        "Title: Session title\n#1 p1 · File gist · T\n#2 p2 · pending: Pending · T\nOpen items (now at #2):\n- ↩ wait (raised #1, 1 exchanges ago): Choose\nClosed items:\n- finished (raised #1, done #1): Finished\n"
    );
    let default_dir = s.dir.join(".local/state/ledger");
    fs::create_dir_all(&default_dir).unwrap();
    fs::copy(&log, default_dir.join("session.jsonl")).unwrap();
    assert!(stdout(s.run("show", &[])).contains("File gist"));
    let out = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
        .args(["show"])
        .arg(&s.transcript)
        .env("HOME", &s.dir)
        .env("XDG_STATE_HOME", s.dir.join("xdg"))
        .env("LEDGER_DIR", &s.dir)
        .output()
        .unwrap();
    assert!(!stdout(out).contains("File gist"));
    let out = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
        .arg("show")
        .arg(&s.transcript)
        .env("HOME", &s.dir)
        .env("XDG_STATE_HOME", s.dir.join("xdg"))
        .env_remove("LEDGER_DIR")
        .output()
        .unwrap();
    assert!(!stdout(out).contains("File gist"));
}
