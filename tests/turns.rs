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
            at(
                queued("q1", "Mid-turn", "prompt", Value::Null),
                "2025-02-03T04:05:08+00:00",
            ),
            at(reply("a2", "Answer"), "2025-02-03T04:05:09.900Z"),
        ],
        "",
    );
    let turn = &s["exchanges"][0]["turns"][0];
    assert_eq!(turn["startTs"], "2025-02-03T04:05:06.123Z");
    assert_eq!(turn["finalTs"], "2025-02-03T04:05:09.900Z");
    assert_eq!(turn["inputs"][0]["ts"], "2025-02-03T04:05:08+00:00");

    let unanswered = snapshot(
        vec![at(prompt("p2", "Still waiting"), "2025-02-03T04:06:00Z")],
        "",
    );
    assert_eq!(
        unanswered["exchanges"][0]["turns"][0]["startTs"],
        "2025-02-03T04:06:00Z"
    );
    assert!(
        unanswered["exchanges"][0]["turns"][0]
            .get("finalTs")
            .is_none()
    );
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
        json!([{"k":1,"trigger":"you","startId":"p1","finalId":"a1","finalLast":"Answer","hasTrailer":false,"items":[]}])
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
    assert_eq!(turns[0]["skills"], json!([{"name":"example"}]));
}

#[test]
fn skill_loads_are_metadata_not_prompt_text() {
    for model_invoked in [false, true] {
        let body = "Base directory for this skill: /Users/x/skills/agent-history\n\n# Agent History\nSECRET SKILL BODY";
        let mut skill = at(companion("c1", body), "2025-02-03T04:05:08Z");
        if model_invoked {
            skill["sourceToolUseID"] = json!("toolu_skill");
        }
        let mut p = prompt("p1", "Question");
        p["promptId"] = json!("request-1");
        let rows = vec![
            p,
            skill,
            companion("c2", "[Image: note]"),
            reply("a1", "Answer"),
        ];
        let transcript = rows
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let ledger = Ledger::replay(&transcript, "");
        let s = ledger.snapshot("session", "session.jsonl");
        assert_eq!(s["exchanges"].as_array().unwrap().len(), 1);
        assert_eq!(s["exchanges"][0]["turns"].as_array().unwrap().len(), 1);
        let exchange = ledger.exchange_json(1, Some(1)).unwrap();
        assert_eq!(exchange["prompt"], "Question\n[Image: note]\n");
        assert_eq!(
            exchange["skills"],
            json!([{"name":"agent-history","at":"2025-02-03T04:05:08Z"}])
        );
        assert!(!s.to_string().contains("SECRET SKILL BODY"));
        assert!(!exchange.to_string().contains("SECRET SKILL BODY"));
    }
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
            {"k":1,"trigger":"you","startId":"p1","finalId":"a1","finalLast":"Answer","hasTrailer":false,"items":[]},
            {"k":2,"trigger":"notification","startId":"n1","finalId":"a2","finalLast":"Noted","hasTrailer":false,"items":[]}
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
fn notification_turn_carries_its_task_summary() {
    let s = snapshot(
        vec![
            prompt("p1", "Do it"),
            reply("a1", "Started"),
            prompt(
                "n1",
                "<task-notification>\n<status>completed</status>\n<summary>Background command \"Check\" completed (exit code 0)</summary>\n</task-notification>",
            ),
            reply("a2", "Noted"),
        ],
        "",
    );
    let turns = &s["exchanges"][0]["turns"];
    assert!(turns[0].get("summary").is_none());
    assert_eq!(
        turns[1]["summary"],
        "Background command \"Check\" completed (exit code 0)"
    );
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
    // A later turn's gist describes the exchange so far: it replaces the first, silently.
    assert_eq!(e["gist"], "Job gist");
    assert_eq!(e["thread"], "Topic");
    assert_eq!(e["finalId"], "a1");
    assert_eq!(e["finalLast"], "The answer");
    assert_eq!(
        e["turns"],
        json!([
            {"k":1,"trigger":"you","startId":"p1","finalId":"a1","gist":"First","finalLast":"The answer","hasTrailer":true,"items":[]},
            {"k":2,"trigger":"notification","startId":"n1","finalId":"a2","gist":"Job gist","finalLast":"Job checks out","hasTrailer":true,"items":[{"id":"job","kind":"raised","on":"done"}]}
        ])
    );
    assert_eq!(s["items"][0]["history"][0]["k"], 2);
    assert_eq!(
        s["exchanges"][1]["turns"],
        json!([
            {"k":1,"trigger":"you","startId":"p2","finalId":null,"hasTrailer":false,"items":[]}
        ])
    );
    let anomalies = s["anomalies"].as_array().unwrap();
    assert_eq!(
        anomalies
            .iter()
            .filter(|a| a["kind"] == "duplicate-field")
            .count(),
        2
    );
    let unanchored = anomalies
        .iter()
        .find(|a| a["kind"] == "unanchored-raise")
        .unwrap();
    assert!(unanchored["detail"].as_str().unwrap().contains("#1·2"));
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
fn mid_reply_trailer_anchors_its_event_to_the_previous_stripped_line() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Opening\nParagraph about the task.\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Task\"}]} -->\nClosing paragraph",
            ),
        ],
        "",
    );
    assert_eq!(
        s["items"][0]["history"][0],
        json!({"n":1,"k":1,"on":"agent","text":"Task","line":1,"lineId":"a1"})
    );
}

