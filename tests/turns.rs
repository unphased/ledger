use agent_ledger::Ledger;
use serde_json::{Value, json};

fn prompt(id: &str, text: &str) -> Value {
    json!({"type":"user","uuid":id,"message":{"role":"user","content":text}})
}
fn reply(id: &str, text: &str) -> Value {
    json!({"type":"assistant","uuid":id,"message":{"role":"assistant","content":[{"type":"text","text":text}]}})
}
fn at(mut row: Value, timestamp: &str) -> Value {
    row["timestamp"] = json!(timestamp);
    row
}
fn snapshot(rows: Vec<Value>, log: &str) -> Value {
    let transcript = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    Ledger::replay(&transcript, log).snapshot("session", "session.jsonl")
}

fn queued(id: &str, text: &str, mode: &str, origin: Value) -> Value {
    json!({"type":"attachment","uuid":id,"attachment":{"type":"queued_command","prompt":text,"commandMode":mode,"origin":origin}})
}

fn companion(id: &str, text: &str) -> Value {
    json!({"type":"user","uuid":id,"isMeta":true,"turnCompanion":true,"promptId":"request-1","message":{"role":"user","content":[{"type":"text","text":text}]}})
}

#[test]
fn snapshot_turns_and_inputs_keep_transcript_timestamps_verbatim() {
    let s = snapshot(
        vec![
            at(prompt("p1", "Question"), "2025-02-03T04:05:06.123Z"),
            at(reply("a1", "Working"), "2025-02-03T04:05:07Z"),
            at(queued("q1", "Mid-turn", "prompt", Value::Null), "2025-02-03T04:05:08+00:00"),
            at(reply("a2", "Answer"), "2025-02-03T04:05:09.900Z"),
        ],
        "",
    );
    let turn = &s["exchanges"][0]["turns"][0];
    assert_eq!(turn["startTs"], "2025-02-03T04:05:06.123Z");
    assert_eq!(turn["finalTs"], "2025-02-03T04:05:09.900Z");
    assert_eq!(turn["inputs"][0]["ts"], "2025-02-03T04:05:08+00:00");

    let unanswered = snapshot(vec![at(prompt("p2", "Still waiting"), "2025-02-03T04:06:00Z")], "");
    assert_eq!(unanswered["exchanges"][0]["turns"][0]["startTs"], "2025-02-03T04:06:00Z");
    assert!(unanswered["exchanges"][0]["turns"][0].get("finalTs").is_none());
}

#[test]
fn image_companion_keeps_answer_in_the_prompt_turn() {
    let mut p = prompt("p1", "Question");
    p["promptId"] = json!("request-1");
    let s = snapshot(
        vec![
            p,
            companion("c1", "[Image: source: /images/23.png]"),
            reply("a1", "Answer"),
        ],
        "",
    );
    assert_eq!(s["exchanges"].as_array().unwrap().len(), 1);
    assert_eq!(
        s["exchanges"][0]["turns"],
        json!([{"k":1,"trigger":"you","startId":"p1","finalId":"a1","finalLast":"Answer"}])
    );
    assert_eq!(s["exchanges"][0]["finalId"], "a1");
    assert!(s.get("anomalies").is_none());
}

#[test]
fn two_companions_including_skill_context_do_not_split_the_turn() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            companion("c1", "Base directory for this skill: /skills/example"),
            companion("c2", "[Image: original 2200x1544, displayed at 2000x1404.]"),
            reply("a1", "Answer"),
        ],
        "",
    );
    let turns = s["exchanges"][0]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["finalId"], "a1");
}

#[test]
fn image_companion_then_notification_still_has_two_turns() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            companion("c1", "[Image: source: /images/23.png]"),
            reply("a1", "Answer\n<!-- ledger {} -->"),
            prompt("n1", "<task-notification>Done"),
            reply("a2", "Noted"),
        ],
        "",
    );
    assert_eq!(
        s["exchanges"][0]["turns"],
        json!([
            {"k":1,"trigger":"you","startId":"p1","finalId":"a1","finalLast":"Answer"},
            {"k":2,"trigger":"notification","startId":"n1","finalId":"a2","finalLast":"Noted"}
        ])
    );
}

