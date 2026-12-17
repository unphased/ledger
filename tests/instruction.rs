use std::process::{Command, Output};

const TOOL: &str = "After a compaction, call the `ledger` tool with action `brief`.";
const CLI: &str =
    "After a compaction, run `agent-ledger brief <transcript>` (a transcript path or session id).";

fn instruction(args: &[&str], access: Option<&str>) -> Output {
    instruction_with_trailer(args, access, None)
}

fn instruction_with_trailer(args: &[&str], access: Option<&str>, trailer: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agent-ledger"));
    command
        .arg("instruction")
        .args(args)
        .env_remove("AGENT_LEDGER_ACCESS")
        .env_remove("AGENT_LEDGER_TRAILER");
    if let Some(trailer) = trailer {
        command.env("AGENT_LEDGER_TRAILER", trailer);
    }
    if let Some(access) = access {
        command.env("AGENT_LEDGER_ACCESS", access);
    }
    command.output().unwrap()
}

#[test]
fn instruction_modes_share_one_source() {
    // v3 inline markers are the default instruction.
    let source = include_str!("../claude/INSTRUCTION-v3.md");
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
fn instruction_trailer_env_defaults_to_v3_and_keeps_v2_on_request() {
    for (trailer, source) in [
        (Some("v3"), include_str!("../claude/INSTRUCTION-v3.md")),
        (Some("v2"), include_str!("../claude/INSTRUCTION.md")),
        (None, include_str!("../claude/INSTRUCTION-v3.md")),
    ] {
        for access in ["tool", "cli"] {
            let out = instruction_with_trailer(&["--access", access], None, trailer);
            assert!(out.status.success());
            let expected = if access == "cli" {
                source.replace(TOOL, CLI)
            } else {
                source.to_owned()
            };
            assert_eq!(String::from_utf8(out.stdout).unwrap(), expected);
        }
    }
    let out = instruction_with_trailer(&[], Some("cli"), Some("v3"));
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        include_str!("../claude/INSTRUCTION-v3.md").replace(TOOL, CLI)
    );
}

#[test]
fn instruction_override_and_invalid_values() {
    let source = include_str!("../claude/INSTRUCTION-v3.md");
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

#[test]
fn both_instructions_explain_receipts_once_so_the_header_stays_short() {
    assert!(include_str!("../claude/INSTRUCTION.md").contains("A ledger receipt on a prompt shows how your trailers were recorded; fix its ! lines in your next trailer."));
    assert!(include_str!("../claude/INSTRUCTION-v3.md").contains("A ledger receipt on a prompt shows how your markers were recorded; fix its ! lines in your next reply."));
}
