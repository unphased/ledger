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
        self.run_access(command, args, "")
    }
    fn run_access(&self, command: &str, args: &[&str], access: &str) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg(command)
            .arg(&self.transcript)
            .args(args)
            .env_remove("AGENT_LEDGER_ACCESS")
            .envs((!access.is_empty()).then_some(("AGENT_LEDGER_ACCESS", access)))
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
fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn exchange_reply_preserves_inline_and_fenced_ledger_comments() {
    let text = concat!(
        "Reply with exactly three lines: `hello`, then `<!-- ledger {\"gist\":\"test\"} -->`, then `bye`.\n",
        "Inline <!-- ledger {\"gist\":\"prose\"} --> in prose stays visible.\n",
        "```md\n",
        "<!-- ledger {\"gist\":\"fenced\"} -->\n",
        "```\n",
        "Before trailer.\n",
        "<!-- ledger {\"gist\":\"real\"} -->\n",
        "After trailer.",
    );
    let expected = concat!(
        "Reply with exactly three lines: `hello`, then `<!-- ledger {\"gist\":\"test\"} -->`, then `bye`.\n",
        "Inline <!-- ledger {\"gist\":\"prose\"} --> in prose stays visible.\n",
        "```md\n",
        "<!-- ledger {\"gist\":\"fenced\"} -->\n",
        "```\n",
        "Before trailer.\n",
        "After trailer.\n",
    );
    let s = Session::new(vec![prompt("p1", "Question"), reply("a1", text)]);
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "reply"])),
        expected
    );
}

#[test]
fn working_replays_as_open_with_brief_priority_show_prefix_and_transitions() {
    let s = Session::new(vec![]);
    s.event(
        1,
        json!({"items":[
            {"id":"backlog","on":"agent","text":"Later"},
            {"id":"wait","on":"user","text":"Decide"},
            {"id":"active","on":"working","text":"In flight"}
        ]}),
    );
    let brief = stdout(s.run("brief", &[]));
    assert!(brief.contains("Open items:\n- active [working] In flight (#1)\n- wait [user] Decide (#1)\n- backlog [agent] Later (#1)"), "{brief}");
    let show = stdout(s.run("show", &[]));
    assert!(
        show.contains("- ◐ active (raised #1, 0 exchanges ago): In flight"),
        "{show}"
    );
    let snapshot: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    assert_eq!(snapshot["items"][2]["on"], "working");
    assert!(
        snapshot["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
    for (n, on) in [
        (2, "agent"),
        (3, "working"),
        (4, "user"),
        (5, "working"),
        (6, "done"),
        (7, "working"),
        (8, "dropped"),
        (9, "working"),
    ] {
        s.event(n, json!({"items":[{"id":"active","on":on}]}));
    }
    let snapshot: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    assert_eq!(snapshot["items"][2]["on"], "working");
    assert_eq!(snapshot["items"][2]["history"].as_array().unwrap().len(), 9);
    assert!(
        snapshot["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
    assert!(stdout(s.run("brief", &[])).contains("- active [working] In flight (#9)"));
}

#[test]
fn working_receipt_glyph_counts_and_summary_omit_zero_parts() {
    let s = Session::new(vec![]);
    s.event(
        1,
        json!({"items":[{"id":"task","on":"agent","text":"Work"}]}),
    );
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");
    for (n, on, expected) in [
        (2, "working", "Open 1 (◐1)."),
        (3, "user", "Open 1 (↩1)."),
        (4, "agent", "Open 1."),
        (5, "done", "Open 0."),
    ] {
        s.event(n, json!({"items":[{"id":"task","on":on}]}));
        let receipt = stdout(s.run("delta", &args));
        assert!(receipt.contains(expected), "{receipt}");
        if on == "working" {
            assert!(receipt.contains("◐ task\n"), "{receipt}");
        }
    }
    s.event(
        6,
        json!({"items":[
            {"id":"task","on":"working"},
            {"id":"wait","on":"user","text":"Choose"},
            {"id":"backlog","on":"agent","text":"Later"}
        ]}),
    );
    assert!(stdout(s.run("delta", &args)).contains("Open 3 (◐1 ↩1)."));
}

#[test]
fn closed_unknown_id_flows_through_receipts_once() {
    let s = Session::new(vec![]);
    s.event(
        1,
        json!({"items":[{"id":"task-name","on":"working","text":"Work"}]}),
    );
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.event(
        2,
        json!({"items":[{"id":"task-nam","on":"done","text":"Closed work"}]}),
    );
    let receipt = stdout(s.run("delta", &args));
    assert!(
        receipt.contains("! #2: \"task-nam\" was closed but never opened. Did you mean task-name?"),
        "{receipt}"
    );
    assert!(!receipt.contains("has an on state but no text"));
    assert_eq!(stdout(s.run("delta", &args)), "");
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
fn brief_includes_tree_outline_focus_suggestion_and_unplaced_items() {
    let s = Session::new(vec![
        prompt("p1", "Organize this work"),
        reply(
            "a1",
            &format!(
                "<!-- ledger {} -->",
                json!({"items":[
                    {"id":"loose","on":"agent","text":"Unplaced"},
                    {"id":"placed","on":"user","text":"Placed"}
                ]})
            ),
        ),
    ]);
    let log = s.dir.join("tree.log.jsonl");
    let records = [
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":"ledger","label":"Ledger"}),
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":"pane-ux","label":"Pane UX","parent":"ledger"}),
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":"engine","label":"Engine","parent":"ledger"}),
        json!({"v":2,"kind":"tree","op":"place","by":"you","at":{"n":1,"promptId":"p1"},"member":"placed","node":"pane-ux"}),
        json!({"v":2,"kind":"tree","op":"focus","by":"you","at":{"n":1,"promptId":"p1"},"nodes":["pane-ux","engine"]}),
    ];
    fs::write(
        &log,
        records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let brief = stdout(s.run("brief", &["--log", log.to_str().unwrap()]));
    assert!(brief.contains(
        "Topic tree (place items by id):\nledger — Ledger\n  pane-ux — Pane UX\n  engine — Engine\nFocus: Engine, Pane UX\nUnplaced open items: loose\n"
    ), "{brief}");
    assert!(!brief.contains("signals"), "{brief}");

    let suggested = Session::new(vec![prompt("p1", "Suggest a focus")]);
    let suggested_log = suggested.dir.join("tree.log.jsonl");
    fs::write(
        &suggested_log,
        [
            json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":"pane-ux","label":"Pane UX"}),
            json!({"v":2,"kind":"tree","op":"focus","by":"agent","at":{"n":1,"promptId":"p1"},"nodes":["pane-ux"]}),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n"),
    )
    .unwrap();
    let brief = stdout(suggested.run("brief", &["--log", suggested_log.to_str().unwrap()]));
    assert!(brief.contains("Suggested focus: Pane UX\n"), "{brief}");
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
fn exchange_prints_all_turns_or_one_selected_turn() {
    let trigger = format!("<task-notification>{}", "🦀".repeat(350));
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply("a1", "Answer\n<!-- ledger {\"gist\":\"Answer gist\"} -->"),
        prompt("n1", &trigger),
        reply(
            "a2",
            "Job checks out\n<!-- ledger {\"gist\":\"Job gist\"} -->",
        ),
        prompt("i1", "[Request interrupted by user]"),
        prompt("n2", "<task-notification>Two"),
        reply("a3", "Second job"),
    ]);
    let first = "## #1 prompt\nQuestion\n\n## reply\nAnswer";
    let second = format!(
        "## #1·2 notification\n{}\n\n## reply\nJob checks out",
        trigger.chars().take(300).collect::<String>()
    );
    let third = "## #1·3 notification\n<task-notification>Two\n\n## reply\nSecond job";
    assert_eq!(
        stdout(s.run("exchange", &["1"])),
        format!("{first}\n\n{second}\n\n{third}\n")
    );
    for (k, expected) in [("1", first), ("2", second.as_str()), ("3", third)] {
        assert_eq!(
            stdout(s.run("exchange", &["1", "--turn", k])),
            format!("{expected}\n")
        );
    }
    for k in ["0", "4", "no"] {
        let out = s.run("exchange", &["1", "--turn", k]);
        assert_eq!(out.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&out.stderr).contains("turn"));
    }
}

#[test]
fn exchange_part_prints_raw_prompt_or_reply_and_keeps_later_prompts_full() {
    let long_prompt = format!("<task-notification>{}", "later prompt ".repeat(40));
    let reply_text = "Answer\n<!-- ledger {\"gist\":\"Answer gist\"} -->";
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply("a1", reply_text),
        prompt("n1", &long_prompt),
        reply("a2", "Later answer"),
    ]);

    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "prompt"])),
        "Question\n"
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "reply"])),
        "Answer\n"
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "2", "--part", "prompt"])),
        format!("{long_prompt}\n")
    );
}

