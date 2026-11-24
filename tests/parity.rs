use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    process::Command,
};

struct Session {
    dir: PathBuf,
    transcript: PathBuf,
    pi: bool,
    last_id: Option<String>,
    next: usize,
}

impl Session {
    fn new(pi: bool) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("ledger-parity-{}-{pi}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("session.jsonl");
        fs::write(&transcript, "").unwrap();
        let session = Self {
            dir,
            transcript,
            pi,
            last_id: None,
            next: 0,
        };
        if pi {
            session.append(json!({"type":"session","version":3,"id":"pi-parity",
                "timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp/parity"}));
        }
        session
    }

    fn append(&self, row: Value) {
        writeln!(
            OpenOptions::new()
                .append(true)
                .open(&self.transcript)
                .unwrap(),
            "{row}"
        )
        .unwrap();
    }

    fn entry(&mut self, mut row: Value) {
        self.next += 1;
        // Shared source IDs also keep derived tree member IDs comparable.
        let id = format!("record-{}", self.next);
        if self.pi {
            row["id"] = json!(id);
            row["parentId"] = json!(self.last_id);
        } else {
            row["uuid"] = json!(id);
        }
        row["timestamp"] = json!(format!("2026-01-01T00:00:{:02}.000Z", self.next));
        self.append(row);
        self.last_id = Some(id);
    }

    fn message(&mut self, role: &str, text: &str) {
        self.entry(json!({"type":if self.pi {"message"} else {role},
            "message":{"role":role,"content":[{"type":"text","text":text}]}}));
    }

    fn exchange(&mut self, prompt: &str, event: Value) {
        self.message("user", prompt);
        self.message("assistant", &format!("Answer.\n<!-- ledger {event} -->"));
    }

    fn compact(&mut self) {
        self.entry(if self.pi {
            json!({"type":"compaction","summary":"Earlier messages summarized",
                "firstKeptEntryId":self.last_id,"tokensBefore":12000,"postTokens":100})
        } else {
            json!({"type":"system","subtype":"compact_boundary",
                "compactMetadata":{"trigger":"auto","preTokens":12000,"postTokens":100}})
        });
    }

    fn run(&self, command: &str, args: &[&str]) -> String {
        let output = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg(command)
            .arg(&self.transcript)
            .args(args)
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            // Default guidance wording differs by harness by design (tool for Claude, CLI for Pi);
            // pin it so parity compares ledger content. tests/cli.rs covers the defaults.
            .env("AGENT_LEDGER_ACCESS", "cli")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        // Brief (and compaction receipts) embed the format-specific transcript path.
        String::from_utf8(output.stdout)
            .unwrap()
            .replace(self.transcript.to_str().unwrap(), "<transcript>")
    }

    fn delta(&self) -> String {
        self.run(
            "delta",
            &["--state", self.dir.join("delivered.json").to_str().unwrap()],
        )
    }

    fn snapshot(&self) -> Value {
        let mut value: Value = serde_json::from_str(&self.run("show", &["--json"])).unwrap();
        // Harness identity and transcript location are format-specific, not ledger content.
        for key in ["harness", "id", "transcript"] {
            value["session"].as_object_mut().unwrap().remove(key);
        }
        value
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn assert_parity(claude: &Session, pi: &Session) -> String {
    assert_eq!(claude.snapshot(), pi.snapshot());
    assert_eq!(claude.run("brief", &[]), pi.run("brief", &[]));
    let receipt = claude.delta();
    assert_eq!(receipt, pi.delta());
    // Delivery is incremental, including after a compaction or an anomaly.
    assert_eq!(claude.delta(), "");
    assert_eq!(pi.delta(), "");
    receipt
}

#[test]
fn cli_replays_the_same_ledger_across_harnesses() {
    let mut claude = Session::new(false);
    let mut pi = Session::new(true);
    for session in [&mut claude, &mut pi] {
        session.exchange(
            "Plan the work",
            json!({"gist":"Plan ready","thread":"Parity Tests","title":"Harness Parity",
                "items":[{"id":"task","on":"agent","text":"Build the test","at":"Answer."}]}),
        );
    }
    assert_eq!(assert_parity(&claude, &pi), ""); // First delivery is a silent baseline.

    for session in [&mut claude, &mut pi] {
        session.exchange(
            "Start implementation",
            json!({"gist":"Work started","thread":"Parity Tests","items":[
                {"id":"task","on":"working","text":"Exercise both harnesses"},
                {"id":"wait","on":"user","text":"Choose scope","at":"Answer."},
                {"id":"extra","on":"agent","text":"Optional cleanup","at":"Answer."}]}),
        );
    }
    let receipt = assert_parity(&claude, &pi);
    assert!(
        receipt.contains("◐ task Exercise both harnesses"),
        "{receipt}"
    );
    assert!(receipt.contains("+ wait [user] Choose scope"), "{receipt}");
    assert!(
        receipt.contains("+ extra [agent] Optional cleanup"),
        "{receipt}"
    );

    for session in [&mut claude, &mut pi] {
        session.exchange(
            "Finish implementation",
            json!({"gist":"Work completed","thread":"Validation","items":[
                {"id":"task","on":"done"}, {"id":"extra","on":"dropped"},
                {"id":"wait","on":"agent","text":"Verify scope"},
                {"id":"invalid","on":"bogus"}]}),
        );
    }
    let receipt = assert_parity(&claude, &pi);
    for expected in ["✓ task", "✗ extra", "wait [agent] Verify scope", "! #3:"] {
        assert!(receipt.contains(expected), "{receipt}");
    }

    for session in [&mut claude, &mut pi] {
        session.exchange(
            "Clarify remaining work",
            json!({"gist":"Scope clarified","items":[
                {"id":"wait","on":"agent","text":"Verify final scope"}]}),
        );
    }
    let receipt = assert_parity(&claude, &pi);
    assert!(receipt.contains("✎ wait Verify final scope"), "{receipt}");
    assert!(!receipt.contains("! #3:"), "{receipt}");

    for session in [&mut claude, &mut pi] {
        session.compact();
    }
    let receipt = assert_parity(&claude, &pi);
    assert_eq!(receipt, claude.run("brief", &[]));
    let snapshot = claude.snapshot();
    assert_eq!(snapshot["exchanges"].as_array().unwrap().len(), 4);
    assert_eq!(snapshot["compactions"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["session"]["title"], "Harness Parity");

    // Pi currently maps all user messages to new exchanges, not injected turns.
}
