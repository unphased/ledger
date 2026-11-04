use crate::Row;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn first_entry(source: &str) -> Option<Value> {
    source
        .lines()
        .find(|line| !line.trim().is_empty())
        .and_then(|line| serde_json::from_str(line).ok())
}

/// Whether this JSONL starts with Pi's session header.
pub fn is_session(source: &str) -> bool {
    first_entry(source).is_some_and(|entry| entry["type"] == "session")
}

/// Return the session ID from a Pi header, when present.
pub fn session_id(source: &str) -> Option<String> {
    let header = first_entry(source)?;
    (header["type"] == "session")
        .then(|| header["id"].as_str().map(str::to_owned))
        .flatten()
}

fn entry_id(value: &Value) -> Option<&str> {
    value["id"].as_str()
}

/// Convert only entries on the path from the final entry to its root. Pi's
/// `/tree` branches remain in the JSONL, so insertion order alone is not replay
/// order; the last entry is the active leaf.
pub(crate) fn rows(source: &str) -> Vec<Row> {
    let entries: Vec<Value> = source
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .filter(|entry: &Value| entry["type"] != "session" && entry_id(entry).is_some())
        .collect();
    let by_id: HashMap<&str, usize> = entries
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| Some((entry_id(entry)?, index)))
        .collect();
    let mut path = Vec::new();
    let mut seen = HashSet::new();
    let mut current = entries.len().checked_sub(1);
    while let Some(index) = current {
        let entry = &entries[index];
        let Some(id) = entry_id(entry) else {
            break;
        };
        if !seen.insert(id) {
            break;
        }
        path.push(index);
        current = entry["parentId"]
            .as_str()
            .and_then(|parent| by_id.get(parent).copied());
    }
    path.reverse();

    path.into_iter()
        .flat_map(|index| rows_for_entry(&entries[index]))
        .collect()
}

fn rows_for_entry(entry: &Value) -> Vec<Row> {
    let is_assistant = entry["type"] == "message" && entry["message"]["role"] == "assistant";
    let blocks = entry["message"]["content"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let tool_calls = if is_assistant {
        blocks
            .iter()
            .filter(|block| matches!(block["type"].as_str(), Some("toolCall" | "tool_use")))
            .count()
    } else {
        0
    };
    let calls_before = blocks
        .iter()
        .position(|block| block["type"] == "text")
        .map(|first_text| {
            blocks[..first_text]
                .iter()
                .filter(|block| matches!(block["type"].as_str(), Some("toolCall" | "tool_use")))
                .count()
        })
        .unwrap_or(tool_calls);
    match row(entry) {
        Some(row @ Row::Assistant { .. }) => {
            let mut rows = Vec::with_capacity(3);
            if calls_before > 0 {
                rows.push(Row::ToolCalls(calls_before));
            }
            rows.push(row);
            if tool_calls > calls_before {
                rows.push(Row::ToolCalls(tool_calls - calls_before));
            }
            rows
        }
        Some(row) => vec![row],
        None if tool_calls > 0 => vec![Row::ToolCalls(tool_calls)],
        None => vec![],
    }
}

fn row(entry: &Value) -> Option<Row> {
    let id = entry_id(entry)?.to_owned();
    let timestamp = entry["timestamp"].as_str().map(str::to_owned);
    match entry["type"].as_str()? {
        "message" => {
            let message = &entry["message"];
            let role = message["role"].as_str()?;
            let (full, attachment) = content_text(&message["content"]);
            match role {
                "user" if !full.trim().is_empty() || attachment => {
                    let full = if full.trim().is_empty() {
                        "[attachment]".to_owned()
                    } else {
                        full
                    };
                    Some(Row::Prompt {
                        id,
                        prompt_id: None,
                        timestamp,
                        text: first_chars(&full, 300),
                        full,
                        trigger: "you",
                    })
                }
                "assistant" if !full.is_empty() => {
                    let ledger = candidates(&full);
                    Some(Row::Assistant {
                        id,
                        timestamp,
                        text: last_chars(&full, 1500),
                        full,
                        ledger,
                    })
                }
                _ => None,
            }
        }
        "compaction" => {
            let mut compact = json!({"trigger":"auto"});
            if let Some(tokens) = entry.get("tokensBefore").filter(|value| value.is_number()) {
                compact["preTokens"] = tokens.clone();
            }
            for key in ["preTokens", "postTokens"] {
                if let Some(value) = entry.get(key).filter(|value| value.is_number()) {
                    compact[key] = value.clone();
                }
            }
            Some(Row::Compact(compact))
        }
        "session_info" => entry["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(|title| Row::Title {
                title: title.to_owned(),
                custom: true,
            }),
        _ => None,
    }
}

fn content_text(content: &Value) -> (String, bool) {
    if let Some(text) = content.as_str() {
        return (text.to_owned(), false);
    }
    let mut text = String::new();
    let mut attachment = false;
    if let Some(blocks) = content.as_array() {
        for block in blocks {
            if block["type"] == "text" {
                if let Some(value) = block["text"].as_str() {
                    text.push_str(value);
                }
            } else if matches!(block["type"].as_str(), Some("image" | "document")) {
                attachment = true;
            }
        }
    }
    (text, attachment)
}

fn candidates(text: &str) -> Option<String> {
    let mut fenced = false;
    let mut lines = Vec::new();
    for line in text.split('\n') {
        let line = line.trim();
        if line.starts_with("```") {
            fenced = !fenced;
        } else if !fenced && line.starts_with("<!-- ledger ") && line.ends_with(" -->") {
            lines.push(line);
        }
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn first_chars(text: &str, count: usize) -> String {
    text.chars().take(count).collect()
}

fn last_chars(text: &str, count: usize) -> String {
    let start = text
        .char_indices()
        .rev()
        .nth(count.saturating_sub(1))
        .map(|(index, _)| index)
        .unwrap_or(0);
    text[start..].to_owned()
}
