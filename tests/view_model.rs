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
            "lineId":"a3"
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
            {"label":"Beta","exchanges":[3]},
            {"label":"(not yet in ledger)","exchanges":[4]}
        ])
    );
    assert_eq!(snapshot["exchanges"][3]["turns"][0]["hasTrailer"], false);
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
