use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Output, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

// The session hook gives the same default instruction as `agent-ledger instruction`: v3.
const INSTRUCTION: &str = include_str!("../claude/INSTRUCTION-v3.md");
// The v2 hidden-trailer wording, still served with AGENT_LEDGER_TRAILER=v2.
const V2_INSTRUCTION: &str = include_str!("../claude/INSTRUCTION.md");

#[test]
fn instruction_requires_a_sub_topic_thread() {
    assert!(V2_INSTRUCTION.contains("title ≤6 words: names the whole session; change it only when the session's main purpose changes, never for a side question or a new thread."));
    assert!(V2_INSTRUCTION.contains("thread: the current sub-topic in Title Case words, never a kebab-case id; narrower than the title, reused while it continues"));
}

#[test]
fn instruction_requires_at_on_every_raise() {
    assert!(V2_INSTRUCTION.contains("- Placement: every event that raises an item carries \"at\": the first words of the paragraph or list/table row it belongs to, copied exactly from your reply. Put each item line right after that paragraph or block; a change to an existing item carries \"at\" too when a paragraph discusses it. The final line carries gist and thread (title only when it changes)."));
}
#[test]
fn instruction_keeps_trailers_out_of_prose() {
    assert!(V2_INSTRUCTION.lines().any(|line| line == "- Turns the user didn't start: changes only; a gist there replaces the exchange gist. Omit empty fields. Don't discuss trailers in prose. A ledger receipt on a prompt shows how your trailers were recorded; fix its ! lines in your next trailer. After a compaction, call the `ledger` tool with action `brief`."));
}

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Sandbox {
    root: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/hook-tests");
        fs::create_dir_all(&base).unwrap();
        let root = loop {
            let candidate = base.join(format!(
                "hook-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&candidate) {
                Ok(()) => break candidate,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("create {}: {error}", candidate.display()),
            }
        };
        Self { root }
    }

    fn run(
        &self,
        input: &[u8],
        entrypoint: Option<&str>,
        instruction_mode: Option<&str>,
        debug: bool,
    ) -> Output {
        self.run_access(input, entrypoint, instruction_mode, debug, None)
    }

    fn run_access(
        &self,
        input: &[u8],
        entrypoint: Option<&str>,
        instruction_mode: Option<&str>,
        debug: bool,
        access: Option<&str>,
    ) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_agent-ledger"));
        command
            .args(["hook", "claude-session"])
            .current_dir(&self.root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &self.root)
            .env("TMPDIR", &self.root)
            .env("XDG_CACHE_HOME", self.root.join("cache"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(entrypoint) = entrypoint {
            command.env("CLAUDE_CODE_ENTRYPOINT", entrypoint);
        }
        if let Some(mode) = instruction_mode {
            command.env("LEDGER_INSTRUCTION", mode);
        }
        if let Some(access) = access {
            command.env("AGENT_LEDGER_ACCESS", access);
        }
        if debug {
            command.env("AGENT_LEDGER_DEBUG", "1");
        }
        let mut child = command.spawn().unwrap();
        // Excluded entrypoints exit without reading stdin, so the write may hit a closed pipe.
        if let Err(error) = child.stdin.take().unwrap().write_all(input) {
            assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe, "{error}");
        }
        child.wait_with_output().unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn claude_desktop_receives_instruction_for_each_session_start_source() {
    let sandbox = Sandbox::new();
    for instruction_mode in [None, Some("full")] {
        for source in ["startup", "resume", "clear", "compact"] {
            let input = json!({"source": source, "session_id": "session-1"}).to_string();
            let output = sandbox.run(
                input.as_bytes(),
                Some("claude-desktop"),
                instruction_mode,
                false,
            );
            assert!(
                output.status.success(),
                "source {source}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let actual: Value = serde_json::from_slice(&output.stdout)
                .unwrap_or_else(|error| panic!("source {source}: invalid stdout JSON: {error}"));
            assert_eq!(
                actual,
                json!({
                    "hookSpecificOutput": {
                        "hookEventName": "SessionStart",
                        "additionalContext": INSTRUCTION
                    }
                }),
                "source {source}"
            );
        }
    }
}

#[test]
fn hook_is_excluded_for_other_entrypoints_and_shim_instruction_mode() {
    let sandbox = Sandbox::new();
    let input = br#"{"source":"startup"}"#;
    for entrypoint in [
        None,
        Some("cli"),
        Some("sdk-node"),
        Some("sdk-python"),
        Some("other"),
    ] {
        let output = sandbox.run(input, entrypoint, None, false);
        assert!(output.status.success());
        assert!(
            output.stdout.is_empty(),
            "entrypoint {entrypoint:?} emitted output"
        );
        assert!(
            output.stderr.is_empty(),
            "entrypoint {entrypoint:?} wrote stderr"
        );
    }

    let output = sandbox.run(input, Some("claude-desktop"), Some("shim"), false);
    assert!(output.status.success());
    assert!(output.stdout.is_empty(), "shim mode emitted output");
    assert!(output.stderr.is_empty(), "shim mode wrote stderr");
}

#[test]
fn malformed_stdin_fails_open_and_only_logs_with_debug_enabled() {
    let sandbox = Sandbox::new();
    for debug in [false, true] {
        let output = sandbox.run(
            b"this is not Claude JSON",
            Some("claude-desktop"),
            None,
            debug,
        );
        assert!(
            output.status.success(),
            "malformed stdin changed exit status"
        );
        assert!(output.stdout.is_empty(), "malformed stdin emitted stdout");
        if debug {
            assert!(
                !output.stderr.is_empty(),
                "debug mode did not report the parse failure"
            );
        } else {
            assert!(output.stderr.is_empty(), "non-debug mode wrote stderr");
        }
    }
}

#[test]
fn session_hook_resolves_access_and_ignores_invalid_override() {
    let sandbox = Sandbox::new();
    for access in ["tool", "cli", "invalid"] {
        let output = sandbox.run_access(
            br#"{"source":"startup"}"#,
            Some("claude-desktop"),
            None,
            true,
            Some(access),
        );
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        let actual: Value = serde_json::from_slice(&output.stdout).unwrap();
        let expected = if access == "cli" {
            INSTRUCTION.replace("After a compaction, call the `ledger` tool with action `brief`.", "After a compaction, run `agent-ledger brief <transcript>` (a transcript path or session id).")
        } else {
            INSTRUCTION.to_owned()
        };
        assert_eq!(actual["hookSpecificOutput"]["additionalContext"], expected);
    }
}