#[test]
fn meta_image_fallback_requires_the_current_prompts_request_id() {
    let mut p = prompt("p1", "Question");
    p["promptId"] = json!("request-1");
    for request in [Some("request-1"), Some("another-request"), None] {
        let mut image = companion("c1", "[Image: source: /images/23.png]");
        image.as_object_mut().unwrap().remove("turnCompanion");
        image["promptId"] = json!(request);
        let s = snapshot(vec![p.clone(), image, reply("a1", "Answer")], "");
        let turns = s["exchanges"][0]["turns"].as_array().unwrap();
        assert_eq!(
            turns.len(),
            if request == Some("request-1") { 1 } else { 2 }
        );
    }
}

#[test]
fn explicit_companion_without_meta_flag_never_starts_an_exchange() {
    let mut image = companion("c1", "[Image: source: /images/23.png]");
    image.as_object_mut().unwrap().remove("isMeta");
    let s = snapshot(
        vec![prompt("p1", "Question"), image, reply("a1", "Answer")],
        "",
    );
    assert_eq!(s["exchanges"].as_array().unwrap().len(), 1);
    assert_eq!(s["exchanges"][0]["turns"][0]["finalId"], "a1");
}

#[test]
fn matching_request_id_does_not_fold_genuine_system_context() {
    let mut p = prompt("p1", "Question");
    p["promptId"] = json!("request-1");
    let mut meta = prompt(
        "m1",
        "Claude Code sent this note after the person ran /ledger",
    );
    meta["isMeta"] = json!(true);
    meta["promptId"] = json!("request-1");
    let s = snapshot(
        vec![p, reply("a1", "Answer"), meta, reply("a2", "Noted")],
        "",
    );
    assert_eq!(s["exchanges"][0]["turns"].as_array().unwrap().len(), 2);
    assert_eq!(s["exchanges"][0]["turns"][1]["trigger"], "other");
}

#[test]
fn human_queued_command_is_verbatim_input_not_a_prompt_boundary() {
    let text = format!("  Mid-turn question?\n{}\n", "🦀".repeat(350));
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply("a1", "Working"),
            queued("q1", &text, "prompt", Value::Null),
            reply("a2", "Answer"),
        ],
        "",
    );
    assert_eq!(s["exchanges"].as_array().unwrap().len(), 1);
    let e = &s["exchanges"][0];
    assert_eq!(e["turns"].as_array().unwrap().len(), 1);
    assert_eq!(
        e["turns"][0]["inputs"],
        json!([{"uuid":"q1","kind":"you","text":text}])
    );
    assert_eq!(e["finalId"], "a2");
    assert!(
        s.get("anomalies").is_none(),
        "an input is not a later prompt boundary"
    );
}

#[test]
fn queued_inputs_keep_arrival_order_and_classify_by_mode_or_origin() {
    let mut notification = queued(
        "q3",
        "Notification",
        "task-notification",
        json!({"kind":"task-notification"}),
    );
    // humanTurn is not a classification signal.
    notification["attachment"]["humanTurn"] = json!(true);
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            queued(
                "q1",
                "Human mode",
                "prompt",
                json!({"kind":"task-notification"}),
            ),
            json!({"type":"queue-operation","operation":"enqueue","content":"Not an input"}),
            queued(
                "q2",
                "Human origin",
                "task-notification",
                json!({"kind":"human"}),
            ),
            notification,
            queued("q4", "Null origin", "task-notification", Value::Null),
            reply("a1", "Answer"),
            prompt("p2", "Next"),
        ],
        "",
    );
    assert_eq!(
        s["exchanges"][0]["turns"][0]["inputs"],
        json!([
            {"uuid":"q1","kind":"you","text":"Human mode"},
            {"uuid":"q2","kind":"you","text":"Human origin"},
            {"uuid":"q3","kind":"notification","text":"Notification"},
            {"uuid":"q4","kind":"notification","text":"Null origin"}
        ])
    );
    assert_eq!(s["exchanges"].as_array().unwrap().len(), 2);
    assert!(s["exchanges"][1]["turns"][0].get("inputs").is_none());
    assert_eq!(s["anomalies"][0]["kind"], "answer-without-trailer");
    assert_eq!(s["anomalies"].as_array().unwrap().len(), 1);
}

