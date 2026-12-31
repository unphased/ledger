use agent_ledger::{MarkupKind, ledger_markup, snapshot, strip_ledger_trailer};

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

#[test]
fn markup_ranges_locate_markers_spans_and_trailer_lines_in_raw_text() {
    let text = "Best: ‹free, feels native›«trial d», a «quote» and `«x d»` stay.«=Gist»\n  <!-- ledger {\"gist\":\"g\"} -->";
    let markup = ledger_markup(text);
    assert!(
        markup
            .windows(2)
            .all(|w| w[0].range.start <= w[1].range.start)
    );
    let pick = |kind: fn(&MarkupKind) -> bool| {
        markup
            .iter()
            .filter(|m| kind(&m.kind))
            .map(|m| &text[m.range.clone()])
            .collect::<Vec<_>>()
    };
    assert_eq!(
        pick(|k| matches!(k, MarkupKind::Passage)),
        ["free, feels native"]
    );
    assert_eq!(pick(|k| matches!(k, MarkupKind::Delimiter)), ["‹", "›"]);
    assert_eq!(
        pick(|k| matches!(k, MarkupKind::Marker { .. })),
        ["«trial d»", "«=Gist»"]
    );
    assert_eq!(
        pick(|k| matches!(k, MarkupKind::TrailerLine)),
        ["<!-- ledger {\"gist\":\"g\"} -->"]
    );
    let states = markup
        .iter()
        .filter_map(|m| match &m.kind {
            MarkupKind::Marker { state } => Some(state.as_deref()),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(states, [Some("done"), None]);
}