#[test]
fn separate_mid_reply_trailers_anchor_each_item_independently() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Alpha paragraph\n<!-- ledger {\"items\":[{\"id\":\"alpha\",\"on\":\"agent\",\"text\":\"Alpha\"}]} -->\nBeta paragraph\n<!-- ledger {\"items\":[{\"id\":\"beta\",\"on\":\"working\",\"text\":\"Beta\"}]} -->\nFinal note",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 0);
    assert_eq!(s["items"][1]["history"][0]["line"], 1);
    assert_eq!(s["items"][0]["history"][0]["lineId"], "a1");
    assert_eq!(s["items"][1]["history"][0]["lineId"], "a1");
}

#[test]
fn multiple_items_in_one_mid_reply_trailer_share_an_anchor() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "One paragraph\n<!-- ledger {\"items\":[{\"id\":\"one\",\"on\":\"agent\",\"text\":\"One\"},{\"id\":\"two\",\"on\":\"user\",\"text\":\"Two\"}]} -->\nMore reply",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 0);
    assert_eq!(s["items"][1]["history"][0]["line"], 0);
    assert_eq!(s["items"][0]["history"][0]["lineId"], "a1");
    assert_eq!(s["items"][1]["history"][0]["lineId"], "a1");
}

#[test]
fn end_reply_trailers_do_not_get_placement_anchors() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "The only paragraph.\n\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Task\"}]} -->\n",
            ),
        ],
        "",
    );
    assert!(s["items"][0]["history"][0].get("line").is_none());
    assert!(s["items"][0]["history"][0].get("lineId").is_none());
}

#[test]
fn at_resolves_whitespace_normalized_quote_and_placement_wins() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Target   paragraph starts here.\nMore target text.\n<!-- ledger {\"items\":[{\"id\":\"quoted\",\"on\":\"agent\",\"text\":\"Quoted\",\"at\":\"Target paragraph starts\"}]} -->",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 0);
    assert_eq!(s["items"][0]["history"][0]["lineId"], "a1");
    assert!(s.get("anomalies").is_none());

    let positioned = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Paragraph for placement\n<!-- ledger {\"items\":[{\"id\":\"both\",\"on\":\"agent\",\"text\":\"Both\",\"at\":\"not present\"}]} -->\nLater text",
            ),
        ],
        "",
    );
    assert_eq!(positioned["items"][0]["history"][0]["line"], 0);
    assert!(positioned.get("anomalies").is_none());
}

#[test]
fn found_at_quote_beats_mid_reply_placement() {
    // The trailer sits after a later paragraph, but `at` names the heading far above it,
    // past a numbered list: the quote is the author's explicit pick, so it wins.
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "## Getting the ledger back\n\nRun the reload.\n\n1. First\n2. Second\n\nThe tests pass.\n<!-- ledger {\"items\":[{\"id\":\"restore\",\"on\":\"user\",\"text\":\"Reload\",\"at\":\"Getting the ledger back\"}]} -->\n\n## Next section",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 0);
    assert!(s.get("anomalies").is_none());
}

