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
fn existing_id_without_text_is_valid_and_empty_anomalies_omitted() {
    let s = snapshot(
        "<!-- ledger {\"items\":[{\"id\":\"a\",\"on\":\"agent\",\"text\":\"Do it\"},{\"id\":\"a\",\"on\":\"done\"}]} -->",
        "",
    );
    assert!(s.get("anomalies").is_none());
    assert_eq!(s["items"][0]["on"], "done");
}
