use agent_ledger::recap_view::{RecapItem, recap_items};
use serde_json::{Value, json};
use std::{fs, path::Path};

fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join(name);
    agent_ledger::snapshot(
        &fs::read_to_string(path.join("transcript.jsonl")).unwrap(),
        &fs::read_to_string(path.join("log.jsonl")).unwrap_or_default(),
        "transcript",
        "transcript.jsonl",
    )
}

fn selected(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

fn ids(items: &[RecapItem]) -> Vec<&str> {
    items.iter().map(|item| item.id.as_str()).collect()
}

#[test]
fn selection_uses_real_states_current_text_order_and_unique_whitespace_normalized_ids() {
    let s = fixture("kitchen-sink");
    // The caller cannot misfile build as open: the snapshot alone determines its section.
    let view = recap_items(
        &s,
        &selected(&[" legacy\n", "build", "legacy", "choice"]),
        Some(1),
    );
    assert!(!view.fallback);
    assert_eq!(ids(&view.waiting), ["build"]);
    assert_eq!(view.waiting[0].text, "Approve build");
    assert_eq!(view.waiting[0].state, "user");
    assert_eq!(ids(&view.open), ["legacy"]);
    assert_eq!(view.open[0].state, "agent");
    assert_eq!(ids(&view.closed), ["choice"]);
    assert_eq!(view.closed[0].state, "done");
    assert_eq!(
        (view.more_waiting, view.more_open, view.more_closed),
        (0, 0, 0)
    );
    assert!(view.invalid.is_empty());

    let view = recap_items(
        &fixture("working-transitions"),
        &selected(&["job", "task"]),
        None,
    );
    assert_eq!(ids(&view.open), ["job", "task"]);
    assert!(view.open.iter().all(|item| item.state == "working"));
}

#[test]
fn invalid_ids_are_ordered_deduplicated_and_case_sensitive_and_unselected_are_counted() {
    let view = recap_items(
        &fixture("kitchen-sink"),
        &selected(&["missing", " build ", "LEGACY", "missing", "choice", "other"]),
        None,
    );
    assert_eq!(view.invalid, ["missing", "LEGACY", "choice", "other"]);
    assert!(!view.fallback);
    assert_eq!(ids(&view.waiting), ["build"]);
    assert!(view.open.is_empty());
    assert!(view.closed.is_empty());
    assert_eq!(
        (view.more_waiting, view.more_open, view.more_closed),
        (0, 1, 0)
    );
}

#[test]
fn closing_exchange_is_strict_and_closed_items_keep_done_or_dropped() {
    let s = fixture("state-transitions");
    let view = recap_items(&s, &selected(&["gamma", "beta", "alpha"]), Some(2));
    assert_eq!(ids(&view.closed), ["gamma", "alpha"]);
    assert_eq!(view.closed[0].state, "dropped");
    assert_eq!(view.closed[1].state, "done");
    assert_eq!(view.invalid, ["beta"]);
    assert_eq!(view.more_closed, 0);
    let view = recap_items(&s, &selected(&["alpha"]), Some(3));
    assert_eq!(view.more_closed, 1);
    let view = recap_items(&s, &selected(&["gamma"]), Some(4));
    assert!(view.fallback);
    assert_eq!(ids(&view.closed), ["alpha"]);
    assert_eq!(view.invalid, ["gamma"]);
    assert!(recap_items(&s, &[], None).closed.is_empty());
}

// Build a real replay (including notification turns), rather than hand-authoring snapshot fields.
fn replay(exchanges: Vec<Vec<Value>>) -> Value {
    let mut rows = Vec::new();
    for (n, turns) in exchanges.into_iter().enumerate() {
        for (k, items) in turns.into_iter().enumerate() {
            let prompt = if k == 0 {
                "Question"
            } else {
                "<task-notification>Ready</task-notification>"
            };
            rows.push(json!({"type":"user","uuid":format!("p{n}-{k}"),"message":{"role":"user","content":prompt}}));
            // Legacy trailers express text-only touches via updates, not items.
            let (items, updates): (Vec<_>, Vec<_>) = items
                .as_array()
                .unwrap()
                .iter()
                .cloned()
                .partition(|item| item.get("on").is_some());
            rows.push(json!({"type":"assistant","uuid":format!("a{n}-{k}"),"message":{"role":"assistant","content":[{"type":"text","text":format!("Reply\n<!-- ledger {} -->", json!({"items":items,"updates":updates}))}]}}));
        }
    }
    let transcript = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    agent_ledger::snapshot(&transcript, "", "test", "test.jsonl")
}

#[test]
fn fallback_limits_each_section_and_orders_by_latest_exchange_then_turn() {
    let mut items = Vec::new();
    for (prefix, state) in [("wait", "user"), ("open", "agent"), ("closed", "done")] {
        for i in 0..7 {
            items.push(json!({"id":format!("{prefix}-{i}"),"on":state,"text":format!("Item {i}")}));
        }
    }
    let s = replay(vec![
        vec![json!(items)],
        vec![
            json!([
                {"id":"wait-1","text":"Touched first"},
                {"id":"open-1","text":"Touched first"},
                {"id":"closed-1","text":"Touched first"}
            ]),
            json!([
                {"id":"wait-0","text":"Touched last"},
                {"id":"open-0","text":"Touched last"},
                {"id":"closed-0","text":"Touched last"}
            ]),
        ],
    ]);
    assert_eq!(s["items"][0]["history"][1]["k"], 2);
    for selection in [vec![], selected(&["unknown"])] {
        let view = recap_items(&s, &selection, Some(0));
        assert!(view.fallback);
        assert_eq!(ids(&view.waiting), ["wait-0", "wait-1", "wait-2"]);
        assert_eq!(
            ids(&view.open),
            ["open-0", "open-1", "open-2", "open-3", "open-4"]
        );
        assert_eq!(
            ids(&view.closed),
            ["closed-0", "closed-1", "closed-2", "closed-3", "closed-4"]
        );
        assert_eq!(
            (view.more_waiting, view.more_open, view.more_closed),
            (4, 2, 2)
        );
        assert_eq!(view.invalid, selection);
    }
    let view = recap_items(&s, &selected(&["wait-6", "wait-2"]), Some(0));
    assert_eq!(ids(&view.waiting), ["wait-6", "wait-2"]);
    assert_eq!(
        (view.more_waiting, view.more_open, view.more_closed),
        (5, 7, 7)
    );
    // Editing a closed item's text is a touch, not a new closing event.
    let view = recap_items(&s, &selected(&["closed-0", "wait-0"]), Some(1));
    assert_eq!(view.invalid, ["closed-0"]);
    assert!(view.closed.is_empty());
    assert_eq!(view.more_closed, 0);
}

#[test]
fn rendering_and_serialization_use_compact_real_fixture_items() {
    let view = recap_items(
        &fixture("state-transitions"),
        &selected(&["alpha", "gamma"]),
        Some(0),
    );
    assert_eq!(
        view.render_text(),
        "Waiting on you:\n- none\nOpen:\n- none\nRecently closed:\n- alpha: Waiting on final choice [done]\n- gamma: Gamma declined [dropped]\n- +1 more"
    );
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(
        json["closed"][1],
        json!({"id":"gamma","text":"Gamma declined","state":"dropped"})
    );
    assert_eq!(json["more_closed"], 1);
    assert_eq!(json["fallback"], false);

    let view = recap_items(&fixture("kitchen-sink"), &selected(&["build"]), None);
    assert_eq!(
        view.render_text(),
        "Waiting on you:\n- build: Approve build\nOpen:\n- none\n- +1 more\nRecently closed:\n- none"
    );
}

#[test]
fn empty_snapshot_has_empty_fallback_sections() {
    let s = agent_ledger::snapshot("", "", "empty", "empty.jsonl");
    let view = recap_items(&s, &[], Some(0));
    assert!(view.fallback);
    assert_eq!(
        view.render_text(),
        "Waiting on you:\n- none\nOpen:\n- none\nRecently closed:\n- none"
    );
}