#[test]
fn queued_command_in_turn_two_does_not_create_a_third_turn() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply("a1", "Answer\n<!-- ledger {} -->"),
            prompt("n1", "<task-notification>Done"),
            queued("q1", "Check this too", "prompt", json!({"kind":"human"})),
            reply(
                "a2",
                "Checked\n<!-- ledger {\"items\":[{\"id\":\"check\",\"on\":\"done\",\"text\":\"Checked\"}]} -->",
            ),
        ],
        "",
    );
    let turns = s["exchanges"][0]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert!(turns[0].get("inputs").is_none());
    assert_eq!(turns[1]["k"], 2);
    assert_eq!(turns[1]["startId"], "n1");
    assert_eq!(turns[1]["finalId"], "a2");
    assert_eq!(
        turns[1]["inputs"],
        json!([{"uuid":"q1","kind":"you","text":"Check this too"}])
    );
    assert_eq!(s["items"][0]["history"][0]["k"], 2);
}

#[test]
fn notification_preserves_answer_and_owns_its_gist_and_item_events() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a0",
                "Working\n<!-- ledger {\"gist\":\"First\",\"thread\":\"Topic\"} -->",
            ),
            reply("a1", "The answer\n<!-- ledger {\"gist\":\"Ignored\"} -->"),
            prompt("n1", "<task-notification>Job done</task-notification>"),
            reply(
                "a2",
                "Job checks out\n<!-- ledger {\"gist\":\"Job gist\",\"thread\":\"Ignored topic\",\"items\":[{\"id\":\"job\",\"on\":\"done\",\"text\":\"Finished\"}]} -->",
            ),
            prompt("p2", "Next question"),
        ],
        "",
    );
    assert_eq!(s["exchanges"].as_array().unwrap().len(), 2);
    let e = &s["exchanges"][0];
    assert_eq!(e["promptId"], "p1");
    assert_eq!(e["gist"], "First");
    assert_eq!(e["thread"], "Topic");
    assert_eq!(e["finalId"], "a1");
    assert_eq!(e["finalLast"], "The answer");
    assert_eq!(
        e["turns"],
        json!([
            {"k":1,"trigger":"you","startId":"p1","finalId":"a1","gist":"First","finalLast":"The answer"},
            {"k":2,"trigger":"notification","startId":"n1","finalId":"a2","gist":"Job gist","finalLast":"Job checks out"}
        ])
    );
    assert_eq!(s["items"][0]["history"][0]["k"], 2);
    assert_eq!(
        s["exchanges"][1]["turns"],
        json!([
            {"k":1,"trigger":"you","startId":"p2","finalId":null}
        ])
    );
    assert!(s.get("anomalies").is_none());
}

#[test]
fn unanswered_interrupt_is_not_a_turn_and_two_notifications_are_numbered_contiguously() {
    let mut meta = prompt("n2", "Agent says [SYSTEM NOTIFICATION: completed]");
    meta["isMeta"] = json!(true);
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply("a1", "Answer"),
            prompt("i1", "[Request interrupted by user]"),
            prompt("n1", "<task-notification>One</task-notification>"),
            reply("a2", "One"),
            meta,
            reply("a3", "Two"),
        ],
        "",
    );
    let turns = s["exchanges"][0]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 3);
    assert_eq!(
        turns
            .iter()
            .map(|t| (&t["k"], &t["trigger"], &t["startId"]))
            .collect::<Vec<_>>(),
        vec![
            (&json!(1), &json!("you"), &json!("p1")),
            (&json!(2), &json!("notification"), &json!("n1")),
            (&json!(3), &json!("notification"), &json!("n2"))
        ]
    );
    assert_eq!(s["exchanges"][0]["finalId"], "a1");
}