#[test]
fn crlf_trailer_lines_do_not_shift_quote_anchor_coordinates() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Before\r\n<!-- ledger {\"gist\":\"A note\"} -->\r\nAfter\r\n<!-- ledger {\"items\":[{\"id\":\"crlf\",\"on\":\"agent\",\"text\":\"Quoted\",\"at\":\"After\"}]} -->",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 1);
    assert_eq!(s["items"][0]["history"][0]["lineId"], "a1");
}

#[test]
fn replaced_trailers_do_not_leak_anchor_not_found_diagnostics() {
    let annotation = json!({
        "prompt_id": "p1",
        "source": "manual",
        "items": [{"id":"from-file","on":"agent","text":"File item"}]
    });
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Answer\n<!-- ledger {\"items\":[{\"id\":\"missing\",\"on\":\"agent\",\"text\":\"Missing quote\",\"at\":\"not present\"}]} -->",
            ),
        ],
        &annotation.to_string(),
    );
    assert_eq!(s["items"][0]["id"], "from-file");
    assert!(
        s["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
}

#[test]
fn anchor_coordinates_count_lines_not_utf8_bytes_or_utf16_code_units() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "🧵 a Unicode line with emoji 😀\nParagraph about 🌈\n<!-- ledger {\"items\":[{\"id\":\"unicode\",\"on\":\"agent\",\"text\":\"Unicode paragraph\"}]} -->\nClosing line",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 1);
    assert_eq!(s["items"][0]["history"][0]["lineId"], "a1");
}

#[test]
fn unresolved_at_emits_anchor_not_found_but_keeps_event() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "Reply without the requested paragraph\n<!-- ledger {\"items\":[{\"id\":\"missing-quote\",\"on\":\"agent\",\"text\":\"Still recorded\",\"at\":\"a passage absent from reply\"}]} -->",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["on"], "agent");
    assert!(s["items"][0]["history"][0].get("line").is_none());
    assert_eq!(s["anomalies"][0]["kind"], "anchor-not-found");
    assert_eq!(s["anomalies"][0]["id"], "missing-quote");
    assert!(
        s["anomalies"][0]["detail"]
            .as_str()
            .unwrap()
            .contains("missing-quote")
    );
    assert!(
        s["anomalies"][0]["detail"]
            .as_str()
            .unwrap()
            .contains("a passage absent from reply")
    );
}

#[test]
fn anchors_follow_text_record_ids_across_tool_calls() {
    let tool = json!({"type":"assistant","uuid":"tool-call","message":{"role":"assistant","content":[{"type":"tool_use","name":"Read"}]}});
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply("a1", "Earlier paragraph"),
            tool.clone(),
            reply(
                "a2",
                "Task paragraph\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Task\"}]} -->\nFinal note",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["history"][0]["line"], 1);
    assert_eq!(s["items"][0]["history"][0]["lineId"], "a2");
    let reply = Ledger::replay(
        &[
            prompt("p1", "Question").to_string(),
            reply("a1", "Earlier paragraph").to_string(),
            tool.to_string(),
            reply("a2", "Task paragraph\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Task\"}]} -->\nFinal note").to_string(),
        ].join("\n"),
        "",
    ).exchange_turn_part(1, 1, agent_ledger::ExchangePart::Reply).unwrap();
    assert_eq!(reply, "Earlier paragraph\nTask paragraph\nFinal note");
}