#[test]
fn exchange_renders_mid_turn_inputs_before_each_reply_and_prompt_part_includes_only_humans() {
    let human = format!("  Follow-up?\n{}", "🦀".repeat(350));
    let notice = "🔔".repeat(350);
    let queued = |id: &str, text: &str, mode: &str| json!({"type":"attachment","uuid":id,"attachment":{"type":"queued_command","prompt":text,"commandMode":mode,"origin":null}});
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply("a0", "Working"),
        queued("q1", &human, "prompt"),
        queued("q2", &notice, "task-notification"),
        queued("q3", "Another question", "prompt"),
        reply("a1", "Answer\n<!-- ledger {} -->"),
        prompt("n1", "<task-notification>Job done"),
        queued("q4", "Turn two question", "prompt"),
        reply("a2", "Later answer"),
    ]);
    let first = format!(
        "## #1 prompt\nQuestion\n\n## #1·1 you (mid-turn)\n{human}\n\n## #1·1 notification (mid-turn)\n{}\n\n## #1·1 you (mid-turn)\nAnother question\n\n## reply\nWorking\nAnswer",
        "🔔".repeat(300)
    );
    let second = "## #1·2 notification\n<task-notification>Job done\n\n## #1·2 you (mid-turn)\nTurn two question\n\n## reply\nLater answer";
    assert_eq!(
        stdout(s.run("exchange", &["1"])),
        format!("{first}\n\n{second}\n")
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "2"])),
        format!("{second}\n")
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "prompt"])),
        format!("Question\n---\n{human}\n---\nAnother question\n")
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "2", "--part", "prompt"])),
        "<task-notification>Job done\n---\nTurn two question\n"
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "reply"])),
        "Working\nAnswer\n"
    );
}

#[test]
fn exchange_folds_only_image_notes_into_the_full_and_prompt_only_views() {
    let image = "[Image: source: /images/23.png]";
    let skill = format!(
        "Base directory for this skill: /skills/example\n{}",
        "🦀".repeat(350)
    );
    let mut p = prompt("p1", "Question");
    p["promptId"] = json!("request-1");
    let s = Session::new(vec![
        p,
        json!({"type":"user","uuid":"c1","isMeta":true,"turnCompanion":true,"promptId":"request-1","message":{"role":"user","content":[{"type":"text","text":image}]}}),
        json!({"type":"user","uuid":"c2","turnCompanion":true,"promptId":"request-1","message":{"role":"user","content":skill}}),
        reply("a1", "Answer\n<!-- ledger {} -->"),
    ]);
    let folded = format!("Question\n{image}");
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "prompt"])),
        format!("{folded}\n")
    );
    assert_eq!(
        stdout(s.run("exchange", &["1"])),
        format!("## #1 prompt\n{folded}\n\n## reply\nAnswer\n")
    );
    assert_eq!(
        stdout(s.run("exchange", &["1", "--turn", "1", "--part", "reply"])),
        "Answer\n"
    );
}

