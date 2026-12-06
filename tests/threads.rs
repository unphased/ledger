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
    log: PathBuf,
}

impl Session {
    fn new(labels: &[Option<&str>]) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "threads-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("session.jsonl");
        let transcript_text = labels.iter().enumerate().map(|(i, label)| {
            let n = i + 1;
            let trailer = label.map_or(json!({"gist":"Answer"}), |label| json!({"thread":label}));
            let prompt = json!({"type":"user","uuid":format!("p{n}"),"message":{"role":"user","content":"Question"}});
            let reply = json!({"type":"assistant","uuid":format!("a{n}"),"message":{"role":"assistant","content":[{"type":"text","text":format!("Answer\n\n<!-- ledger {trailer} -->")} ]}});
            format!("{prompt}\n{reply}\n")
        }).collect::<String>();
        fs::write(&transcript, transcript_text).unwrap();
        Self {
            log: dir.join("side.jsonl"),
            transcript,
            dir,
        }
    }

    fn run(&self, command: &str, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg(command)
            .arg(&self.transcript)
            .args(args)
            .arg("--log")
            .arg(&self.log)
            .env("HOME", &self.dir)
            .env_remove("LEDGER_DIR")
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .output()
            .unwrap()
    }

    fn relabel(&self, from: &str, to: &str, label: &str, by: &str) -> String {
        success(self.run(
            "threads",
            &[
                "relabel", "--from", from, "--to", to, "--label", label, "--by", by,
            ],
        ))
        .trim()
        .into()
    }

    fn retract(&self, batch: &str) -> Output {
        self.run("threads", &["retract", "--batch", batch])
    }

    fn show(&self) -> Value {
        serde_json::from_str(&success(self.run("show", &["--json"]))).unwrap()
    }

    fn records(&self) -> Vec<Value> {
        fs::read_to_string(&self.log)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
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

#[test]
fn relabel_folds_five_exchanges_and_records_one_batch() {
    let s = Session::new(&[
        Some("Start"),
        Some("A"),
        Some("B"),
        None,
        Some("C"),
        None,
        None,
    ]);
    success(s.run(
        "threads",
        &[
            "relabel", "--from", "2", "--to", "6", "--label", "Grouped", "--note", "Intent",
            "--by", "agent",
        ],
    ));
    assert_eq!(
        s.show()["threads"],
        json!([
            {"label":"Start","exchanges":[1]},
            {"label":"Grouped","exchanges":[2,3,4,5,6]},
            {"label":"C","exchanges":[7]}
        ])
    );
    let records = s.records();
    assert_eq!(records.len(), 5);
    let id = records[0]["batch"]["id"].as_str().unwrap();
    let ts = records[0]["ts"].as_str().unwrap();
    assert!(!id.is_empty() && ts.ends_with('Z'));
    for (i, record) in records.iter().enumerate() {
        let n = i + 2;
        assert_eq!(
            record,
            &json!({
                "v":3,"kind":"amend","by":"agent","at":{"n":n,"k":1,"promptId":format!("p{n}")},
                "thread":"Grouped","batch":{"id":id,"note":"Intent"},"ts":ts,"undo":{"thread":null}
            })
        );
    }
}

#[test]
fn invalid_relabel_never_writes() {
    let s = Session::new(&[Some("A"), Some("B")]);
    for (from, to, label) in [
        ("0", "1", "C"),
        ("1", "3", "C"),
        ("2", "1", "C"),
        ("1", "2", "  "),
    ] {
        let result = s.run(
            "threads",
            &["relabel", "--from", from, "--to", to, "--label", label],
        );
        assert!(!result.status.success());
        assert!(!s.log.exists());
    }
}

#[cfg(unix)]
#[test]
fn batch_write_failure_leaves_log_byte_identical() {
    let s = Session::new(&[Some("A"), Some("B")]);
    let original = br#"{"v":2,"kind":"amend","by":"agent","at":{"n":1,"k":1},"thread":"Legacy"}"#;
    fs::write(&s.log, original).unwrap();
    let oversized = "x".repeat(4096);
    let result = Command::new("/bin/sh")
        .args([
            "-c",
            "trap '' XFSZ && ulimit -f 1 && exec \"$@\"",
            "limited-ledger",
            env!("CARGO_BIN_EXE_agent-ledger"),
            "threads",
        ])
        .arg(&s.transcript)
        .args([
            "relabel", "--from", "1", "--to", "2", "--label", &oversized, "--log",
        ])
        .arg(&s.log)
        .env("HOME", &s.dir)
        .output()
        .unwrap();
    let error = String::from_utf8_lossy(&result.stderr);
    assert!(
        !result.status.success() && error.contains("short append write"),
        "{error}"
    );
    assert_eq!(fs::read(&s.log).unwrap(), original);
    assert!(!fs::read_dir(&s.dir).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".ledger-batch-")
    }));
    s.relabel("1", "2", "Normal", "agent");
    let bytes = fs::read(&s.log).unwrap();
    assert_eq!(&bytes[..original.len()], original);
    assert_eq!(bytes[original.len()], b'\n');
    assert_eq!(s.records().len(), 3);
}