#[test]
fn stripped_trailers_do_not_shift_later_quote_coordinates_and_fences_stay_ignored() {
    let s = snapshot(
        vec![
            prompt("p1", "Question"),
            reply(
                "a1",
                "<!-- ledger {\"items\":[{\"id\":\"intro\",\"on\":\"agent\",\"text\":\"Intro\"}]} -->\nTarget paragraph\n```md\n<!-- ledger {\"items\":[{\"id\":\"example\",\"on\":\"agent\",\"text\":\"Example\"}]} -->\n```\n<!-- ledger {\"items\":[{\"id\":\"target\",\"on\":\"working\",\"text\":\"Target\",\"at\":\"Target paragraph\"}]} -->",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][0]["id"], "intro");
    assert!(s["items"][0]["history"][0].get("line").is_none());
    assert_eq!(s["items"][1]["id"], "target");
    assert_eq!(s["items"][1]["history"][0]["line"], 0);
    assert_eq!(s["items"][1]["history"][0]["lineId"], "a1");
    assert_eq!(s["items"].as_array().unwrap().len(), 2);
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

#[test]
fn provenance_records_and_derives_item_relations() {
    let s = snapshot(
        vec![
            prompt("p1", "Create parent"),
            reply(
                "a1",
                "<!-- ledger {\"items\":[{\"id\":\"parent\",\"on\":\"agent\",\"text\":\"Parent\"}]} -->",
            ),
            prompt("p2", "Split work"),
            reply(
                "a2",
                "<!-- ledger {\"items\":[{\"id\":\"child\",\"on\":\"user\",\"text\":\"Follow-up\",\"from\":\"parent\",\"rel\":\"followup\"},{\"id\":\"piece\",\"on\":\"agent\",\"text\":\"Split piece\",\"from\":\"parent\"}]} -->",
            ),
            prompt("p3", "Absorb child"),
            reply(
                "a3",
                "<!-- ledger {\"items\":[{\"id\":\"child\",\"on\":\"dropped\",\"text\":\"Merged\",\"into\":\"parent\"}]} -->",
            ),
        ],
        "",
    );

    let parent = &s["items"][0];
    let child = &s["items"][1];
    let piece = &s["items"][2];
    assert_eq!(child["history"][0]["from"], "parent");
    assert_eq!(child["history"][0]["rel"], "followup");
    assert_eq!(child["history"][1]["into"], "parent");
    assert_eq!(
        parent["children"],
        json!([
            {"id":"child","rel":"followup","n":2},
            {"id":"piece","rel":"split","n":2}
        ])
    );
    assert_eq!(
        child["parents"],
        json!([{"id":"parent","rel":"followup","n":2}])
    );
    assert_eq!(
        piece["parents"],
        json!([{"id":"parent","rel":"split","n":2}])
    );
    assert_eq!(child["into"], "parent");
    assert_eq!(parent["absorbed"], json!([{"id":"child","n":3}]));
    assert!(
        s["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
}

#[test]
fn relation_targets_resolve_forward_across_trailers_and_turns() {
    let s = snapshot(
        vec![
            prompt("p1", "Forward references"),
            reply(
                "a1",
                "<!-- ledger {\"items\":[{\"id\":\"inferred-drop\",\"on\":\"dropped\",\"text\":\"Merged into absorber\"},{\"id\":\"explicit-drop\",\"on\":\"done\",\"text\":\"Merged\",\"into\":\"absorber\"},{\"id\":\"child\",\"on\":\"agent\",\"text\":\"Child\",\"from\":\"future-parent\"},{\"id\":\"orphan\",\"on\":\"agent\",\"text\":\"Orphan\",\"from\":\"rooot\"},{\"id\":\"absorber\",\"on\":\"agent\",\"text\":\"Absorber\"},{\"id\":\"root\",\"on\":\"agent\",\"text\":\"Root\"}]} -->",
            ),
            prompt("p2", "Create forward target"),
            reply(
                "a2",
                "<!-- ledger {\"items\":[{\"id\":\"future-parent\",\"on\":\"agent\",\"text\":\"Future parent\"}]} -->",
            ),
        ],
        "",
    );

    let items = s["items"].as_array().unwrap();
    let inferred_drop = items
        .iter()
        .find(|item| item["id"] == "inferred-drop")
        .unwrap();
    let explicit_drop = items
        .iter()
        .find(|item| item["id"] == "explicit-drop")
        .unwrap();
    let child = items.iter().find(|item| item["id"] == "child").unwrap();
    let absorber = items.iter().find(|item| item["id"] == "absorber").unwrap();
    let future_parent = items
        .iter()
        .find(|item| item["id"] == "future-parent")
        .unwrap();
    assert_eq!(inferred_drop["history"][0]["into"], "absorber");
    assert_eq!(inferred_drop["history"][0]["derived"], true);
    assert_eq!(inferred_drop["into"], "absorber");
    assert_eq!(explicit_drop["history"][0]["into"], "absorber");
    assert_eq!(child["history"][0]["from"], "future-parent");
    assert_eq!(
        child["parents"],
        json!([{"id":"future-parent","rel":"split","n":1}])
    );
    assert_eq!(
        future_parent["children"],
        json!([{"id":"child","rel":"split","n":1}])
    );
    assert_eq!(
        absorber["absorbed"],
        json!([
            {"id":"inferred-drop","n":1},
            {"id":"explicit-drop","n":1}
        ])
    );

    let unknown: Vec<_> = s["anomalies"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|anomaly| anomaly["kind"] == "unknown-relation")
        .collect();
    assert_eq!(unknown.len(), 1, "{}", s["anomalies"]);
    assert_eq!(unknown[0]["id"], "orphan");
    assert!(
        unknown[0]["detail"]
            .as_str()
            .unwrap()
            .contains("Did you mean root?")
    );
}

#[test]
fn misplaced_unknown_and_self_relations_are_ignored_with_diagnostics() {
    let s = snapshot(
        vec![
            prompt("p1", "Relations"),
            reply(
                "a1",
                "<!-- ledger {\"items\":[{\"id\":\"root\",\"on\":\"agent\",\"text\":\"Root\"}]} -->",
            ),
            prompt("p2", "Invalid relations"),
            reply(
                "a2",
                "<!-- ledger {\"items\":[{\"id\":\"root\",\"on\":\"working\",\"from\":\"root\",\"into\":\"root\"},{\"id\":\"orphan\",\"on\":\"agent\",\"text\":\"Orphan\",\"from\":\"rooot\"},{\"id\":\"self-parent\",\"on\":\"agent\",\"text\":\"Self\",\"from\":\"self-parent\"},{\"id\":\"self-into\",\"on\":\"dropped\",\"text\":\"Self-close\",\"into\":\"self-into\"}]} -->",
            ),
        ],
        "",
    );

    let anomalies = s["anomalies"].as_array().unwrap();
    assert_eq!(
        anomalies
            .iter()
            .filter(|a| a["kind"] == "misplaced-relation")
            .count(),
        2
    );
    assert_eq!(
        anomalies
            .iter()
            .filter(|a| a["kind"] == "unknown-relation")
            .count(),
        1
    );
    assert!(
        anomalies
            .iter()
            .any(|a| a["detail"].as_str().unwrap().contains("Did you mean root?"))
    );
    assert_eq!(
        anomalies
            .iter()
            .filter(|a| a["kind"] == "self-relation")
            .count(),
        2
    );
    for item in s["items"].as_array().unwrap() {
        assert!(item.get("parents").is_none());
        assert!(item.get("into").is_none());
    }
    assert!(s["items"][0]["history"][1].get("from").is_none());
    assert!(s["items"][0]["history"][1].get("into").is_none());
}

#[test]
fn merged_into_text_backfills_only_existing_relation_targets() {
    let s = snapshot(
        vec![
            prompt("p1", "Create items"),
            reply(
                "a1",
                "<!-- ledger {\"items\":[{\"id\":\"root\",\"on\":\"agent\",\"text\":\"Root\"},{\"id\":\"merged\",\"on\":\"agent\",\"text\":\"Merged task\"},{\"id\":\"other\",\"on\":\"agent\",\"text\":\"Other task\"}]} -->",
            ),
            prompt("p2", "Close items"),
            reply(
                "a2",
                "<!-- ledger {\"items\":[{\"id\":\"merged\",\"on\":\"dropped\",\"text\":\"mErGeD iNtO ROOT as duplicate\"},{\"id\":\"other\",\"on\":\"done\",\"text\":\"Merged elsewhere\"}]} -->",
            ),
        ],
        "",
    );
    assert_eq!(s["items"][1]["history"][1]["into"], "root");
    assert_eq!(s["items"][1]["history"][1]["derived"], true);
    assert_eq!(s["items"][1]["into"], "root");
    assert_eq!(s["items"][0]["absorbed"], json!([{"id":"merged","n":2}]));
    assert!(s["items"][2].get("into").is_none());
    assert!(
        s["anomalies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["kind"] == "unanchored-raise")
    );
}