#[test]
fn exchange_part_requires_a_turn_and_a_valid_part() {
    let s = Session::new(vec![prompt("p1", "Question"), reply("a1", "Answer")]);

    assert_eq!(
        s.run("exchange", &["1", "--part", "prompt"]).status.code(),
        Some(1)
    );
    assert_eq!(
        s.run("exchange", &["1", "--turn", "1", "--part"])
            .status
            .code(),
        Some(1)
    );
    assert_eq!(
        s.run("exchange", &["1", "--turn", "1", "--part", "other"])
            .status
            .code(),
        Some(1)
    );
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

impl Session {
    fn fixture() -> Self {
        let s = Self::new(vec![]);
        fs::copy(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("fixtures/replay-basics/transcript.jsonl"),
            &s.transcript,
        )
        .unwrap();
        s
    }
    fn append(&self, rows: Vec<Value>) {
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&self.transcript)
            .unwrap();
        for row in rows {
            writeln!(file, "\n{row}").unwrap();
        }
    }
    fn event(&self, n: usize, annotation: Value) {
        self.append(vec![
            prompt(&format!("new-p{n}"), "Next"),
            reply(
                &format!("new-a{n}"),
                &format!("<!-- ledger {annotation} -->"),
            ),
        ]);
    }
    fn hook(&self, input: &str, debug: bool) -> Output {
        self.hook_access(input, debug, "")
    }
    fn hook_access(&self, input: &str, debug: bool, access: &str) -> Output {
        use std::{io::Write, process::Stdio};
        let mut command = Command::new(env!("CARGO_BIN_EXE_agent-ledger"));
        command
            .args(["hook", "claude-prompt"])
            .env("HOME", &self.dir)
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .env_remove("LEDGER_DIR")
            .env_remove("XDG_STATE_HOME")
            .env_remove("AGENT_LEDGER_DEBUG")
            .env_remove("AGENT_LEDGER_ACCESS")
            .envs((!access.is_empty()).then_some(("AGENT_LEDGER_ACCESS", access)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if debug {
            command.env("AGENT_LEDGER_DEBUG", "1");
        }
        let mut child = command.spawn().unwrap();
        // The binary may exit (e.g. on bad arguments) before reading stdin.
        if let Err(error) = child.stdin.take().unwrap().write_all(input.as_bytes()) {
            assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe, "{error}");
        }
        child.wait_with_output().unwrap()
    }
}

#[test]
fn delta_reports_notification_items_and_completed_answer_anomaly_once() {
    let s = Session::new(vec![prompt("p1", "Question"), reply("a1", "Answer")]);
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.append(vec![
        prompt("n1", "<task-notification>Job complete"),
        reply("a2", "Done\n<!-- ledger {\"items\":[{\"id\":\"job\",\"on\":\"done\",\"text\":\"Finished\"}]} -->"),
    ]);
    let receipt = stdout(s.run("delta", &args));
    assert!(receipt.starts_with("Ledger receipt since #1"), "{receipt}");
    assert!(receipt.contains("+ job [done] Finished\n"), "{receipt}");
    assert!(
        receipt.contains("! #1: Answer in #1·1 has no ledger trailer.\n"),
        "{receipt}"
    );
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.append(vec![
        prompt("n2", "<task-notification>Job still complete"),
        reply(
            "a3",
            "<!-- ledger {\"items\":[{\"id\":\"job\",\"on\":\"done\"}]} -->",
        ),
    ]);
    // A new history event/turn alone is not an item state/text delta.
    assert_eq!(stdout(s.run("delta", &args)), "");
}

#[test]
fn receipts_append_provenance_to_new_and_closing_item_lines() {
    let s = Session::new(vec![
        prompt("p1", "Parent"),
        reply(
            "a1",
            "<!-- ledger {\"items\":[{\"id\":\"root\",\"on\":\"agent\",\"text\":\"Root\"}]} -->",
        ),
    ]);
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");

    s.event(2, json!({"items":[{"id":"child","on":"agent","text":"Follow-up","from":"root","rel":"followup"}]}));
    let created = stdout(s.run("delta", &args));
    assert!(
        created.contains("+ child [agent] Follow-up ← root (followup)"),
        "{created}"
    );

    s.event(
        3,
        json!({"items":[{"id":"child","on":"dropped","into":"root"}]}),
    );
    let closed = stdout(s.run("delta", &args));
    assert!(closed.contains("✗ child → root"), "{closed}");
}

#[test]
fn delta_sequence_baseline_changes_anomalies_and_compaction() {
    let s = Session::fixture();
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");
    let baseline: Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    assert_eq!(baseline["lastN"], 3);
    assert_eq!(baseline["compactions"], 2);
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.event(4, json!({"items":[{"id":"task","on":"agent","text":"Do the work"},{"id":"wait","on":"user","text":"Decide"}]}));
    let out = stdout(s.run("delta", &args));
    assert!(out.starts_with("Ledger receipt since #3 (how your trailers were recorded; fix mismatches in your next trailer):\n"), "{out}");
    assert!(out.contains("+ task [agent] Do the work\n"));
    assert!(out.contains("+ wait [user] Decide\n"));
    assert!(out.contains("Open 2 (↩1). Drill down: ledger show | brief | exchange <n>"));
    s.event(5, json!({"items":[{"id":"task","on":"done"},{"id":"wait","on":"agent","text":"Updated work"},{"id":"oops","on":"bogus"}]}));
    let out = stdout(s.run("delta", &args));
    assert!(
        out.contains("✓ task   → wait [agent] Updated work"),
        "{out}"
    );
    assert!(out.contains("! #5:"), "{out}");
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.event(6, json!({"items":[{"id":"wait","on":"agent","text":"Clarified work"},{"id":"task","on":"dropped"}]}));
    let out = stdout(s.run("delta", &args));
    assert!(out.contains("✎ wait Clarified work"), "{out}");
    assert!(out.contains("✗ task"), "{out}");
    s.append(vec![json!({"type":"system","subtype":"compact_boundary","uuid":"new-c","compactMetadata":{"trigger":"auto","preTokens":1000,"postTokens":100}})]);
    assert_eq!(stdout(s.run("delta", &args)), stdout(s.run("brief", &[])));
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.event(7, json!({"items":[{"id":"no-text","on":"agent"}]}));
    s.append(vec![json!({"type":"system","subtype":"compact_boundary","uuid":"another-c","compactMetadata":{"trigger":"auto","preTokens":1000,"postTokens":100}})]);
    let out = stdout(s.run("delta", &args));
    assert!(out.starts_with(&stdout(s.run("brief", &[]))));
    assert!(out.contains("! #7:"));
    assert!(!out.contains("! #5:"));
}

#[test]
fn delta_dry_run_never_writes_and_corrupt_state_is_a_fresh_baseline() {
    let s = Session::fixture();
    let state = s.dir.join("delivered.json");
    let path = state.to_str().unwrap();
    assert_eq!(stdout(s.run("delta", &["--state", path, "--dry-run"])), "");
    assert!(!state.exists());
    assert!(!s.dir.join("delivered.json.lock").exists());
    assert_eq!(stdout(s.run("delta", &["--state", path])), "");
    let before = fs::read(&state).unwrap();
    s.event(
        4,
        json!({"items":[{"id":"new","on":"agent","text":"Work"}]}),
    );
    let dry = stdout(s.run("delta", &["--state", path, "--dry-run"]));
    assert!(dry.contains("+ new"));
    assert_eq!(fs::read(&state).unwrap(), before);
    assert_eq!(stdout(s.run("delta", &["--state", path])), dry);
    for corrupt in ["garbage", "{}", "{\"lastN\":0}"] {
        fs::write(&state, corrupt).unwrap();
        assert_eq!(stdout(s.run("delta", &["--state", path])), "");
        let baseline: Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
        assert_eq!(baseline["items"]["new"]["text"], "Work");
    }
}

#[test]
fn hook_delivers_valid_json_only_on_change_and_fails_open() {
    let s = Session::fixture();
    let input = json!({"transcript_path":s.transcript,"session_id":"session"}).to_string();
    assert_eq!(stdout(s.hook(&input, false)), "");
    let state = s.dir.join("cache/agent-ledger/session.delivered.json");
    assert!(state.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&state).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    s.event(
        4,
        json!({"items":[{"id":"hooked","on":"agent","text":"Track this"}]}),
    );
    let out: Value = serde_json::from_str(&stdout(s.hook(&input, false))).unwrap();
    assert_eq!(
        out["hookSpecificOutput"]["hookEventName"],
        "UserPromptSubmit"
    );
    assert!(
        out["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap()
            .contains("+ hooked [agent] Track this")
    );
    assert_eq!(stdout(s.hook(&input, false)), "");
    let debug = s.hook("garbage", true);
    assert!(debug.status.success());
    assert!(debug.stdout.is_empty());
    assert_eq!(String::from_utf8(debug.stderr).unwrap().lines().count(), 1);
    for bad in ["garbage", "{}", "{\"transcript_path\":\"/nonexistent\"}"] {
        let out = s.hook(bad, false);
        assert!(out.stderr.is_empty());
        assert_eq!(stdout(out), "");
    }
    let lock = fs::OpenOptions::new()
        .write(true)
        .open(state.with_file_name("session.delivered.json.lock"))
        .unwrap();
    lock.try_lock().unwrap();
    s.event(
        5,
        json!({"items":[{"id":"busy","on":"agent","text":"Wait for lock"}]}),
    );
    let out = s.hook(&input, false);
    assert!(out.stderr.is_empty());
    assert_eq!(stdout(out), "");
    drop(lock);
    assert!(stdout(s.hook(&input, false)).contains("+ busy"));
}

#[test]
fn snapshot_carries_the_engine_api_level_frontends_check() {
    let s = Session::new(vec![prompt("p1", "Question"), reply("a1", "Answer")]);
    let snapshot: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    assert_eq!(snapshot["api"], agent_ledger::API_LEVEL);
    assert!(snapshot["api"].as_u64().unwrap() >= 1);
}

#[test]
fn exchange_json_returns_plain_parts_inputs_and_complete_anchor_blocks() {
    let prompt = |id: &str, text: &str| json!({"type":"user","uuid":id,"message":{"role":"user","content":text}});
    let queued = |id: &str, text: &str, mode: &str, origin: Value| json!({"type":"attachment","uuid":id,"attachment":{"type":"queued_command","prompt":text,"commandMode":mode,"origin":origin}});
    let reply_text = concat!(
        "Intro paragraph.\n\n",
        "| A | B |\n| --- | --- |\n| one | two |\n",
        "<!-- ledger {\"items\":[{\"id\":\"table\",\"on\":\"agent\",\"text\":\"Table\"}]} -->\n\n",
        "```md\nfenced code\n```\n",
        "<!-- ledger {\"items\":[{\"id\":\"fence\",\"on\":\"working\",\"text\":\"Fence\"}]} -->\n",
        "Tail.\n",
        "<!-- ledger {\"items\":[{\"id\":\"paragraph\",\"on\":\"user\",\"text\":\"Paragraph\",\"at\":\"Intro paragraph\"}]} -->"
    );
    let s = Session::new(vec![
        prompt("p1", "Question"),
        queued(
            "q-human",
            "Human followup",
            "steer",
            json!({"kind":"human"}),
        ),
        queued("q-notify", "Notification", "task", json!({"kind":"tool"})),
        reply("a1", reply_text),
    ]);
    let prompt_part = stdout(s.run("exchange", &["1", "--turn", "1", "--part", "prompt"]));
    let reply_part = stdout(s.run("exchange", &["1", "--turn", "1", "--part", "reply"]));
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();

    assert_eq!(output["n"], 1);
    assert_eq!(output["k"], 1);
    assert_eq!(output["prompt"], prompt_part);
    assert_eq!(output["reply"], reply_part);
    assert_eq!(
        output["inputs"],
        json!([
            {"uuid":"q-human","kind":"you","text":"Human followup"},
            {"uuid":"q-notify","kind":"notification","text":"Notification"}
        ])
    );
    assert_eq!(output["anchors"].as_array().unwrap().len(), 10);
    assert_eq!(output["anchors"][4], json!({"line":4,"start":4,"end":4}));
    assert_eq!(output["anchors"][8], json!({"line":8,"start":6,"end":8}));
    assert_eq!(output["anchors"][0], json!({"line":0,"start":0,"end":0}));
}

#[test]
fn exchange_json_timestamps_interleave_inputs_and_blocks_in_single_and_batch_results() {
    let stamped = |mut record: Value, at: &str| {
        record["timestamp"] = json!(at);
        record
    };
    let s = Session::new(vec![
        prompt("p1", "Question"),
        stamped(reply("a1", "Before"), "2025-01-01T12:00:00Z"),
        stamped(
            json!({"type":"attachment","uuid":"q1","attachment":{"type":"queued_command","prompt":"Mid-turn","commandMode":"steer","origin":{"kind":"human"}}}),
            "2025-01-01T12:01:00Z",
        ),
        stamped(reply("a2", "After"), "2025-01-01T12:02:00Z"),
        reply("a3", "No timestamp"),
    ]);
    let single: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    let batch: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1·1", "1·1", "--json"]))).unwrap();
    for output in [&single, &batch[0], &batch[1]] {
        assert_eq!(output["inputs"][0]["at"], "2025-01-01T12:01:00Z");
        assert_eq!(output["replyBlocks"][0]["at"], "2025-01-01T12:00:00Z");
        assert_eq!(output["replyBlocks"][1]["at"], "2025-01-01T12:02:00Z");
        assert!(output["replyBlocks"][2].get("at").is_none());
    }
}

#[test]
fn exchange_json_reply_blocks_preserve_text_record_ids_and_tool_call_gaps() {
    let tool_call = |uuid: &str, tool_id: &str| json!({"type":"assistant","uuid":uuid,"message":{"role":"assistant","content":[{"type":"tool_use","id":tool_id,"name":"Read","input":{}}]}});
    let tool_result = |uuid: &str, tool_id: &str| json!({"type":"user","uuid":uuid,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":tool_id,"content":"result"}]}});
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "text-1",
            "First response.\n<!-- ledger {\"gist\":\"progress\"} -->",
        ),
        tool_call("call-1", "tool-1"),
        tool_result("result-1", "tool-1"),
        tool_call("call-2", "tool-2"),
        tool_result("result-2", "tool-2"),
        reply("text-2", "Second response."),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    assert_eq!(
        output["replyBlocks"],
        json!([
            {"id":"text-1","text":"First response.","toolsBefore":0},
            {"id":"text-2","text":"Second response.","toolsBefore":2}
        ])
    );
    let reconstructed = output["replyBlocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| block["text"].as_str().unwrap())
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(format!("{reconstructed}\n"), output["reply"]);
    let snapshot: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    assert!(
        snapshot["exchanges"][0]["turns"][0]
            .get("replyBlocks")
            .is_none()
    );
}

#[test]
fn exchange_json_guesses_prefer_an_id_mention_over_weaker_word_overlap() {
    let mut id_block = vec!["needle mention".to_owned()];
    id_block.extend((0..34).map(|_| "background".to_owned()));
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            &format!(
                "{}\n\nAmber quasar orchid fluvial {}.\n<!-- ledger {{\"items\":[{{\"id\":\"needle-mention\",\"on\":\"agent\",\"text\":\"Amber quasar orchid fluvial\"}}]}} -->",
                id_block.join(" "),
                (0..20).map(|_| "background").collect::<Vec<_>>().join(" ")
            ),
        ),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    assert_eq!(output["guesses"].as_array().unwrap().len(), 1);
    assert_eq!(output["guesses"][0]["id"], "needle-mention");
    assert_eq!(output["guesses"][0]["start"], 0);
    let snapshot: Value = serde_json::from_str(&stdout(s.run("show", &["--json"]))).unwrap();
    assert!(snapshot.get("guesses").is_none());
}

#[test]
fn exchange_json_guesses_from_distinctive_item_text_words() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            "Violet geode marigold tapestry.\n\nUnrelated response.\n<!-- ledger {\"items\":[{\"id\":\"no-id-match\",\"on\":\"agent\",\"text\":\"Violet geode marigold tapestry\"}]} -->",
        ),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    assert_eq!(output["guesses"].as_array().unwrap().len(), 1);
    assert_eq!(
        output["guesses"][0],
        json!({"id":"no-id-match","line":0,"start":0,"end":0,"score":2.0})
    );
}

#[test]
fn exchange_json_omits_guesses_below_the_score_threshold() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            "Quartz sits near several words in this paragraph.\n<!-- ledger {\"items\":[{\"id\":\"quiet-item\",\"on\":\"agent\",\"text\":\"Quartz\"}]} -->",
        ),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    assert_eq!(output["guesses"], json!([]));
}

