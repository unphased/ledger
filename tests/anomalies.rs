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
        assert_eq!(a.len(), 5);
        for (id, kind) in [
            ("new", "new-id-without-text"),
            ("bad", "invalid-on"),
            ("null", "invalid-on"),
            ("number", "invalid-on"),
            ("missing", "missing-on"),
        ] {
            let a = a.iter().find(|a| a["id"] == id).unwrap();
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
