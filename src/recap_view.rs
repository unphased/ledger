//! Recap items grounded in a portable ledger snapshot, never in model-written text.

use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// An item's current replayed text and state (`user`, `agent`, `working`, `done`, or `dropped`).
#[derive(Debug, Serialize)]
pub struct RecapItem {
    pub id: String,
    pub text: String,
    /// Closed items retain `done` versus `dropped` here.
    pub state: String,
}

/// Selected items grouped by real state, with counts of eligible items not displayed.
#[derive(Debug, Serialize)]
pub struct RecapItems {
    pub waiting: Vec<RecapItem>,
    pub open: Vec<RecapItem>,
    pub closed: Vec<RecapItem>,
    pub more_waiting: usize,
    pub more_open: usize,
    pub more_closed: usize,
    /// Normalized, unique unknown or ineligible IDs, in selection order.
    pub invalid: Vec<String>,
    pub fallback: bool,
}

impl RecapItems {
    /// A compact plain-text block with no trailing newline.
    pub fn render_text(&self) -> String {
        let mut lines = Vec::new();
        for (title, items, more) in [
            ("Waiting on you:", &self.waiting, self.more_waiting),
            ("Open:", &self.open, self.more_open),
            ("Recently closed:", &self.closed, self.more_closed),
        ] {
            lines.push(title.to_owned());
            if items.is_empty() {
                lines.push("- none".to_owned());
            }
            for item in items {
                let suffix = match item.state.as_str() {
                    "done" => " [done]",
                    "dropped" => " [dropped]",
                    _ => "",
                };
                lines.push(format!("- {}: {}{suffix}", item.id, item.text));
            }
            if more > 0 {
                lines.push(format!("- +{more} more"));
            }
        }
        lines.join("\n")
    }
}

/// Project a portable snapshot into recap sections in the model's selection order.
///
/// IDs are whitespace-normalized, not case-folded, and duplicates are ignored.
/// Closed items are eligible only when their latest done/dropped event's exchange
/// is strictly greater than `closed_after`; `None` excludes all closed items.
/// Empty/all-invalid selections fall back to the latest touched 3 waiting, 5 open,
/// and 5 closed items. Recency uses `(exchange, turn)`, with snapshot order breaking
/// ties and an absent legacy turn treated as zero. History alone is sufficient;
/// optional pane projections (`events`, `turns`) are not required.
pub fn recap_items(snapshot: &Value, selected: &[String], closed_after: Option<u64>) -> RecapItems {
    let mut seen = HashSet::new();
    let selected: Vec<String> = selected
        .iter()
        .map(|id| id.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|id| seen.insert(id.clone()))
        .collect();
    let ranks: HashMap<&str, usize> = selected
        .iter()
        .enumerate()
        .map(|(rank, id)| (id.as_str(), rank))
        .collect();
    let mut sections = [Vec::new(), Vec::new(), Vec::new()];
    for item in snapshot["items"].as_array().into_iter().flatten() {
        let (Some(id), Some(text), Some(state)) = (
            item["id"].as_str(),
            item["text"].as_str(),
            item["on"].as_str(),
        ) else {
            continue;
        };
        let history = item["history"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let section = match state {
            "user" => 0,
            "agent" | "working" => 1,
            "done" | "dropped" => {
                let closing_n = history.iter().rev().find_map(|event| {
                    matches!(event["on"].as_str(), Some("done" | "dropped"))
                        .then(|| event["n"].as_u64())
                        .flatten()
                });
                if !closed_after
                    .zip(closing_n)
                    .is_some_and(|(cutoff, n)| n > cutoff)
                {
                    continue;
                }
                2
            }
            _ => continue,
        };
        let recency = history
            .iter()
            .map(|event| {
                (
                    event["n"].as_u64().unwrap_or(0),
                    event["k"].as_u64().unwrap_or(0),
                )
            })
            .max()
            .unwrap_or_else(|| {
                (
                    item["changedN"]
                        .as_u64()
                        .or(item["n"].as_u64())
                        .unwrap_or(0),
                    0,
                )
            });
        sections[section].push((
            RecapItem {
                id: id.to_owned(),
                text: text.to_owned(),
                state: state.to_owned(),
            },
            recency,
        ));
    }
    let eligible: HashSet<&str> = sections
        .iter()
        .flatten()
        .map(|(item, _)| item.id.as_str())
        .collect();
    let invalid: Vec<String> = selected
        .iter()
        .filter(|id| !eligible.contains(id.as_str()))
        .cloned()
        .collect();
    let fallback = invalid.len() == selected.len();
    let mut more = [0; 3];
    for (i, section) in sections.iter_mut().enumerate() {
        let total = section.len();
        if fallback {
            section.sort_by_key(|(_, recency)| std::cmp::Reverse(*recency));
            section.truncate([3, 5, 5][i]);
        } else {
            section.retain(|(item, _)| ranks.contains_key(item.id.as_str()));
            section.sort_by_key(|(item, _)| ranks[item.id.as_str()]);
        }
        more[i] = total - section.len();
    }
    let [waiting, open, closed] =
        sections.map(|section| section.into_iter().map(|(item, _)| item).collect());
    RecapItems {
        waiting,
        open,
        closed,
        more_waiting: more[0],
        more_open: more[1],
        more_closed: more[2],
        invalid,
        fallback,
    }
}
