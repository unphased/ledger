use agent_ledger::Ledger;
use serde_json::{Value, json};

fn snapshot(reply: &str, log: &str) -> Value {
    let transcript = [
        json!({"type":"user","uuid":"p1","message":{"role":"user","content":"Question"}}),
        json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":reply}]}}),
    ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
    Ledger::replay(&transcript, log).snapshot("session", "transcript.jsonl")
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
            json!([{"id":"kept","on":"agent","text":"Original","n":1,"changedN":1,"history":[event]}])
        );
    }
}

#[test]
fn closed_unknown_id_suggests_nearest_open_or_archived_id_without_double_reporting() {
    for (closed, target_state) in [("done", "agent"), ("dropped", "done")] {
        let s = snapshot(
            &format!(
                "<!-- ledger {} -->",
                json!({"items":[
                    {"id":"distant","on":"agent","text":"Other"},
                    {"id":"task-name","on":"agent","text":"Work"},
                    {"id":"task-name","on":target_state},
                    {"id":"task-nam","on":closed}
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

#[test]
fn closed_unknown_id_without_match_is_reported_even_with_text() {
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
        let a = s["anomalies"].as_array().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0]["kind"], "closed-unknown-id");
        assert_eq!(a[0]["detail"], "\"typo\" was closed but never opened.");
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
        let a = s["anomalies"].as_array().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(
            a[0]["detail"]
                .as_str()
                .unwrap()
                .contains("Did you mean abc?"),
            suggestion
        );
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
            json!({"items":[first, {"id":"task","on":"done","text":"Closed"}]})
        } else {
            json!({"updates":[first, {"id":"task","status":"done","text":"Closed"}]})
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
                {"id":"task-name","on":"dropped"},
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
fn existing_id_without_text_is_valid_and_empty_anomalies_omitted() {
    let s = snapshot(
        "<!-- ledger {\"items\":[{\"id\":\"a\",\"on\":\"agent\",\"text\":\"Do it\"},{\"id\":\"a\",\"on\":\"done\"}]} -->",
        "",
    );
    assert!(s.get("anomalies").is_none());
    assert_eq!(s["items"][0]["on"], "done");
}