#[test]
fn model_skips_you_pins_from_both_amend_commands() {
    let s = Session::new(&[Some("A"), Some("B"), None, Some("D"), Some("E")]);
    success(s.run(
        "threads",
        &[
            "relabel",
            "--from",
            "1",
            "--to",
            "1",
            "--label",
            "Audited pin",
        ],
    ));
    success(s.run("amend", &["--at", "2", "--thread", "Legacy pin"]));
    success(s.run(
        "amend",
        &["--at", "4", "--thread", "Agent label", "--by", "agent"],
    ));
    let result = s.run(
        "threads",
        &[
            "relabel",
            "--from",
            "1",
            "--to",
            "5",
            "--label",
            "Model label",
            "--by",
            "model",
        ],
    );
    assert!(String::from_utf8_lossy(&result.stderr).contains("#1, #2, #3"));
    success(result);
    assert_eq!(
        s.show()["threads"],
        json!([
            {"label":"Audited pin","exchanges":[1]},
            {"label":"Legacy pin","exchanges":[2,3]},
            {"label":"Model label","exchanges":[4,5]}
        ])
    );
    let records = s.records();
    assert_eq!(records.len(), 5);
    assert_eq!(records[3]["undo"]["thread"], "Agent label");
    let previous = fs::read(&s.log).unwrap();
    let result = s.run(
        "threads",
        &[
            "relabel", "--from", "1", "--to", "3", "--label", "Rejected", "--by", "model",
        ],
    );
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("#1, #2, #3"));
    assert_eq!(fs::read(&s.log).unwrap(), previous);
}

#[test]
fn model_cannot_overwrite_a_user_pin_projected_onto_a_pending_exchange() {
    let s = Session::new(&[Some("Trailer"), None]);
    let transcript = fs::read_to_string(&s.transcript).unwrap();
    fs::write(
        &s.transcript,
        transcript.lines().take(3).collect::<Vec<_>>().join("\n"),
    )
    .unwrap();
    s.relabel("1", "1", "You override", "you");
    assert_eq!(
        s.show()["threads"],
        json!([{"label":"You override","exchanges":[1,2]}])
    );
    let previous = fs::read(&s.log).unwrap();
    let result = s.run(
        "threads",
        &[
            "relabel", "--from", "2", "--to", "2", "--label", "Rejected", "--by", "model",
        ],
    );
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("#2"));
    assert_eq!(fs::read(&s.log).unwrap(), previous);
}

#[test]
fn retract_restores_trailers_and_overrides_and_redo_reinstates_relabel() {
    let s = Session::new(&[Some("A"), Some("B"), None, Some("D")]);
    success(s.run(
        "amend",
        &["--at", "2", "--thread", "Agent override", "--by", "agent"],
    ));
    success(s.run("amend", &["--at", "4", "--thread", "You override"]));
    let original = s.show()["threads"].clone();
    let batch = s.relabel("1", "4", "Grouped", "model");
    let grouped = s.show()["threads"].clone();
    let compensation = success(s.retract(&batch)).trim().to_owned();
    assert_eq!(s.show()["threads"], original);
    let records = s.records();
    for (record, label) in
        records[5..]
            .iter()
            .zip([json!(null), json!("Agent override"), json!(null)])
    {
        assert_eq!(record["batch"]["id"], compensation);
        assert_eq!(record["retracts"], batch);
        assert_eq!(record["thread"], label);
        assert_eq!(record["undo"]["thread"], "Grouped");
    }
    success(s.retract(&compensation));
    assert_eq!(s.show()["threads"], grouped);
    // Redo restores the model's label, not a new user pin. An active prior pin is restored too.
    s.relabel("1", "3", "Followup", "model");
    let replaced_pin = s.relabel("4", "4", "Unpinned", "agent");
    success(s.retract(&replaced_pin));
    let previous = fs::read(&s.log).unwrap();
    assert!(
        !s.run(
            "threads",
            &[
                "relabel", "--from", "4", "--to", "4", "--label", "Rejected", "--by", "model"
            ]
        )
        .status
        .success()
    );
    assert_eq!(fs::read(&s.log).unwrap(), previous);
}

#[test]
fn retract_conflicts_with_later_active_writes_only_and_is_atomic() {
    let s = Session::new(&[Some("A"), Some("B"), Some("C")]);
    let original = s.relabel("1", "2", "Old", "agent");
    let disjoint = s.relabel("3", "3", "Later, disjoint", "agent");
    let overlapping = s.relabel("2", "2", "Later, overlapping", "agent");
    let previous = fs::read(&s.log).unwrap();
    let result = s.retract(&original);
    let error = String::from_utf8_lossy(&result.stderr);
    assert!(
        !result.status.success() && error.contains(&overlapping) && !error.contains(&disjoint),
        "{error}"
    );
    assert_eq!(fs::read(&s.log).unwrap(), previous);
    let compensation = success(s.retract(&overlapping)).trim().to_owned();
    let result = s.retract(&original);
    let error = String::from_utf8_lossy(&result.stderr);
    assert!(
        !result.status.success() && error.contains(&compensation) && !error.contains(&overlapping),
        "{error}"
    );
    success(s.retract(&disjoint));
    assert_eq!(s.show()["exchanges"][2]["thread"], "C");
    assert!(!s.retract(&disjoint).status.success());
}