#[test]
fn exchange_json_never_guesses_an_id_with_a_real_anchor_in_the_turn() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            concat!(
                "Semantic incremental merge provides precise parsing and stable output.\n",
                "<!-- ledger {\"items\":[{\"id\":\"semantic-incremental-merge\",\"on\":\"agent\",\"text\":\"Semantic incremental merge\"}]} -->\n",
                "The response continues here.\n",
                "<!-- ledger {\"items\":[{\"id\":\"semantic-incremental-merge\",\"on\":\"working\",\"text\":\"Semantic incremental merge\"}]} -->"
            ),
        ),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    assert_eq!(output["guesses"], json!([]));
}

#[test]
fn exchange_json_guesses_keep_whole_fences_and_single_table_rows() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            concat!(
                "Opening.\n\n",
                "| Item | Details |\n| --- | --- |\n| semantic-incremental-merge | Triage row |\n\n",
                "```text\nsemantic-watch-wip\nMore fence text\n```\n\n",
                "<!-- ledger {\"items\":[",
                "{\"id\":\"semantic-incremental-merge\",\"on\":\"agent\",\"text\":\"Triage semantic incremental merge\"},",
                "{\"id\":\"semantic-watch-wip\",\"on\":\"agent\",\"text\":\"Semantic watch wip fence text\"}",
                "]} -->"
            ),
        ),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    let guesses = output["guesses"].as_array().unwrap();
    assert_eq!(guesses.len(), 2);
    let table = guesses
        .iter()
        .find(|guess| guess["id"] == "semantic-incremental-merge")
        .unwrap();
    assert_eq!(table["line"], 4);
    assert_eq!(
        (table["start"].as_u64(), table["end"].as_u64()),
        (Some(4), Some(4))
    );
    let fence = guesses
        .iter()
        .find(|guess| guess["id"] == "semantic-watch-wip")
        .unwrap();
    assert_eq!(fence["line"], 9);
    assert_eq!(
        (fence["start"].as_u64(), fence["end"].as_u64()),
        (Some(6), Some(9))
    );
}