#[test]
fn answered_interrupt_and_other_ignored_prompts_start_turns_without_changing_spine() {
    let mut meta = prompt("m1", "Injected context");
    meta["isMeta"] = json!(true);
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            prompt("i1", "[Request interrupted by user]"),
            reply("a1", "Interrupted"),
            prompt("s1", "<system-reminder>Context</system-reminder>"),
            reply("a2", "Noted"),
            meta,
            reply("a3", "More"),
        ],
        "",
    );
    let e = &s["exchanges"][0];
    assert_eq!(e["finalId"], Value::Null);
    assert!(e.get("finalLast").is_none());
    assert_eq!(
        e["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["trigger"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["you", "interrupt", "other", "other"]
    );
    assert!(
        s.get("anomalies").is_none(),
        "no reply means no missing-trailer anomaly"
    );
}

#[test]
fn missing_answer_trailer_requires_later_prompt_and_no_log_annotation() {
    let rows = vec![prompt("p1", "Question"), reply("a1", "Answer")];
    assert!(snapshot(rows.clone(), "").get("anomalies").is_none());
    let mut complete = rows.clone();
    complete.push(prompt("i1", "[Request interrupted by user]"));
    let s = snapshot(complete.clone(), "");
    let anomalies = s["anomalies"].as_array().unwrap();
    assert_eq!(anomalies.len(), 1);
    assert_eq!(anomalies[0]["n"], 1);
    assert_eq!(anomalies[0]["kind"], "answer-without-trailer");
    for log in [
        json!({"prompt_id":"p1","gist":"Legacy"}),
        json!({"prompt_id":"p1","source":"backfill"}),
    ] {
        assert!(
            snapshot(complete.clone(), &log.to_string())
                .get("anomalies")
                .is_none()
        );
    }
    complete.push(prompt("n1", "<task-notification>Done</task-notification>"));
    complete.push(reply(
        "a2",
        "<!-- ledger {\"gist\":\"Notification only\"} -->",
    ));
    assert_eq!(
        snapshot(complete, "")["anomalies"][0]["kind"],
        "answer-without-trailer"
    );
    let mut valid = rows;
    valid.push(reply("a2", "<!-- ledger {} -->"));
    valid.push(prompt("p2", "Next"));
    assert!(snapshot(valid, "").get("anomalies").is_none());
}

#[test]
fn clipped_fenced_example_is_not_a_turn_trailer() {
    let text = format!(
        "```json\n{}\n<!-- ledger {{\"gist\":\"Example\"}} -->\n```",
        "x".repeat(2000)
    );
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply("a1", &text),
            prompt("p2", "Next"),
        ],
        "",
    );
    // Preserve the legacy exchange aggregation, but new turn metadata uses
    // full-text candidates, which know the example was inside a fence.
    assert_eq!(s["exchanges"][0]["gist"], "Example");
    assert!(s["exchanges"][0]["turns"][0].get("gist").is_none());
    assert_eq!(s["anomalies"][0]["kind"], "answer-without-trailer");
}

#[test]
fn log_events_have_no_turn_but_backfilled_trailer_events_do() {
    let rows = vec![
        prompt("p1", "Question"),
        reply(
            "a1",
            "Answer\n<!-- ledger {\"gist\":\"Own gist\",\"items\":[{\"id\":\"task\",\"on\":\"done\"}]} -->",
        ),
    ];
    let log = json!({"prompt_id":"p1","source":"backfill","gist":"Backfill gist","items":[{"id":"task","on":"agent","text":"Task"}]}).to_string();
    let s = snapshot(rows, &log);
    let history = s["items"][0]["history"].as_array().unwrap();
    assert!(history[0].get("k").is_none());
    assert_eq!(history[1]["k"], 1);
    assert_eq!(s["exchanges"][0]["turns"][0]["gist"], "Own gist");
}
