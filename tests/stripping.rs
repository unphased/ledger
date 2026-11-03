use agent_ledger::{snapshot, strip_ledger_trailer};

#[test]
fn strips_only_standalone_trailers_outside_code_fences() {
    let input = concat!(
        "Reply with exactly three lines: `hello`, then `<!-- ledger {\"gist\":\"test\"} -->`, then `bye`.\n",
        "Inline <!-- ledger {\"gist\":\"prose\"} --> in prose stays visible.\n",
        "```md\n",
        "<!-- ledger {\"gist\":\"fenced\"} -->\n",
        "```\n",
        "Before trailer.\n",
        "  <!-- ledger {\"gist\":\"real\"} -->  \n",
        "After trailer.\n",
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
    assert_eq!(strip_ledger_trailer(input), expected);

    let transcript = [
        serde_json::json!({"type":"user","uuid":"p","message":{"role":"user","content":"Question"}}),
        serde_json::json!({"type":"assistant","uuid":"a","message":{"role":"assistant","content":[{"type":"text","text":input}]}}),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    let snapshot = snapshot(&transcript, "", "test", "test.jsonl");
    assert_eq!(snapshot["exchanges"][0]["turns"][0]["gist"], "real");
    assert_eq!(snapshot["exchanges"][0]["finalLast"], "After trailer.");
}