#[test]
fn legacy_thread_amend_conflicts_but_gist_amend_does_not() {
    let s = Session::new(&[Some("A"), Some("B")]);
    let first = s.relabel("1", "1", "New A", "agent");
    let second = s.relabel("2", "2", "New B", "agent");
    success(s.run("amend", &["--at", "1", "--thread", "Legacy"]));
    success(s.run("amend", &["--at", "2", "--gist", "Not a thread edit"]));
    let previous = fs::read(&s.log).unwrap();
    let result = s.retract(&first);
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("legacy:"));
    assert_eq!(fs::read(&s.log).unwrap(), previous);
    success(s.retract(&second));
    assert_eq!(s.show()["exchanges"][0]["thread"], "Legacy");
    assert_eq!(s.show()["exchanges"][1]["gist"], "Not a thread edit");
}

#[test]
fn log_lists_batches_with_ranges_metadata_and_active_status() {
    let s = Session::new(&[Some("A"), Some("B"), Some("C"), Some("D")]);
    let pinned = s.relabel("2", "2", "Pinned", "you");
    success(s.run(
        "amend",
        &["--at", "3", "--thread", "Legacy", "--by", "agent"],
    ));
    let grouped = success(s.run(
        "threads",
        &[
            "relabel", "--from", "1", "--to", "4", "--label", "Grouped", "--note", "Intent",
            "--by", "model",
        ],
    ))
    .trim()
    .to_owned();
    let compensation = success(s.retract(&grouped)).trim().to_owned();
    let output = success(s.run("threads", &["log", "--json"]));
    let batches: Vec<Value> = serde_json::from_str(&output).unwrap();
    assert_eq!(batches.len(), 4);
    assert_eq!(batches[0]["id"], pinned);
    assert_eq!(batches[0]["retracted"], false);
    assert!(batches[1]["id"].as_str().unwrap().starts_with("legacy:"));
    assert_eq!(batches[1]["label"], "Legacy");
    assert_eq!(
        batches[2],
        json!({
            "id":grouped, "ts":s.records()[2]["ts"], "by":"model", "note":"Intent",
            "from":1, "to":4, "exchanges":[1,3,4], "label":"Grouped", "retracted":true, "retracts":null
        })
    );
    assert_eq!(batches[3]["id"], compensation);
    assert_eq!(batches[3]["retracts"], grouped);
    assert_eq!(batches[3]["retracted"], false);
    assert_eq!(
        batches[3]["labels"],
        json!({"1":null,"3":"Legacy","4":null})
    );
    let human = success(s.run("threads", &["log"]));
    assert!(
        human.contains("#1–4")
            && human.contains("note=\"Intent\"")
            && human.contains("[retracted]")
    );
    assert!(human.contains(&format!("retracts={grouped}")));
}

#[test]
fn delta_acknowledges_each_relabel_batch_once_for_all_authors() {
    let s = Session::new(&[Some("A"), Some("B"), Some("C"), Some("D")]);
    let path = s.dir.join("receipt.json");
    let args = ["--state", path.to_str().unwrap()];
    assert!(success(s.run("delta", &args)).is_empty());
    s.relabel("1", "2", "By you", "you");
    s.relabel("3", "4", "By agent", "agent");
    s.relabel("3", "4", "By model", "model");
    let receipt = success(s.run("delta", &args));
    let relabels: Vec<_> = receipt
        .lines()
        .filter(|line| line.starts_with("≡ threads"))
        .collect();
    assert_eq!(
        relabels,
        [
            "≡ threads #1–2 → \"By you\" (by you)",
            "≡ threads #3–4 → \"By agent\"",
            "≡ threads #3–4 → \"By model\"",
        ]
    );
    assert!(!receipt.contains("✎"), "{receipt}");
    assert!(success(s.run("delta", &args)).is_empty());
}

#[test]
fn v2_only_log_keeps_legacy_thread_carry_and_ignores_null_and_model() {
    let s = Session::new(&[Some("A"), None, Some("B")]);
    fs::write(
        &s.log,
        [
            json!({"v":2,"kind":"amend","by":"you","at":{"n":1,"k":1},"thread":"Legacy"}),
            json!({"v":2,"kind":"amend","by":"agent","at":{"n":1,"k":1},"thread":null}),
            json!({"v":2,"kind":"amend","by":"model","at":{"n":3,"k":1},"thread":"Ignored"}),
        ]
        .map(|v| format!("{v}\n"))
        .concat(),
    )
    .unwrap();
    assert_eq!(
        s.show()["threads"],
        json!([
            {"label":"Legacy","exchanges":[1,2]}, {"label":"B","exchanges":[3]}
        ])
    );
}