#[test]
fn exchange_json_guesses_each_unanchored_item_in_the_turn() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            concat!(
                "Violet geode marigold tapestry.\n\n",
                "Copper lantern meadow.\n",
                "<!-- ledger {\"items\":[",
                "{\"id\":\"violet-task\",\"on\":\"agent\",\"text\":\"Violet geode marigold tapestry\"},",
                "{\"id\":\"copper-task\",\"on\":\"agent\",\"text\":\"Copper lantern meadow\"}",
                "]} -->"
            ),
        ),
    ]);
    let output: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    let ids: Vec<_> = output["guesses"]
        .as_array()
        .unwrap()
        .iter()
        .map(|guess| guess["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["violet-task", "copper-task"]);
}

#[test]
fn receipts_list_working_items_whenever_they_are_emitted() {
    let s = Session::new(vec![]);
    s.event(
        1,
        json!({"items":[{"id":"task","on":"agent","text":"Work"}]}),
    );
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.event(2, json!({"items":[{"id":"task","on":"working"}]}));
    assert!(stdout(s.run("delta", &args)).contains("Working: task (#2)"));
    s.event(
        3,
        json!({"items":[{"id":"other","on":"agent","text":"Other"}]}),
    );
    // Still listed on a later receipt that is about something else.
    assert!(stdout(s.run("delta", &args)).contains("Working: task (#2)"));
}

#[test]
fn receipts_report_tree_changes_once_and_only_new_or_reopened_unplaced_items() {
    let s = Session::new(vec![
        prompt("p1", "Baseline"),
        reply("a1", "Baseline answer"),
    ]);
    let log = s.dir.join("tree.log.jsonl");
    let state = s.dir.join("delivered.json");
    let args = [
        "--log",
        log.to_str().unwrap(),
        "--state",
        state.to_str().unwrap(),
    ];
    let baseline = ["alpha", "beta", "mover", "merged", "gone"]
        .iter()
        .map(|id| json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":id,"label":id.to_uppercase()}))
        .collect::<Vec<_>>();
    fs::write(
        &log,
        baseline
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n",
    )
    .unwrap();
    assert_eq!(stdout(s.run("delta", &args)), "");
    let snapshot: Value = serde_json::from_str(&stdout(
        s.run("show", &["--json", "--log", log.to_str().unwrap()]),
    ))
    .unwrap();
    assert!(
        snapshot["tree"]
            .as_array()
            .unwrap()
            .iter()
            .any(|node| node["id"] == "gone"),
        "{snapshot}"
    );

    s.event(2, json!({}));
    let changes = [
        json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":2,"promptId":"new-p2"},"id":"child","label":"Child","parent":"alpha"}),
        json!({"v":2,"kind":"tree","op":"rename","by":"you","at":{"n":2,"promptId":"new-p2"},"id":"beta","label":"Renamed"}),
        json!({"v":2,"kind":"tree","op":"move-node","by":"you","at":{"n":2,"promptId":"new-p2"},"id":"mover","parent":"alpha"}),
        json!({"v":2,"kind":"tree","op":"merge","by":"you","at":{"n":2,"promptId":"new-p2"},"from":"merged","into":"beta"}),
        json!({"v":2,"kind":"tree","op":"remove-node","by":"you","at":{"n":2,"promptId":"new-p2"},"id":"gone"}),
        json!({"v":2,"kind":"tree","op":"focus","by":"you","at":{"n":2,"promptId":"new-p2"},"nodes":["alpha"]}),
    ];
    use std::io::Write;
    let mut file = fs::OpenOptions::new().append(true).open(&log).unwrap();
    for record in &changes {
        writeln!(file, "{record}").unwrap();
    }
    let after: Value = serde_json::from_str(&stdout(
        s.run("show", &["--json", "--log", log.to_str().unwrap()]),
    ))
    .unwrap();
    assert!(
        after["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] != "unknown-tree-id"),
        "{after}"
    );
    let receipt = stdout(s.run("delta", &args));
    for expected in [
        "+ node child — Child (under alpha)",
        "✎ node beta → Renamed",
        "→ node mover under alpha",
        "⇢ node merged merged into beta",
        "✗ node gone removed",
        "Focus: ALPHA",
    ] {
        assert_eq!(
            receipt.matches(expected).count(),
            1,
            "{expected}: {receipt}"
        );
    }
    assert_eq!(stdout(s.run("delta", &args)), "");
    s.event(3, json!({}));
    let mut file = fs::OpenOptions::new().append(true).open(&log).unwrap();
    writeln!(file, "{}", json!({"v":2,"kind":"tree","op":"focus","by":"you","at":{"n":3,"promptId":"new-p3"},"nodes":[]})).unwrap();
    let cleared = stdout(s.run("delta", &args));
    assert_eq!(cleared.matches("Focus cleared").count(), 1, "{cleared}");
    assert_eq!(stdout(s.run("delta", &args)), "");

    let unplaced = Session::new(vec![
        prompt("p1", "Baseline"),
        reply(
            "a1",
            "<!-- ledger {\"items\":[{\"id\":\"old\",\"on\":\"done\",\"text\":\"Old\"}]} -->",
        ),
    ]);
    let unplaced_log = unplaced.dir.join("tree.log.jsonl");
    let unplaced_state = unplaced.dir.join("delivered.json");
    let unplaced_args = [
        "--log",
        unplaced_log.to_str().unwrap(),
        "--state",
        unplaced_state.to_str().unwrap(),
    ];
    fs::write(
        &unplaced_log,
        format!("{}\n", json!({"v":2,"kind":"tree","op":"add-node","by":"you","at":{"n":1,"promptId":"p1"},"id":"topic","label":"Topic"})), 
    )
    .unwrap();
    assert_eq!(stdout(unplaced.run("delta", &unplaced_args)), "");
    unplaced.event(
        2,
        json!({"items":[
            {"id":"old","on":"agent"},
            {"id":"fresh","on":"agent","text":"Fresh"}
        ]}),
    );
    let raised = stdout(unplaced.run("delta", &unplaced_args));
    assert!(raised.contains("Unplaced: old, fresh"), "{raised}");
    unplaced.event(
        3,
        json!({"items":[{"id":"old","on":"done"},{"id":"other","on":"agent","text":"Other"}]}),
    );
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(&unplaced_log)
        .unwrap();
    writeln!(file, "{}", json!({"v":2,"kind":"tree","op":"place","by":"you","at":{"n":3,"promptId":"new-p3"},"member":"other","node":"topic"})).unwrap();
    let later = stdout(unplaced.run("delta", &unplaced_args));
    assert!(!later.contains("Unplaced:"), "{later}");
}

#[test]
fn every_25_exchanges_a_receipt_lists_open_items_untouched_that_long() {
    let s = Session::new(vec![]);
    s.event(1, json!({"items":[{"id":"old","on":"agent","text":"Forgotten"},{"id":"fresh","on":"agent","text":"Active"}]}));
    let state = s.dir.join("delivered.json");
    let args = ["--state", state.to_str().unwrap()];
    assert_eq!(stdout(s.run("delta", &args)), "");
    for n in 2..=25 {
        s.event(
            n,
            json!({"items":[{"id":"fresh","on":"agent","text":format!("Active {n}")}]}),
        );
        let receipt = stdout(s.run("delta", &args));
        assert!(
            !receipt.contains("Still open"),
            "too early at #{n}: {receipt}"
        );
    }
    s.event(
        26,
        json!({"items":[{"id":"fresh","on":"agent","text":"Active 26"}]}),
    );
    let digest = stdout(s.run("delta", &args));
    assert!(
        digest.contains("Still open, untouched 25+ exchanges"),
        "{digest}"
    );
    assert!(digest.contains("old [agent] Forgotten (#1)"), "{digest}");
    assert!(!digest.contains("fresh [agent]"), "{digest}");
    assert!(digest.contains("Unplaced: old, fresh"), "{digest}");
    s.event(
        27,
        json!({"items":[{"id":"fresh","on":"agent","text":"Active 27"}]}),
    );
    assert!(
        !stdout(s.run("delta", &args)).contains("Still open"),
        "digest repeats only every 25"
    );
}

#[test]
fn thread_nudge_uses_the_stale_digest_clock_and_latest_consecutive_run() {
    for (title, thread, start, expected) in [
        (
            "Ledger as a task engine",
            "LEDGER as the task engine!",
            24,
            Some((24, true)),
        ),
        (
            "An engine: the ledger",
            "Engine ledger",
            24,
            Some((24, true)),
        ),
        ("Session", "Sub-topic", 2, Some((2, false))),
        ("Session", "Sub-topic", 3, None),
        ("Session", "Different topic", 24, None),
        ("The", "", 24, None),
    ] {
        let s = Session::new(vec![]);
        s.event(1, json!({"title":title,"thread":"Other"}));
        let state = s.dir.join("delivered.json");
        let args = ["--state", state.to_str().unwrap()];
        assert_eq!(stdout(s.run("delta", &args)), "");
        for n in 2..=26 {
            s.event(
                n,
                json!({"thread":if n < start { "Other" } else { thread }}),
            );
            let receipt = stdout(s.run("delta", &args));
            if n < 26 {
                assert!(
                    !receipt.contains("set a sub-topic thread"),
                    "#{n}: {receipt}"
                );
            } else if let Some((a, matches)) = expected {
                let line = format!(
                    "Thread \"{thread}\" has run #{a}–#26{}; if the work narrowed, set a sub-topic thread; retitle only if the whole session's purpose moved. Regroup earlier exchanges with the ledger tool action \"amend\" (at, thread).",
                    if matches {
                        " and matches the title"
                    } else {
                        ""
                    }
                );
                assert_eq!(
                    receipt
                        .lines()
                        .filter(|line| line.contains("set a sub-topic thread"))
                        .collect::<Vec<_>>(),
                    vec![line.as_str()],
                    "{receipt}"
                );
            } else {
                assert!(!receipt.contains("set a sub-topic thread"), "{receipt}");
            }
        }
        assert_eq!(
            stdout(s.run("delta", &args)),
            "",
            "no repeat without an exchange"
        );
        for n in 27..=51 {
            s.event(n, json!({"thread":thread}));
            let receipt = stdout(s.run("delta", &args));
            assert_eq!(
                receipt.contains("set a sub-topic thread"),
                n == 51 && !thread.is_empty(),
                "#{n}: {receipt}"
            );
        }
    }
}

#[test]
fn exchange_json_takes_several_n_k_refs_in_one_replay() {
    let s = Session::new(vec![
        prompt("p1", "Question"),
        reply("a1", "Answer\n<!-- ledger {\"gist\":\"One\"} -->"),
        prompt("p2", "Second"),
        reply("a2", "Again\n<!-- ledger {\"gist\":\"Two\"} -->"),
    ]);
    let one: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["1", "--turn", "1", "--json"]))).unwrap();
    let two: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["2", "--turn", "1", "--json"]))).unwrap();
    // Several refs answer one array, in the order asked, each exactly what a single call returns.
    let many: Value =
        serde_json::from_str(&stdout(s.run("exchange", &["2·1", "1·1", "--json"]))).unwrap();
    assert_eq!(many, json!([two, one]));
    // A ref that misses fails the whole call, and refs need --json.
    assert_eq!(
        s.run("exchange", &["1·1", "9·1", "--json"]).status.code(),
        Some(1)
    );
    assert_eq!(s.run("exchange", &["1·1", "2·1"]).status.code(), Some(1));
}

