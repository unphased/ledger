use agent_ledger::Ledger;
use serde_json::{Value, json};

fn snapshot(reply: &str, log: &str) -> Value {
    let transcript = [
        json!({"type":"user","uuid":"p1","message":{"role":"user","content":"Question"}}),
        json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":reply}]}}),
    ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
    let mut snapshot = Ledger::replay(&transcript, log).snapshot("session", "transcript.jsonl");
    // These tests isolate validation diagnostics; anchor receipt coverage is in anchors.rs.
    if let Some(anomalies) = snapshot["anomalies"].as_array_mut() {
        anomalies.retain(|a| a["kind"] != "unanchored-raise");
        if anomalies.is_empty() {
            snapshot.as_object_mut().unwrap().remove("anomalies");
        }
    } else {
        snapshot.as_object_mut().unwrap().remove("anomalies");
    }
    snapshot
}

// Include the custom-title records written when Claude applies trailer titles.
fn titled_transcript(count: usize, titles: &[(usize, &str)], renames: &[(usize, &str)]) -> String {
    let mut rows = vec![json!({"type":"ai-title","aiTitle":"Automatic title"})];
    for n in 1..=count {
        let title = titles
            .iter()
            .find(|(at, _)| *at == n)
            .map(|(_, title)| *title);
        let reply = title.map_or_else(
            || "Answer".to_owned(),
            |title| format!("Answer\n<!-- ledger {} -->", json!({"title":title})),
        );
        rows.push(json!({"type":"user","uuid":format!("p{n}"),"message":{"role":"user","content":"Question"}}));
        rows.push(json!({"type":"assistant","uuid":format!("a{n}"),"message":{"role":"assistant","content":[{"type":"text","text":reply}]}}));
        if let Some(title) = title {
            rows.push(json!({"type":"custom-title","customTitle":title}));
        }
        for (_, title) in renames.iter().filter(|(at, _)| *at == n) {
            rows.push(json!({"type":"custom-title","customTitle":title}));
        }
    }
    rows.iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

fn title_churn(transcript: &str) -> Vec<Value> {
    let s = Ledger::replay(transcript, "").snapshot("session", "transcript.jsonl");
    s["anomalies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["kind"] == "title-churn")
        .cloned()
        .collect()
}

#[test]
fn agent_title_changes_warn_only_within_twenty_exchanges() {
    for (at, expected) in [(10, 1), (21, 1), (22, 0), (30, 0)] {
        let anomalies = title_churn(&titled_transcript(at, &[(1, "Old"), (at, "New")], &[]));
        assert_eq!(anomalies.len(), expected, "at #{at}: {anomalies:?}");
        if expected == 1 {
            assert_eq!(anomalies[0]["n"], at);
            assert_eq!(
                anomalies[0]["detail"],
                format!(
                    "Title changed at #1 and again at #{at} (\"Old\" → \"New\"); the title names the whole session: restore the earlier one unless the session's main purpose moved, and put sub-topics in thread."
                )
            );
        }
    }
}

#[test]
fn title_churn_ignores_user_renames_auto_titles_and_repeated_titles() {
    assert!(
        title_churn(&titled_transcript(
            10,
            &[(10, "First agent title")],
            &[(5, "User title")]
        ))
        .is_empty()
    );
    assert!(
        title_churn(&titled_transcript(
            30,
            &[(1, "Old"), (30, "New")],
            &[(29, "User title")]
        ))
        .is_empty()
    );
    assert!(title_churn(&titled_transcript(2, &[(1, "Same"), (2, "Same")], &[])).is_empty());
    let anomalies = title_churn(&titled_transcript(
        22,
        &[(1, "Old"), (2, "Old"), (22, "New")],
        &[],
    ));
    assert!(
        anomalies.is_empty(),
        "repeating a title must not reset the window"
    );
    let anomalies = title_churn(&titled_transcript(
        10,
        &[(1, "Old"), (10, "New")],
        &[(5, "User title")],
    ));
    assert_eq!(anomalies.len(), 1);
    assert!(
        anomalies[0]["detail"]
            .as_str()
            .unwrap()
            .contains("#1 and again at #10 (\"Old\" → \"New\")")
    );
}

#[test]
fn restoring_the_earlier_title_is_not_churn() {
    let anomalies = title_churn(&titled_transcript(
        12,
        &[
            (1, "Whole session"),
            (10, "Side topic"),
            (12, "Whole session"),
        ],
        &[],
    ));
    assert_eq!(
        anomalies.len(),
        1,
        "only the side-topic change warns: {anomalies:?}"
    );
    assert_eq!(anomalies[0]["n"], 10);
}

#[test]
fn title_churn_is_receipted_once() {
    use std::{fs, process::Command};
    let dir = std::env::temp_dir().join(format!("ledger-title-churn-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let transcript = dir.join("session.jsonl");
    let delta = || {
        let output = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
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
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    fs::write(&transcript, titled_transcript(1, &[(1, "Old")], &[])).unwrap();
    delta();
    fs::write(
        &transcript,
        titled_transcript(10, &[(1, "Old"), (10, "New")], &[]),
    )
    .unwrap();
    let receipt = delta();
    assert_eq!(
        receipt
            .lines()
            .filter(|line| line.starts_with("! #10: Title changed at #1 and again at #10"))
            .count(),
        1,
        "{receipt}"
    );
    fs::write(
        &transcript,
        titled_transcript(11, &[(1, "Old"), (10, "New")], &[]),
    )
    .unwrap();
    assert!(!delta().contains("Title changed at"));
    fs::remove_dir_all(dir).unwrap();
}

fn diagnostic_cases() -> Vec<(&'static str, String, &'static str)> {
    vec![
        ("unknown-key", "<!-- ledger {\"itmes\":[]} -->".into(), "items"),
        ("wrong-type", "<!-- ledger {\"items\":{}} -->".into(), "items"),
        ("unknown-key", "<!-- ledger {\"items\":[{\"id\":\"x\",\"on\":\"agent\",\"txt\":\"Work\"}]} -->".into(), "txt"),
        ("duplicate-field", "<!-- ledger {\"gist\":\"First\",\"thread\":\"Topic\"} -->\n<!-- ledger {\"gist\":\"Second\"} -->".into(), "gist"),
        ("duplicate-field", "<!-- ledger {\"thread\":\"First\"} -->\n<!-- ledger {\"thread\":\"Second\"} -->".into(), "thread"),
        ("near-miss-trailer", "<!--ledger {} -->".into(), "<!-- ledger"),
        ("near-miss-trailer", "<!-- ledger: {} -->".into(), "<!-- ledger"),
        ("near-miss-trailer", "<!-- Ledger {} -->".into(), "<!-- ledger"),
        ("bad-id", "<!-- ledger {\"items\":[{\"id\":\"Bad_Id\",\"on\":\"agent\",\"text\":\"Work\"}]} -->".into(), "Bad_Id"),
        ("too-long", format!("<!-- ledger {} -->", json!({"items":[{"id":"x","on":"agent","text":"word ".repeat(11)}]})), "text"),
        ("too-long", format!("<!-- ledger {} -->", json!({"gist":"word ".repeat(21)})), "gist"),
        ("too-long", format!("<!-- ledger {} -->", json!({"title":"word ".repeat(7)})), "title"),
    ]
}

#[test]
fn trailer_mistakes_are_reported_and_receipted_once() {
    use std::{fs, process::Command};
    let dir =
        std::env::temp_dir().join(format!("ledger-trailer-diagnostics-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let transcript = dir.join("session.jsonl");
    let state = dir.join("receipt.json");
    let delta = || {
        let output = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg("delta")
            .arg(&transcript)
            .arg("--state")
            .arg(&state)
            .arg("--log")
            .arg(dir.join("log.jsonl"))
            .env("HOME", &dir)
            .env_remove("LEDGER_DIR")
            .env_remove("XDG_STATE_HOME")
            .output()
            .unwrap();
        assert!(output.status.success(), "{:?}", output);
        String::from_utf8(output.stdout).unwrap()
    };
    for (kind, reply, offending) in diagnostic_cases() {
        let s = snapshot(&reply, "");
        let anomalies = s["anomalies"].as_array().expect(&reply);
        let matches: Vec<_> = anomalies.iter().filter(|a| a["kind"] == kind).collect();
        assert_eq!(matches.len(), 1, "{reply}: {s}");
        let detail = matches[0]["detail"].as_str().unwrap();
        assert!(detail.contains(offending), "{detail}");
        fs::write(&transcript, "").unwrap();
        let _ = fs::remove_file(&state);
        delta();
        fs::write(&transcript, [
            json!({"type":"user","uuid":"p1","message":{"role":"user","content":"Question"}}),
            json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":reply}]}}),
        ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        let receipt = delta();
        assert_eq!(
            receipt
                .lines()
                .filter(|l| l.starts_with("! #1:") && l.contains(detail))
                .count(),
            1,
            "{receipt}"
        );
        assert!(!delta().contains(detail));
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn diagnostics_preserve_acceptance_and_ignore_non_ledger_examples() {
    let long = "word ".repeat(11);
    let s = snapshot(
        &format!(
            "<!-- ledger {} -->\n<!-- ledger {{\"gist\":\"Second\",\"thread\":\"Other\"}} -->",
            json!({
                "gist":"First", "thread":"Topic", "items":[
                    {"id":"Bad_Id", "on":"agent", "text":long},
                    {"id":"x", "on":"agent", "txt":"Ignored"}
                ]
            })
        ),
        "",
    );
    assert_eq!(s["items"].as_array().unwrap().len(), 1);
    assert_eq!(s["items"][0]["id"], "Bad_Id");
    assert_eq!(s["items"][0]["text"], long);
    assert_eq!(s["exchanges"][0]["gist"], "First");
    assert_eq!(s["exchanges"][0]["thread"], "Topic");
    for reply in [
        "<!-- ordinary comment -->",
        "<!-- alleged ledger {} -->",
        "`<!--ledger {} -->`",
        "Inline <!--ledger {} -->",
        "```html\n<!--ledger {} -->\n```",
        "~~~html\n<!--Ledger {} -->\n~~~",
        "`\n<!--ledger {} -->\n`",
        "``\n<!-- Ledger {} -->\n``",
        "````md\n```\n<!--ledger {} -->\n````",
    ] {
        assert!(snapshot(reply, "").get("anomalies").is_none(), "{reply}");
    }
}

#[test]
fn trailer_schema_checks_cover_legacy_and_types_without_false_positives() {
    for prefix in ["```example```", "An unmatched ` is literal"] {
        let s = snapshot(&format!("{prefix}\n<!--ledger {{}} -->"), "");
        assert_eq!(s["anomalies"][0]["kind"], "near-miss-trailer", "{s}");
    }
    let s = snapshot(
        "An unmatched ` is literal\n\n<!--ledger {} -->\n\nAnother unmatched `",
        "",
    );
    assert_eq!(s["anomalies"][0]["kind"], "near-miss-trailer", "{s}");
    let clipped = format!("```json\n{}\n<!-- ledger [] -->\n```", "x".repeat(2000));
    assert!(snapshot(&clipped, "").get("anomalies").is_none());
    for root in ["[]", "null", "7", "\"string\""] {
        let s = snapshot(&format!("<!-- ledger {root} -->"), "");
        assert_eq!(s["anomalies"][0]["kind"], "wrong-type", "{s}");
    }
    for (value, kind, key) in [
        (json!({"gist":7}), "wrong-type", "gist"),
        (json!({"anchors":{}}), "wrong-type", "anchors"),
        (json!({"asks":{}}), "wrong-type", "asks"),
        (json!({"updates":{}}), "wrong-type", "updates"),
        (
            json!({"items":[{"id":"x","on":"agent","text":7}]}),
            "wrong-type",
            "text",
        ),
        (json!({"items":[7]}), "wrong-type", "items"),
        (
            json!({"asks":[{"id":"Bad_Id","text":"Work","txet":"Typo"}]}),
            "unknown-key",
            "text",
        ),
    ] {
        let s = snapshot(&format!("<!-- ledger {value} -->"), "");
        assert!(
            s["anomalies"].as_array().is_some_and(|a| a
                .iter()
                .any(|a| a["kind"] == kind && a["detail"].as_str().unwrap().contains(key))),
            "{s}"
        );
    }
    let s = snapshot(
        "<!-- ledger {\"gist\":\"Fine\",\"thread\":\"Topic\",\"title\":\"Title\",\"items\":[{\"id\":\"task-2\",\"on\":\"agent\",\"text\":\"Work\",\"at\":\"Answer\"}],\"anchors\":[],\"asks\":[],\"updates\":[]} -->\nAnswer",
        "",
    );
    assert!(s.get("anomalies").is_none(), "{s}");
}

#[test]
fn malformed_trailer_only_outside_fences_and_on_own_line() {
    let s = snapshot(
        "Answer\n<!-- ledger {bad} -->\ninline <!-- ledger {bad} -->\n```md\n<!-- ledger {bad} -->\n```",
        "",
    );
    let a = s["anomalies"].as_array().unwrap();
    assert_eq!(a.len(), 1);
    assert_eq!(a[0]["kind"], "malformed-trailer");
    assert_eq!(a[0]["n"], 1);
    assert!(a[0].get("id").is_none());
    assert!(!a[0]["detail"].as_str().unwrap().is_empty());
    assert_eq!(s["exchanges"][0]["pending"], true);
    // The legacy clipped-text fallback must not report a fenced example whose
    // opening fence was clipped away. Replay itself remains unchanged.
    let long = format!(
        "```json\n{}\n<!-- ledger {{bad}} -->\n```",
        "x".repeat(2000)
    );
    assert!(snapshot(&long, "").get("anomalies").is_none());
}

#[test]
fn rejected_item_events_are_reported_without_changing_replay() {
    let items = json!([
        {"id":"kept","on":"agent","text":"Original"},
        {"id":"new","on":"agent"},
        {"id":"bad","on":"parked","text":"Ignored"},
        {"id":"null","on":null,"text":"Ignored"},
        {"id":"number","on":7},
        {"id":"missing"},
        {"id":"kept","text":"Still ignored"}
    ]);
    for log_source in [false, true] {
        let value = json!({"prompt_id":"p1","items":items});
        let s = if log_source {
            snapshot("Answer", &value.to_string())
        } else {
            snapshot(&format!("<!-- ledger {value} -->"), "")
        };
        let a = s["anomalies"].as_array().unwrap();
        // Trailer schema warnings are additional to the existing rejection diagnostics.
        assert_eq!(a.len(), if log_source { 5 } else { 8 });
        for (id, kind) in [
            ("new", "new-id-without-text"),
            ("bad", "invalid-on"),
            ("null", "invalid-on"),
            ("number", "invalid-on"),
            ("missing", "missing-on"),
        ] {
            let a = a
                .iter()
                .find(|a| a["id"] == id && a["kind"] == kind)
                .unwrap();
            assert_eq!(a["kind"], kind);
            assert_eq!(a["n"], 1);
            assert!(!a["detail"].as_str().unwrap().is_empty());
        }
        let mut event = json!({"n":1,"on":"agent","text":"Original"});
        if !log_source {
            event["k"] = json!(1);
        }
        assert_eq!(
            s["items"],
            json!([{"id":"kept","on":"agent","text":"Original","nodes":[],"n":1,"changedN":1,"history":[event],"events":[{"n":1,"k":1,"changes":[{"kind":"raised","on":"agent","text":"Original"}]}],"turns":["1:1"]}])
        );
    }
}

#[test]
fn closed_unknown_id_suggests_nearest_open_id_without_double_reporting() {
    for closed in ["done", "dropped"] {
        for target_state in ["agent", "working", "user"] {
            let s = snapshot(
                &format!(
                    "<!-- ledger {} -->",
                    json!({"items":[
                        {"id":"distant","on":"agent","text":"Other"},
                        {"id":"task-name","on":"agent","text":"Work"},
                        {"id":"task-name","on":target_state},
                        {"id":"task-nam","on":closed,"text":"Closed work"}
                    ]})
                ),
                "",
            );
            let a = s["anomalies"].as_array().unwrap();
            assert_eq!(a.len(), 1);
            assert_eq!(a[0]["kind"], "closed-unknown-id");
            assert_eq!(a[0]["id"], "task-nam");
            assert_eq!(a[0]["n"], 1);
            assert_eq!(
                a[0]["detail"],
                "\"task-nam\" was closed but never opened. Did you mean task-name?"
            );
        }
    }
}

#[test]
fn one_shot_item_with_text_and_no_near_open_match_is_not_an_anomaly() {
    for closed in ["done", "dropped"] {
        let s = snapshot(
            &format!(
                "<!-- ledger {} -->",
                json!({"items":[
                    {"id":"unrelated-long-name","on":"agent","text":"Other"},
                    {"id":"typo","on":closed,"text":"Closed directly"}
                ]})
            ),
            "",
        );
        assert!(s.get("anomalies").is_none(), "{s}");
        assert_eq!(
            s["items"][1]["on"], closed,
            "diagnostics must not change replay"
        );
    }
}

#[test]
fn closed_unknown_id_distance_threshold_and_first_event_only() {
    for (id, suggestion) in [("xyz", true), ("wxyz", false)] {
        let s = snapshot(
            &format!(
                "<!-- ledger {} -->",
                json!({"items":[
                    {"id":"abc","on":"agent","text":"Other"},
                    {"id":id,"on":"done","text":"Closed"},
                    {"id":id,"on":"dropped"}
                ]})
            ),
            "",
        );
        if suggestion {
            let a = s["anomalies"].as_array().unwrap();
            assert_eq!(a.len(), 1);
            assert_eq!(a[0]["kind"], "closed-unknown-id");
            assert_eq!(
                a[0]["detail"],
                "\"xyz\" was closed but never opened. Did you mean abc?"
            );
        } else {
            assert!(s.get("anomalies").is_none(), "{s}");
        }
    }
}

#[test]
fn closure_checks_first_event_even_if_it_did_not_materialize_an_item() {
    for first in [
        json!({"id":"task","on":"working"}),
        json!({"id":"task","text":"Legacy edit"}),
    ] {
        // Text-only events are normalized only through the legacy updates field.
        let value = if first.get("on").is_some() {
            json!({"items":[{"id":"tasks","on":"agent","text":"Near match"}, first, {"id":"task","on":"done","text":"Closed"}]})
        } else {
            json!({"asks":[{"id":"tasks","text":"Near match"}], "updates":[first, {"id":"task","status":"done","text":"Closed"}]})
        };
        let s = snapshot(&format!("<!-- ledger {value} -->"), "");
        assert!(
            !s["anomalies"].as_array().is_some_and(|anomalies| anomalies
                .iter()
                .any(|a| a["kind"] == "closed-unknown-id"))
        );
    }
}

#[test]
fn closed_unknown_id_uses_closest_existing_id_not_a_future_or_first_candidate() {
    let s = snapshot(
        &format!(
            "<!-- ledger {} -->",
            json!({"items":[
                {"id":"test-name","on":"agent","text":"Farther"},
                {"id":"task-names","on":"user","text":"Nearest"},
                {"id":"task-name","on":"dropped","text":"Closed"},
                {"id":"task-name","on":"working","text":"Future exact match"}
            ]})
        ),
        "",
    );
    let a = s["anomalies"].as_array().unwrap();
    assert_eq!(a.len(), 1);
    assert_eq!(
        a[0]["detail"],
        "\"task-name\" was closed but never opened. Did you mean task-names?"
    );
}

#[test]
fn archived_ids_do_not_trigger_unknown_closure_suggestions() {
    for closed in ["done", "dropped"] {
        let s = snapshot(
            &format!(
                "<!-- ledger {} -->",
                json!({"items":[
                    {"id":"task-name","on":"working","text":"Work"},
                    {"id":"task-name","on":closed},
                    {"id":"task-nam","on":"done","text":"One shot"}
                ]})
            ),
            "",
        );
        assert!(s.get("anomalies").is_none(), "{s}");
    }
}

#[test]
fn unknown_closure_without_text_keeps_missing_text_diagnostic() {
    for near_match in ["task-name", "unrelated-long-name"] {
        for closed in ["done", "dropped"] {
            let s = snapshot(
                &format!(
                    "<!-- ledger {} -->",
                    json!({"items":[
                        {"id":near_match,"on":"working","text":"Work"},
                        {"id":"task-nam","on":closed}
                    ]})
                ),
                "",
            );
            let a = s["anomalies"].as_array().unwrap();
            assert_eq!(a.len(), 1);
            assert_eq!(a[0]["kind"], "new-id-without-text");
            assert_eq!(a[0]["id"], "task-nam");
            assert_eq!(s["items"].as_array().unwrap().len(), 1);
        }
    }
}

#[test]
fn nearest_suggestion_ignores_a_closer_archived_id() {
    let s = snapshot(
        &format!(
            "<!-- ledger {} -->",
            json!({"items":[
                {"id":"task-names","on":"agent","text":"Archived"},
                {"id":"task-names","on":"done"},
                {"id":"test-name","on":"user","text":"Open"},
                {"id":"task-name","on":"done","text":"Closed"}
            ]})
        ),
        "",
    );
    let a = s["anomalies"].as_array().unwrap();
    assert_eq!(a.len(), 1);
    assert_eq!(
        a[0]["detail"],
        "\"task-name\" was closed but never opened. Did you mean test-name?"
    );
}

#[test]
fn existing_id_without_text_is_valid_and_empty_anomalies_omitted() {
    let s = snapshot(
        "<!-- ledger {\"items\":[{\"id\":\"a\",\"on\":\"agent\",\"text\":\"Do it\"},{\"id\":\"a\",\"on\":\"done\"}]} -->",
        "",
    );
    assert!(s.get("anomalies").is_none());
    assert_eq!(s["items"][0]["on"], "done");
}
