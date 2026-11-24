use std::process::{Command, Output};

const TOOL: &str = "After a compaction, call the `ledger` tool with action `brief`.";
const CLI: &str =
    "After a compaction, run `agent-ledger brief <transcript>` (a transcript path or session id).";

fn instruction(args: &[&str], access: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agent-ledger"));
    command
        .arg("instruction")
        .args(args)
        .env_remove("AGENT_LEDGER_ACCESS");
    if let Some(access) = access {
        command.env("AGENT_LEDGER_ACCESS", access);
    }
    command.output().unwrap()
}

#[test]
fn instruction_modes_share_one_source() {
    let source = include_str!("../claude/INSTRUCTION.md");
    for args in [vec![], vec!["--access", "tool"]] {
        let out = instruction(&args, None);
        assert!(out.status.success());
        assert_eq!(out.stdout, source.as_bytes());
    }
    let out = instruction(&["--access", "cli"], None);
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert_eq!(text, source.replace(TOOL, CLI));
    assert!(!text.contains("ledger tool"));
    assert!(!text.contains("`ledger` tool"));
    assert!(text.contains("agent-ledger brief"));
}

#[test]
fn instruction_override_and_invalid_values() {
    let source = include_str!("../claude/INSTRUCTION.md");
    assert_eq!(
        instruction(&[], Some("cli")).stdout,
        source.replace(TOOL, CLI).as_bytes()
    );
    assert_eq!(
        instruction(&["--access", "tool"], Some("cli")).stdout,
        source.as_bytes()
    );
    assert_eq!(
        instruction(&["--access", "cli"], Some("invalid")).stdout,
        source.replace(TOOL, CLI).as_bytes()
    );
    for (args, env) in [
        (vec!["--access", "invalid"], None),
        (vec!["--access"], None),
        (vec![], Some("invalid")),
    ] {
        assert!(!instruction(&args, env).status.success());
    }
}