#[test]
fn access_mode_controls_anomalies_receipts_and_thread_nudges() {
    for access in ["", "tool", "cli", "invalid"] {
        let s = Session::new(vec![]);
        stdout(s.run_access("delta", &[], access));
        for n in 1..=26 {
            s.event(n, json!({"title":"Title", "thread":"Topic", "items":[{"id":format!("item-{n}"),"on":"agent","text":"Do work"}]}));
            let receipt = stdout(s.run_access("delta", &[], access));
            let cli = access == "cli";
            assert_eq!(
                receipt
                    .contains("Drill down: agent-ledger show | brief | exchange <transcript> <n>"),
                cli,
                "{receipt}"
            );
            assert_eq!(
                receipt.contains("Drill down: ledger show | brief | exchange <n>"),
                !cli,
                "{receipt}"
            );
            if n == 25 {
                assert!(receipt.contains(if cli { "Regroup earlier exchanges with `agent-ledger amend <transcript> --at N --thread TEXT`." } else { "Regroup earlier exchanges with the ledger tool action \"amend\" (at, thread)." }), "{receipt}");
            }
        }
        {
            let output = stdout(s.run_access("show", &["--json"], access));
            let snapshot: Value = serde_json::from_str(&output).unwrap();
            let output = snapshot["anomalies"][0]["detail"].as_str().unwrap();
            assert!(output.contains(if access == "cli" { "anchor it with `agent-ledger anchor <transcript> --item ID --event N·K --at TEXT`." } else { "anchor it with the ledger tool action \"anchor\" (id, n, k, at)." }), "{output}");
        }
    }
}

