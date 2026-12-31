use serde_json::{Value, json};
use std::{
    fs,
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
};
static NEXT: AtomicUsize = AtomicUsize::new(0);
fn run(replies: &[&str], command: &str, args: &[&str]) -> Value {
    run_turns(
        &replies.iter().map(|r| vec![*r]).collect::<Vec<_>>(),
        command,
        args,
    )
}
fn run_turns(replies: &[Vec<&str>], command: &str, args: &[&str]) -> Value {
    let dir = std::env::temp_dir().join(format!(
        "ledger-v3-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("session.jsonl");
    let mut rows = vec![];
    for (i, text) in replies.iter().enumerate() {
        rows.push(json!({"type":"user","uuid":format!("p{i}"),"message":{"role":"user","content":"Work"}}));
        for (j, text) in text.iter().enumerate() {
            rows.push(json!({"type":"assistant","uuid":format!("a{i}-{j}"),"message":{"role":"assistant","content":[{"type":"text","text":text}]}}));
        }
    }
    fs::write(
        &path,
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
        .arg(command)
        .arg(&path)
        .args(args)
        .env("HOME", &dir)
        .env_remove("LEDGER_DIR")
        .env("XDG_CACHE_HOME", dir.join("cache"))
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let value = serde_json::from_slice(&out.stdout).unwrap();
    fs::remove_dir_all(dir).unwrap();
    value
}
fn show(replies: &[&str]) -> Value {
    run(replies, "show", &["--json"])
}
fn assert_receipted_once(text: &str, hint: &str) {
    let dir = std::env::temp_dir().join(format!(
        "ledger-v3-receipt-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).unwrap();
    let transcript = dir.join("session.jsonl");
    let delta = || {
        let out = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg("delta")
            .arg(&transcript)
            .arg("--state")
            .arg(dir.join("receipt.json"))
            .arg("--log")
            .arg(dir.join("log.jsonl"))
            .env("HOME", &dir)
            .env_remove("LEDGER_DIR")
            .env_remove("XDG_STATE_HOME")
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap()
    };
    fs::write(&transcript, "").unwrap();
    delta();
    let rows = [
        json!({"type":"user","uuid":"p1","message":{"role":"user","content":"Work"}}),
        json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":text}]}}),
    ];
    fs::write(
        &transcript,
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let receipt = delta();
    assert_eq!(
        receipt
            .lines()
            .filter(|line| line.starts_with("! #1:") && line.contains(hint))
            .count(),
        1,
        "{receipt}"
    );
    assert!(!delta().contains(hint));
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn events_and_turn_fields_match_v2() {
    let v2 = show(&[
        "Passage\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Build parser\"}],\"gist\":\"Started\",\"thread\":\"Parser Work\",\"title\":\"Ledger Parser\"} -->",
        "Done\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"done\"}],\"gist\":\"Finished\"} -->",
    ]);
    let v3 = show(&[
        "Passage«+task a Build parser»«=Started»«~Parser Work»«#Ledger Parser»",
        "Done«task d»«=Finished»",
    ]);
    for key in ["items"] {
        // Anchor metadata intentionally differs between formats.
        let strip = |v: &Value| {
            v[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| json!({"id":i["id"],"on":i["on"],"text":i["text"]}))
                .collect::<Vec<_>>()
        };
        assert_eq!(strip(&v2), strip(&v3), "{key}");
    }
    assert_eq!(v2["session"]["title"], v3["session"]["title"]);
    assert_eq!(v2["titles"], v3["titles"]);
    assert_eq!(v2["threads"], v3["threads"]);
    let history = |v: &Value| {
        v["items"].as_array().unwrap().iter().map(|item| {
        item["history"].as_array().unwrap().iter().map(|h| json!({"n":h["n"],"k":h["k"],"on":h["on"],"text":h["text"],"from":h["from"],"rel":h["rel"],"into":h["into"]})).collect::<Vec<_>>()
    }).collect::<Vec<_>>()
    };
    assert_eq!(history(&v2), history(&v3));
    for (a, b) in v2["exchanges"]
        .as_array()
        .unwrap()
        .iter()
        .zip(v3["exchanges"].as_array().unwrap())
    {
        assert_eq!(a["gist"], b["gist"]);
        assert_eq!(a["thread"], b["thread"]);
    }
}
#[test]
fn spans_strip_and_anchor_exactly() {
    let text = "Before ‹precise›«+task a Build parser»«task w» after\n\n- bullet«+other u Wait now»\n\n| A | B |«+table a Check row»\n«=Started»";
    let v = run(&[text], "exchange", &["1", "--json"]);
    assert_eq!(
        v["reply"],
        "Before precise after\n\n- bullet\n\n| A | B |\n\n"
    );
    assert!(
        v["anchors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["line"] == 0
                && a["start"] == 0
                && a["end"] == 0
                && a["col"] == 7
                && a["colEnd"] == 14),
        "{v}"
    );
}
#[test]
fn code_and_quotes_are_not_events() {
    let v = show(&[
        "`«+bad a Wrong»`\n```\n«+wrong a Wrong»\n```\n«ordinary quote»\nText«+ok a Real task»«=Started»",
    ]);
    assert_eq!(v["items"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["items"][0]["id"], "ok");
}
#[test]
fn escape_aliases_relations_and_mixed_order() {
    let v = show(&[
        "Start«+parent a Parent task»\n<!-- ledger {\"items\":[{\"id\":\"parent\",\"on\":\"working\"}]} -->\nSplit«+child u <parent Child task»«parent d»«+follow w <<parent Follow task»«child x >follow»«{\"i\":[{\"id\":\"follow\",\"on\":\"done\",\"t\":\"Completed followup\"}],\"g\":\"Finished\",\"th\":\"Parser Work\",\"ti\":\"Parser\"}»",
    ]);
    assert_eq!(v["items"].as_array().unwrap().len(), 3, "{v}");
    let items = v["items"].as_array().unwrap();
    let parent = items.iter().find(|i| i["id"] == "parent").unwrap();
    assert_eq!(parent["on"], "done");
    assert_eq!(parent["history"][1]["on"], "working");
    let follow = items.iter().find(|i| i["id"] == "follow").unwrap();
    assert_eq!(follow["on"], "done");
    assert_eq!(follow["text"], "Completed followup");
    assert_eq!(follow["history"][0]["from"], "parent");
    assert_eq!(follow["history"][0]["rel"], "followup");
    let child = items.iter().find(|i| i["id"] == "child").unwrap();
    assert_eq!(child["on"], "dropped");
    assert_eq!(child["history"][0]["from"], "parent");
    assert_eq!(child["history"][1]["into"], "follow");
    assert_eq!(v["session"]["title"], "Parser");
    assert!(v.get("anomalies").is_none(), "{v}");
}
#[test]
fn malformed_markers_have_fix_hints_once() {
    for (text, hint) in [
        ("«+task z Task»", "Use `a`, `w`, `u`, `d`, or `x`"),
        ("«+task a Task»«+task w Task»", "Remove `+` to change it"),
        ("«task w»", "Raise it with `+` and text first"),
        ("«+task a»", "Supply at most 10 words"),
        ("«+bad»", "Correct the marker grammar"),
        ("«{bad}»", "Supply a valid v2 JSON object"),
        (
            "‹unclosed\n\nEnd",
            "End the span with a marker in that block",
        ),
        (
            "‹text› gap«+task a Task»",
            "Put the marker immediately after `›`",
        ),
        ("text›«+task a Task»", "Add `‹` or remove `›`"),
        ("«+task a >other Task»", "Use `d`/`x` or remove `>`"),
        (
            "Best outcome: free, feels native, and no surgery. ‹free, feels native›«+task d Trial»",
            "Wrap the words where they stand; don't retype them",
        ),
    ] {
        let v = show(&[text]);
        let output = v.to_string();
        assert_eq!(output.matches(hint).count(), 1, "{hint}: {output}");
        assert_receipted_once(text, hint);
    }
}
#[test]
fn spans_in_place_or_of_short_words_are_not_repeats() {
    for text in [
        "Best outcome: ‹free, feels native›«+task d Trial», and no surgery.",
        "‹The whole sentence is the anchor.›«+task a Task» Then more.",
        "Fix it now, then ‹fix it›«+task a Task» later.",
    ] {
        let output = show(&[text]).to_string();
        assert!(!output.contains("don't retype them"), "{text}: {output}");
    }
}
#[test]
fn nested_multiline_implicit_and_shared_spans() {
    let v = run(
        &[
            "‹outer\n‹inner›«+inner a Inner task» tail›«+outer a Outer task»«outer w»\n\n‹implicit«+implicit a Implicit span»",
        ],
        "exchange",
        &["1", "--json"],
    );
    assert_eq!(v["reply"], "outer\ninner tail\n\nimplicit\n");
    let anchors = v["anchors"].as_array().unwrap();
    assert!(
        anchors
            .iter()
            .any(|a| a["start"] == 0 && a["end"] == 1 && a["col"] == 0 && a["colEnd"] == 10),
        "{v}"
    );
}
#[test]
fn v3_reply_counts_as_a_trailer() {
    let v = show(&["Done«=Finished»", "Next«=Continued»"]);
    assert!(!v.to_string().contains("answer-without-trailer"), "{v}");
}

#[test]
fn multiple_messages_share_lexical_state_and_stripped_coordinates() {
    let v = run_turns(
        &[vec!["«=Started»", "Text«+task a Real task»"]],
        "exchange",
        &["1", "--json"],
    );
    assert_eq!(v["reply"], "Text\n");
    assert_eq!(v["placements"][0]["line"], 0);
    let v = run_turns(
        &[vec![
            "```",
            "«+bad a Wrong»\n```\nReal«+ok a Real task»«=Started»",
        ]],
        "show",
        &["--json"],
    );
    assert_eq!(v["items"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["items"][0]["id"], "ok");
}
#[test]
fn markdown_edge_cases_and_malformed_glyphs_stay_visible() {
    use agent_ledger::strip_ledger_trailer as strip;
    assert_eq!(
        strip("```literal```\nText«+task a Real task»"),
        "```literal```\nText"
    );
    assert_eq!(
        strip("`unmatched\n \nText«+task a Real task»\n`"),
        "`unmatched\n \nText\n`"
    );
    assert_eq!(
        strip("«ordinary quote» ‹unclosed › «++task a Task»"),
        "«ordinary quote» ‹unclosed › «++task a Task»"
    );
    assert_eq!(
        strip("~~~rust\n«+task a Wrong»\n~~~\nGood«+ok a Real task»"),
        "~~~rust\n«+task a Wrong»\n~~~\nGood"
    );
}
#[test]
fn shared_nested_spans_and_unicode_columns() {
    let v = run(
        &["é ‹outer ‹内›«+inner a Inner task»«inner w» tail›«+outer a Outer task»"],
        "exchange",
        &["1", "--json"],
    );
    assert_eq!(v["reply"], "é outer 内 tail\n");
    let anchors = v["anchors"].as_array().unwrap();
    assert!(
        anchors.iter().any(|a| a["col"] == 8 && a["colEnd"] == 9),
        "{v}"
    );
    assert!(
        anchors.iter().any(|a| a["col"] == 2 && a["colEnd"] == 14),
        "{v}"
    );
    assert_eq!(v["placements"].as_array().unwrap().len(), 3);
}
#[test]
fn bare_markers_anchor_their_bullet_and_table_row() {
    let v = run(
        &[
            "Intro\n\n- first«+first a First task»\n  continuation\n- second«+second a Second task»\n\n| A | B |\n| --- | --- |\n| C | D |«+row a Row task»",
        ],
        "exchange",
        &["1", "--json"],
    );
    let anchors = v["anchors"].as_array().unwrap();
    for (line, start, end) in [(2, 2, 3), (4, 4, 4), (8, 8, 8)] {
        assert!(
            anchors
                .iter()
                .any(|a| a["line"] == line && a["start"] == start && a["end"] == end),
            "{v}"
        );
    }
    assert_eq!(v["placements"][0]["line"], 2);
    assert_eq!(v["placements"][1]["line"], 4);
    assert_eq!(v["placements"][2]["line"], 8);
}

#[test]
fn duplicate_turn_fields_title_churn_and_compact_rewrites() {
    let v = show(&[
        "Work«+task a Original task»«task w Remaining work»«=First gist»\n<!-- ledger {\"gist\":\"Duplicate gist\",\"thread\":\"First Thread\"} -->\n«~Duplicate Thread»«#Original Purpose»",
        "Continue«task d»«=Second gist»«#Other Purpose»",
    ]);
    assert_eq!(v["items"][0]["text"], "Remaining work");
    assert_eq!(v["exchanges"][0]["gist"], "First gist");
    assert_eq!(v["exchanges"][0]["thread"], "First Thread");
    let anomalies = v["anomalies"].as_array().unwrap();
    assert_eq!(
        anomalies
            .iter()
            .filter(|a| a["kind"] == "duplicate-field")
            .count(),
        2
    );
    // As with v2, title-churn observes the title records written by the hook.
    let mut rows = vec![];
    for (i, title) in ["Original Purpose", "Other Purpose"].iter().enumerate() {
        rows.push(json!({"type":"user","uuid":format!("p{i}"),"message":{"role":"user","content":"Question"}}));
        rows.push(json!({"type":"assistant","uuid":format!("a{i}"),"message":{"role":"assistant","content":[{"type":"text","text":format!("Answer«#{title}»«=Summary»")}]}}));
        rows.push(json!({"type":"custom-title","customTitle":title}));
    }
    let transcript = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let v = agent_ledger::Ledger::replay(&transcript, "").snapshot("session", "transcript.jsonl");
    assert_eq!(
        v["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["kind"] == "title-churn")
            .count(),
        1
    );
}

#[test]
fn escape_anchor_alias_and_pi_replay() {
    let v = show(&[
        "First«+task a Task»\n\nSecond«{\"a\":[{\"id\":\"task\",\"n\":1,\"k\":1,\"line\":2}]}»«=Started»",
    ]);
    assert_eq!(v["items"][0]["history"][0]["line"], 2, "{v}");
    assert_eq!(v["items"][0]["history"][0]["anchor"], "corrected");
    let rows = [
        json!({"type":"session","id":"pi-v3"}),
        json!({"type":"message","id":"p1","message":{"role":"user","content":"Work"}}),
        json!({"type":"message","id":"a1","parentId":"p1","message":{"role":"assistant","content":[{"type":"text","text":"‹Work›«+task a Build parser»«=Started»«~Parser Work»"}]}}),
    ];
    let transcript = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let ledger = agent_ledger::Ledger::replay(&transcript, "");
    let v = ledger.snapshot("pi-v3", "transcript.jsonl");
    assert_eq!(v["items"][0]["id"], "task");
    assert_eq!(v["items"][0]["on"], "agent");
    assert_eq!(v["exchanges"][0]["gist"], "Started");
    let v = ledger.exchange_json(1, None).unwrap();
    assert_eq!(v["reply"], "Work\n");
    assert_eq!(v["anchors"][0]["colEnd"], 4);
}

#[test]
fn removed_marker_lines_do_not_anchor_legacy_events_to_future_text() {
    let v = run_turns(
        &[vec![
            "Above",
            "«=Started»",
            "<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Task\"}]} -->\nBelow",
        ]],
        "exchange",
        &["1", "--json"],
    );
    assert_eq!(v["reply"], "Above\nBelow\n");
    assert_eq!(v["placements"][0]["line"], 0, "{v}");
}
