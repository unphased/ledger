use agent_ledger::{snapshot, strip_ledger_trailer};
use serde_json::json;

#[test]
fn comments_use_original_offsets_and_skip_failed_matches() {
    // Expected strings from the existing TS stripLedgerTrailer function.
    for (input, expected) in [
        ("a<!-- ledger {} --><!-- ledger {} -->b", "a  b"),
        ("<!-- ledger {} --><!-- ledger {} -->tail", " tail"),
        (
            "x<!-- ledger a\r -->y<!-- ledger {} -->z",
            "x<!-- ledger a\r -->y z",
        ),
        (
            "x<!-- ledger a\u{2028} -->y<!-- ledger {} -->z",
            "x<!-- ledger a\u{2028} -->y z",
        ),
        (
            "x<!-- ledger a\u{2029} -->y<!-- ledger {} -->z",
            "x<!-- ledger a\u{2029} -->y z",
        ),
        ("left \t<!-- ledger {} --> \tright", "left right"),
        ("<!-- ledger {} -->\n", ""),
        ("  <!-- ledger {} --> <!-- ledger {} -->  ", ""),
    ] {
        assert_eq!(strip_ledger_trailer(input), expected, "{input:?}");
        let raw = [
            json!({"type":"user","uuid":"p","message":{"role":"user","content":"Prompt"}}),
            json!({"type":"assistant","uuid":"a","message":{"role":"assistant","content":[{"type":"text","text":input}]}}),
        ].iter().map(ToString::to_string).collect::<Vec<_>>().join("\n");
        let actual = snapshot(&raw, "", "test", "test.jsonl");
        let last = expected.split('\n').map(str::trim).rfind(|s| !s.is_empty());
        assert_eq!(
            actual["exchanges"][0]
                .get("finalLast")
                .and_then(|v| v.as_str()),
            last
        );
    }
}