#[test]
fn pi_defaults_to_cli_access_but_can_use_tool() {
    let s = Session::new(vec![]);
    fs::copy(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/pi-session/transcript.jsonl"),
        &s.transcript,
    )
    .unwrap();
    stdout(s.run("delta", &[]));
    s.append(vec![
        json!({"type":"message","id":"access-p","parentId":"a000000a","message":{"role":"user","content":"Next"}}),
        json!({"type":"message","id":"access-a","parentId":"access-p","message":{"role":"assistant","content":[{"type":"text","text":"<!-- ledger {\"items\":[{\"id\":\"new-item\",\"on\":\"agent\",\"text\":\"Do work\"}]} -->"}]}}),
    ]);
    let receipt = stdout(s.run("delta", &[]));
    assert!(
        receipt.contains("Drill down: agent-ledger show | brief | exchange <transcript> <n>"),
        "{receipt}"
    );
    for access in ["", "cli", "tool", "invalid"] {
        let output = stdout(s.run_access("show", &["--json"], access));
        let snapshot: Value = serde_json::from_str(&output).unwrap();
        let output = snapshot["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["kind"] == "unanchored-raise")
            .unwrap()["detail"]
            .as_str()
            .unwrap();
        assert_eq!(
            output.contains("agent-ledger anchor <transcript>"),
            access != "tool",
            "{output}"
        );
    }
}

#[test]
fn prompt_hook_uses_access_override_and_fails_open_on_invalid_mode() {
    for access in ["cli", "invalid"] {
        let s = Session::new(vec![]);
        let input = json!({"transcript_path":s.transcript}).to_string();
        stdout(s.hook_access(&input, true, access));
        s.event(
            1,
            json!({"items":[{"id":"new-item","on":"agent","text":"Do work"}]}),
        );
        let output = s.hook_access(&input, true, access);
        assert!(output.stderr.is_empty());
        let output = stdout(output);
        let output: Value = serde_json::from_str(&output).unwrap();
        let text = output["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap();
        assert!(
            text.contains(if access == "cli" {
                "anchor it with `agent-ledger anchor"
            } else {
                "anchor it with the ledger tool"
            }),
            "{text}"
        );
        assert!(
            text.contains(if access == "cli" {
                "Drill down: agent-ledger"
            } else {
                "Drill down: ledger"
            }),
            "{text}"
        );
    }
}
