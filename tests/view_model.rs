use agent_ledger::snapshot;
use serde_json::{Value, json};

fn prompt(id: &str, text: &str) -> Value {
    json!({"type":"user","uuid":id,"message":{"role":"user","content":text}})
}

fn reply(id: &str, text: &str) -> Value {
    json!({"type":"assistant","uuid":id,"message":{"role":"assistant","content":[{"type":"text","text":text}]}})
}

fn transcript(rows: Vec<Value>) -> String {
    rows.iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

fn item_event(
    id: &str,
    on: &str,
    text: &str,
    from: Option<&str>,
    rel: Option<&str>,
    into: Option<&str>,
) -> Value {
    let mut item = json!({"id":id,"on":on,"text":text});
    if let Some(from) = from {
        item["from"] = json!(from);
    }
    if let Some(rel) = rel {
        item["rel"] = json!(rel);
    }
    if let Some(into) = into {
        item["into"] = json!(into);
    }
    item
}

fn add_item_exchange(rows: &mut Vec<Value>, n: usize, items: Value) {
    rows.push(prompt(&format!("p{n}"), "Work update"));
    let annotation = json!({"items":items});
    rows.push(reply(
        &format!("a{n}"),
        &format!("<!-- ledger {annotation} -->"),
    ));
}

#[test]
fn snapshot_exposes_deduped_item_events_and_turn_projections() {
    let snapshot = snapshot(
        &transcript(vec![
            prompt("p1", "First exchange"),
            reply(
                "a1",
                "Opening paragraph\n<!-- ledger {\"thread\":\"Alpha\",\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Initial text\"}]} -->",
            ),
            reply(
                "a2",
                "No-op paragraph\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Initial text\"}]} -->",
            ),
            reply(
                "a3",
                "State paragraph\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"working\"}]} -->",
            ),
            reply(
                "a4",
                "Text paragraph\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"working\",\"text\":\"Updated text\"}]} -->",
            ),
            prompt("n1", "<task-notification>Complete</task-notification>"),
            reply(
                "a5",
                "No-op notification\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"working\"}]} -->",
            ),
            prompt("p2", "Second exchange"),
            reply("a6", "Answer\n<!-- ledger {\"thread\":\"Alpha\"} -->"),
            prompt("p3", "Third exchange"),
            reply("a7", "Answer\n<!-- ledger {\"thread\":\"Beta\"} -->"),
            prompt("p4", "Still pending"),
        ]),
        "",
        "session",
        "session.jsonl",
    );

    assert_eq!(
        snapshot["items"][0]["history"].as_array().unwrap().len(),
        5,
        "history: {}",
        snapshot["items"][0]["history"]
    );
    assert_eq!(
        snapshot["items"][0]["events"],
        json!([{
            "n": 1,
            "k": 1,
            "changes": [
                {"kind":"raised","on":"agent","text":"Initial text"},
                {"kind":"state","on":"working"},
                {"kind":"text","text":"Updated text"}
            ],
            "line":2,
            "lineId":"a3",
            "anchor":"placed"
        }])
    );
    assert_eq!(snapshot["items"][0]["turns"], json!(["1:1", "1:2"]));
    assert_eq!(
        snapshot["exchanges"][0]["turns"][0]["items"],
        json!([
            {"id":"task","on":"agent","kind":"raised"},
            {"id":"task","on":"working","kind":"state"},
            {"id":"task","kind":"text"}
        ])
    );
    assert_eq!(snapshot["exchanges"][0]["turns"][0]["hasTrailer"], true);
    assert_eq!(snapshot["exchanges"][0]["turns"][1]["hasTrailer"], true);
    assert_eq!(snapshot["exchanges"][0]["turns"][1]["items"], json!([]));
    assert_eq!(
        snapshot["threads"],
        json!([
            {"label":"Alpha","exchanges":[1,2]},
            {"label":"Beta","exchanges":[3,4]}
        ])
    );
    assert_eq!(snapshot["exchanges"][3]["turns"][0]["hasTrailer"], false);
}

#[test]
fn pending_reasons_and_threads_follow_interrupt_markers() {
    let result = snapshot(
        &transcript(vec![
            prompt("p1", "Previous"),
            reply("a1", "Done\n<!-- ledger {\"thread\":\"Alpha\"} -->"),
            prompt("p2", "Interrupted before text"),
            prompt("i2", "[Request interrupted by user]"),
            prompt("p3", "Interrupted after text"),
            reply("a3", "Working on it"),
            prompt("i3", "[Request interrupted by user for tool use]"),
            prompt("p4", "Next"),
            reply("a4", "Done\n<!-- ledger {\"thread\":\"Beta\"} -->"),
            prompt("p5", "Malformed trailer"),
            reply("a5", r#"Done\n<!-- ledger {"thread":"bad\$escape"} -->"#),
            prompt("p6", "Different thread"),
            reply("a6", "Done\n<!-- ledger {\"thread\":\"Gamma\"} -->"),
            prompt("p7", "Still being answered"),
        ]),
        "",
        "session",
        "session.jsonl",
    );
    let e = result["exchanges"].as_array().unwrap();
    assert_eq!(e[1]["pendingReason"], "interrupted");
    assert_eq!(e[1]["interruptedBy"], 3);
    assert_eq!(e[2]["pendingReason"], "interrupted");
    assert_eq!(e[2]["interruptedBy"], 4);
    assert_eq!(e[4]["pendingReason"], "no-trailer");
    assert!(e[4].get("interruptedBy").is_none());
    assert!(e[0].get("pendingReason").is_none());
    // The newest exchange may still be mid-answer: no reason yet.
    assert!(e[6].get("pendingReason").is_none());
    assert_eq!(
        result["threads"],
        json!([
            {"label":"Alpha","exchanges":[1]},
            {"label":"Beta","exchanges":[2,3,4,5]},
            {"label":"Gamma","exchanges":[6,7]}
        ])
    );
}

#[test]
fn provenance_projection_orders_forest_and_rolls_up_subtrees() {
    let mut rows = Vec::new();
    add_item_exchange(
        &mut rows,
        1,
        json!([
            item_event("root-a", "agent", "Root A", None, None, None),
            item_event("root-b", "user", "Root B", None, None, None),
            item_event(
                "split-first",
                "agent",
                "Split first",
                Some("root-a"),
                None,
                None
            ),
            item_event(
                "followup-first",
                "working",
                "Follow-up first",
                Some("root-a"),
                Some("followup"),
                None
            ),
            item_event(
                "split-second",
                "user",
                "Split second",
                Some("root-a"),
                None,
                None
            ),
            item_event(
                "followup-second",
                "agent",
                "Follow-up second",
                Some("root-a"),
                Some("followup"),
                None
            ),
            item_event(
                "deep",
                "user",
                "Deep",
                Some("split-first"),
                Some("followup"),
                None
            ),
            item_event(
                "absorbed-root",
                "dropped",
                "Merged",
                None,
                None,
                Some("root-a")
            ),
            item_event(
                "absorbed-child",
                "dropped",
                "Merged",
                None,
                None,
                Some("followup-first")
            ),
        ]),
    );
    add_item_exchange(
        &mut rows,
        2,
        json!([
            item_event("root-a", "working", "Root A", None, None, None),
            item_event("split-first", "working", "Split first", None, None, None),
            item_event(
                "followup-first",
                "done",
                "Follow-up first",
                None,
                None,
                None
            ),
        ]),
    );
    add_item_exchange(
        &mut rows,
        3,
        json!([item_event("deep", "done", "Deep", None, None, None)]),
    );

    let snapshot = snapshot(&transcript(rows), "", "session", "session.jsonl");
    let provenance = snapshot["provenance"].as_array().unwrap();
    assert_eq!(
        provenance
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "root-a",
            "split-first",
            "deep",
            "split-second",
            "followup-first",
            "absorbed-child",
            "followup-second",
            "absorbed-root",
            "root-b",
        ]
    );
    assert_eq!(snapshot["api"], 4);
    assert_eq!(provenance[0]["parent"], Value::Null);
    assert_eq!(provenance[0]["rel"], Value::Null);
    assert_eq!(provenance[0]["depth"], 0);
    assert_eq!(
        provenance[0]["children"],
        json!([
            "split-first",
            "split-second",
            "followup-first",
            "followup-second"
        ])
    );
    assert_eq!(provenance[0]["absorbed"], json!(["absorbed-root"]));
    assert_eq!(provenance[1]["parent"], "root-a");
    assert_eq!(provenance[1]["rel"], "split");
    assert_eq!(provenance[1]["depth"], 1);
    assert_eq!(provenance[2]["parent"], "split-first");
    assert_eq!(provenance[2]["rel"], "followup");
    assert_eq!(provenance[2]["depth"], 2);
    assert_eq!(provenance[5]["parent"], "followup-first");
    assert_eq!(provenance[5]["absorbed"], json!([]));
    assert_eq!(provenance[0]["size"], 2);
    assert_eq!(provenance[1]["size"], 2);
    assert_eq!(
        provenance[0]["rollup"],
        json!({"open":1,"working":2,"waiting":1,"closed":4,"lastActive":3})
    );
    assert_eq!(
        provenance[8]["rollup"],
        json!({"open":0,"working":0,"waiting":1,"closed":0,"lastActive":1})
    );
    assert!(
        snapshot["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
}

#[test]
fn provenance_into_cycles_emit_each_item_once_and_report_anomaly() {
    let mut rows = Vec::new();
    add_item_exchange(
        &mut rows,
        1,
        json!([
            item_event("a", "dropped", "Absorbed", None, None, Some("b")),
            item_event("b", "dropped", "Absorbed", None, None, Some("a")),
        ]),
    );
    add_item_exchange(
        &mut rows,
        2,
        json!([item_event(
            "ordinary-root",
            "agent",
            "Independent",
            None,
            None,
            None
        )]),
    );
    let snapshot = snapshot(&transcript(rows), "", "session", "session.jsonl");

    assert_eq!(
        snapshot["provenance"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["a", "b", "ordinary-root"]
    );
    assert_eq!(snapshot["provenance"][0]["absorbed"], json!(["b"]));
    assert_eq!(snapshot["provenance"][1]["absorbed"], json!([]));
    let cycles: Vec<_> = snapshot["anomalies"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|anomaly| anomaly["kind"] == "provenance-cycle")
        .collect();
    assert_eq!(cycles.len(), 1, "{}", snapshot["anomalies"]);
}

#[test]
fn absorbed_items_are_closed_leaves_in_the_projection() {
    let mut rows = Vec::new();
    add_item_exchange(
        &mut rows,
        1,
        json!([
            item_event("absorber", "agent", "Absorber", None, None, None),
            item_event(
                "absorbed",
                "dropped",
                "Merged",
                None,
                None,
                Some("absorber")
            ),
            item_event("child", "agent", "Child", Some("absorbed"), None, None),
        ]),
    );
    let snapshot = snapshot(&transcript(rows), "", "session", "session.jsonl");
    let provenance = snapshot["provenance"].as_array().unwrap();

    assert_eq!(
        provenance
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["absorber", "absorbed", "child"]
    );
    assert_eq!(provenance[0]["absorbed"], json!(["absorbed"]));
    assert_eq!(provenance[1]["children"], json!([]));
    assert_eq!(provenance[2]["parent"], Value::Null);
}

#[test]
fn snapshot_keeps_all_touched_turns_even_when_visible_changes_are_empty() {
    let snapshot = snapshot(
        &transcript(vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "First\n<!-- ledger {\"items\":[{\"id\":\"x\",\"on\":\"agent\",\"text\":\"Task\"}]} -->",
            ),
            prompt("n1", "<task-notification>Done</task-notification>"),
            reply(
                "a2",
                "No visible change\n<!-- ledger {\"items\":[{\"id\":\"x\",\"on\":\"agent\",\"text\":\"Task\"}]} -->",
            ),
        ]),
        "",
        "session",
        "session.jsonl",
    );

    assert_eq!(snapshot["items"][0]["turns"], json!(["1:1", "1:2"]));
    assert_eq!(snapshot["items"][0]["events"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["exchanges"][0]["turns"][1]["hasTrailer"], true);
    assert_eq!(snapshot["exchanges"][0]["turns"][1]["items"], json!([]));
}
