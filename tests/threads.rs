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
