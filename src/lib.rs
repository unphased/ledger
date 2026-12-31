pub mod pi;
pub mod recap_view;
pub mod tree;
mod v3;

use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};

/// Maximum exchanges between agent title changes before a title-churn warning.
const TITLE_CHURN_WINDOW: usize = 20;

#[derive(Clone, Debug, Default, Serialize)]
struct Event {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    k: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    on: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    into: Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    derived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<usize>,
    #[serde(rename = "lineId", skip_serializing_if = "Option::is_none")]
    line_id: Option<String>,
    #[serde(skip)]
    at: Option<String>,
    /// How the line was set: placed, quoted or corrected (display only).
    #[serde(skip)]
    anchor: Option<&'static str>,
    #[serde(skip)]
    anchor_by: Option<String>,
    /// The authored anchor, kept while a correction overrides it.
    #[serde(skip)]
    original: Option<Original>,
    #[serde(skip)]
    v3_raise: Option<bool>,
    #[serde(skip)]
    span: Option<(usize, usize, usize, usize)>,
}

type Original = (Option<usize>, Option<String>, Option<&'static str>);

#[derive(Clone, Debug)]
enum AnchorHow {
    At(String),
    Line(usize),
    Clear,
}

/// An anchor correction from a trailer `anchors` entry or a log record, applied after replay.
struct PendingAnchor {
    point: (usize, usize),
    from_log: bool,
    by: String,
    id: String,
    n: Option<usize>,
    k: Option<usize>,
    how: AnchorHow,
}

#[derive(Clone, Debug, Default)]
struct Annotation {
    gist: Option<String>,
    thread: Option<String>,
    title: Option<String>,
    items: Vec<Event>,
    diagnostics: Vec<Diagnostic>,
    anchors: Vec<(String, Option<usize>, Option<usize>, AnchorHow)>,
}

impl Annotation {
    fn merge(&mut self, other: Self) {
        for (key, first, next) in [
            ("gist", &self.gist, &other.gist),
            ("thread", &self.thread, &other.thread),
        ] {
            if first.is_some()
                && let Some(next) = next
            {
                self.diagnostics.push(Diagnostic {
                    kind: "duplicate-field".into(),
                    id: None,
                    detail: if key == "gist" {
                        format!("Duplicate {key:?} value {next:?} ignored; the first value wins within a turn. Omit {key:?} until the next turn.")
                    } else {
                        format!("Duplicate {key:?} value {next:?} ignored; the first value wins within an exchange. Omit {key:?} in the next trailer unless starting a new exchange.")
                    },
                });
            }
        }
        if self.gist.is_none() {
            self.gist = other.gist;
        }
        if self.thread.is_none() {
            self.thread = other.thread;
        }
        if other.title.is_some() {
            self.title = other.title;
        }
        self.items.extend(other.items);
        self.diagnostics.extend(other.diagnostics);
        self.anchors.extend(other.anchors);
    }
}

#[derive(Clone, Debug)]
struct Diagnostic {
    kind: String,
    id: Option<String>,
    detail: String,
}

#[derive(Clone, Debug, Serialize)]
struct Anomaly {
    n: usize,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    detail: String,
}

#[derive(Debug)]
pub(crate) enum Row {
    Prompt {
        id: String,
        prompt_id: Option<String>,
        timestamp: Option<String>,
        text: String,
        full: String,
        trigger: &'static str,
    },
    Assistant {
        id: String,
        timestamp: Option<String>,
        text: String,
        full: String,
        ledger: Option<String>,
    },
    ToolCalls(usize),
    Input(Input),
    Image(ImageRef),
    Skill(SkillLoad),
    Compact(Value),
    Title {
        title: String,
        custom: bool,
    },
}

/// Where a picture sits in the transcript: its line, then block indexes down to the image block.
/// `you` for images in a prompt, `reply` for images the agent read in a tool result.
#[derive(Clone, Debug)]
pub struct ImageRef {
    pub line: usize,
    pub path: Vec<usize>,
    pub role: &'static str,
    pub at: Option<String>,
    pub tool: Option<String>,
    pub input: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Input {
    uuid: String,
    kind: &'static str,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ts: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct SkillLoad {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<String>,
}

/// The `<summary>` of a task notification, on one line.
fn task_summary(prompt: &str) -> Option<String> {
    let (_, rest) = prompt.split_once("<summary>")?;
    let (summary, _) = rest.split_once("</summary>")?;
    let summary = summary.split_whitespace().collect::<Vec<_>>().join(" ");
    (!summary.is_empty()).then_some(summary)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    k: usize,
    trigger: &'static str,
    start_id: String,
    final_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_ts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    final_ts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gist: Option<String>,
    /// What woke a notification turn, in the harness's words.
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    final_last: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    inputs: Vec<Input>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skills: Vec<SkillLoad>,
    #[serde(skip)]
    prompt: String,
    #[serde(skip)]
    reply: String,
    #[serde(skip)]
    images: Vec<ImageRef>,
    #[serde(skip)]
    reply_blocks: Vec<ReplyBlock>,
    /// Stripped reply lines with their message ids: the coordinates anchors use.
    #[serde(skip)]
    visible: Vec<(String, String)>,
}

#[derive(Debug)]
struct ReplyBlock {
    at: Option<String>,
    id: String,
    text: String,
    tools_before: usize,
}

#[derive(Debug)]
struct Exchange {
    n: usize,
    prompt_id: String,
    label: String,
    turns: Vec<Turn>,
    thread: String,
    thread_amend_by: Option<String>,
    thread_pinned: bool,
    annotation: Annotation,
    anomalies: Vec<Anomaly>,
    pending: bool,
    interrupted: bool,
}

// Pending exchanges borrow thread labels (and their pins) from adjacent exchanges.
fn project_threads<'a, T: Copy>(
    exchanges: &'a [Exchange],
    initial: T,
    get: impl Fn(&'a Exchange) -> T,
) -> Vec<T> {
    let mut values = Vec::with_capacity(exchanges.len());
    for exchange in exchanges {
        let value = if exchange.pending && !exchange.interrupted {
            values.last().copied().unwrap_or(initial)
        } else {
            get(exchange)
        };
        values.push(value);
    }
    for i in (0..exchanges.len().saturating_sub(1)).rev() {
        if exchanges[i].pending && exchanges[i].interrupted {
            values[i] = values[i + 1];
        }
    }
    values
}

#[derive(Serialize)]
struct Change {
    n: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    k: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    on: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    into: Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    derived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<usize>,
    #[serde(rename = "lineId", skip_serializing_if = "Option::is_none")]
    line_id: Option<String>,
    /// Only `corrected` is exposed here; placed and quoted show on the timeline events.
    #[serde(skip_serializing_if = "Option::is_none")]
    anchor: Option<&'static str>,
    #[serde(rename = "anchorBy", skip_serializing_if = "Option::is_none")]
    anchor_by: Option<String>,
    #[serde(skip)]
    anchor_kind: Option<&'static str>,
}

#[derive(Clone, Debug, Serialize)]
struct ItemParent {
    id: String,
    rel: String,
    n: usize,
}

#[derive(Clone, Debug, Serialize)]
struct ItemChild {
    id: String,
    rel: String,
    n: usize,
}

#[derive(Clone, Debug, Serialize)]
struct ItemAbsorbed {
    id: String,
    n: usize,
}

enum PendingRelation {
    From {
        exchange: usize,
        source: usize,
        target: String,
        rel: String,
        n: usize,
    },
    Into {
        exchange: usize,
        source: usize,
        target: String,
        n: usize,
    },
}

#[derive(Serialize)]
struct Item {
    id: String,
    on: String,
    text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    parents: Vec<ItemParent>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<ItemChild>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    absorbed: Vec<ItemAbsorbed>,
    #[serde(skip_serializing_if = "Option::is_none")]
    into: Option<String>,
    n: usize,
    #[serde(rename = "changedN")]
    changed_n: usize,
    history: Vec<Change>,
    // The legacy pane resets the raising exchange on reopen; the snapshot keeps
    // the original raise and complete history instead.
    #[serde(skip)]
    raised_n: usize,
    #[serde(skip)]
    closed_n: usize,
}

/// Frontend compatibility level. Bump when a frontend starts relying on new snapshot fields or
/// CLI behaviour; frontends declare the minimum they need and show `make install` when behind.
pub const API_LEVEL: u64 = 4;

#[derive(Clone, Debug, Serialize)]
pub struct Parent {
    pub id: String,
    pub transcript: String,
}

#[derive(Clone, Copy)]
pub enum ExchangePart {
    Prompt,
    Reply,
}

pub struct ThreadTarget<'a> {
    pub at: Value,
    pub prior: Option<(&'a str, &'a str)>,
    pub pinned: bool,
}

/// One replay, shared by the snapshot and the three CLI views.
pub struct Ledger {
    harness: &'static str,
    title: Option<String>,
    exchanges: Vec<Exchange>,
    items: Vec<Item>,
    open: Vec<usize>,
    closed: Vec<usize>,
    compactions: Vec<Value>,
    titles: Vec<Value>,
    amends: Vec<Value>,
    tree_events: Vec<Value>,
    /// Applied anchor corrections in application order, for receipts.
    anchor_corrections: Vec<Value>,
    /// Side-log records that matched no exchange or turn: ignored, and reported (n 0, session-wide).
    orphan_anomalies: Vec<Anomaly>,
    parents: Vec<Parent>,
    lineage_ids: Vec<String>,
    earlier_exchanges: usize,
}

fn string(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn state(text: &str) -> bool {
    matches!(text, "agent" | "working" | "user" | "done" | "dropped")
}

fn is_false(value: &bool) -> bool {
    !value
}

fn timeline_change(kind: &str, on: Option<&str>, text: Option<&str>, event: &Change) -> Value {
    let mut change = json!({"kind":kind});
    if let Some(on) = on {
        change["on"] = json!(on);
    }
    if let Some(text) = text {
        change["text"] = json!(text);
    }
    match kind {
        "raised" => {
            if let Some(from) = &event.from {
                change["from"] = json!(from);
            }
            if let Some(into) = &event.into {
                change["into"] = json!(into);
            }
            if let Some(rel) = &event.rel {
                change["rel"] = json!(rel);
            }
        }
        "state" | "into" => {
            if let Some(into) = &event.into {
                change["into"] = json!(into);
            }
        }
        "from" => {
            if let Some(from) = &event.from {
                change["from"] = json!(from);
            }
            if let Some(rel) = &event.rel {
                change["rel"] = json!(rel);
            }
        }
        _ => {}
    }
    change
}

type EffectiveChange = (
    usize,
    usize,
    Vec<Value>,
    Option<usize>,
    Option<String>,
    Option<(&'static str, Option<String>)>,
);

/// Effective item timeline changes, using the pane's state/text comparison semantics.
fn effective_item_changes(item: &Item) -> Vec<EffectiveChange> {
    let (mut on, mut text) = (None, None);
    let mut visible_index = 0;
    let mut result = Vec::new();
    for event in &item.history {
        let changed_on = event.on.as_deref().filter(|value| Some(*value) != on);
        let changed_text = event.text.as_deref().filter(|value| Some(*value) != text);
        if let Some(value) = event.on.as_deref() {
            on = Some(value);
        }
        if let Some(value) = event.text.as_deref() {
            text = Some(value);
        }
        if visible_index != 0
            && changed_on.is_none()
            && changed_text.is_none()
            && event.from.is_none()
            && event.into.is_none()
            && event.line.is_none()
        {
            continue;
        }

        let changes = if visible_index == 0 {
            vec![timeline_change("raised", changed_on, changed_text, event)]
        } else {
            let mut changes = Vec::new();
            if changed_on.is_some() {
                changes.push(timeline_change("state", changed_on, None, event));
            }
            if changed_text.is_some() {
                changes.push(timeline_change("text", None, changed_text, event));
            }
            if changed_on.is_none() && event.from.is_some() {
                changes.push(timeline_change("from", None, None, event));
            }
            if changed_on.is_none() && event.into.is_some() {
                changes.push(timeline_change("into", None, None, event));
            }
            changes
        };
        result.push((
            event.n,
            event.k.unwrap_or(1),
            changes,
            event.line,
            event.line_id.clone(),
            event
                .anchor_kind
                .map(|kind| (kind, event.anchor_by.clone())),
        ));
        visible_index += 1;
    }
    result
}

fn item_projections(
    item: &Item,
    turn_items: &mut HashMap<(usize, usize), Vec<Value>>,
    item_trailers: &mut HashSet<(usize, usize)>,
) -> (Vec<Value>, Vec<String>) {
    let mut touched_turns = BTreeSet::new();
    for event in &item.history {
        touched_turns.insert((event.n, event.k.unwrap_or(1)));
        if let Some(k) = event.k {
            item_trailers.insert((event.n, k));
        }
    }
    let turns = touched_turns
        .into_iter()
        .map(|(n, k)| format!("{n}:{k}"))
        .collect();

    type Grouped = (Vec<Value>, Option<(usize, Option<String>)>, Option<Value>);
    let mut grouped: BTreeMap<(usize, usize), Grouped> = BTreeMap::new();
    for (n, k, changes, line, line_id, anchor) in effective_item_changes(item) {
        if !changes.is_empty() {
            let kind = changes
                .iter()
                .find(|change| change["kind"] == "raised")
                .or_else(|| changes.iter().find(|change| change["kind"] == "state"))
                .or_else(|| changes.iter().find(|change| change["kind"] == "text"))
                .or_else(|| changes.iter().find(|change| change["kind"] == "from"))
                .or_else(|| changes.first());
            let mut entry = json!({
                "id":item.id,
                "kind":kind.map(|change| change["kind"].clone()).unwrap_or(json!("text"))
            });
            if let Some(on) = kind.and_then(|change| change.get("on")) {
                entry["on"] = on.clone();
            }
            turn_items.entry((n, k)).or_default().push(entry);
        }
        let entry = grouped.entry((n, k)).or_default();
        entry.0.extend(changes);
        if let Some(line) = line {
            entry.1 = Some((line, line_id));
            entry.2 = anchor.map(|(kind, by)| match by {
                Some(by) => json!({"anchor":kind,"anchorBy":by}),
                None => json!({"anchor":kind}),
            });
        }
    }
    let events = grouped
        .into_iter()
        .map(|((n, k), (changes, anchor, kind))| {
            let mut event = json!({"n":n,"k":k,"changes":changes});
            if let Some((line, line_id)) = anchor {
                event["line"] = json!(line);
                if let Some(line_id) = line_id {
                    event["lineId"] = json!(line_id);
                }
                for (key, value) in kind.iter().filter_map(Value::as_object).flatten() {
                    event[key] = value.clone();
                }
            }
            event
        })
        .collect();
    (events, turns)
}

fn provenance_projection(items: &[Value]) -> (Value, Vec<Anomaly>) {
    let indices: HashMap<String, usize> = items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| item["id"].as_str().map(|id| (id.to_owned(), index)))
        .collect();
    let mut parents: Vec<Option<(usize, Option<String>, usize, bool)>> = vec![None; items.len()];
    for (child, item) in items.iter().enumerate() {
        let id = item["id"].as_str().unwrap_or_default();
        if let Some(target) = item["into"].as_str()
            && let Some(&parent) = indices.get(target)
        {
            let n = array(&items[parent], "absorbed")
                .iter()
                .find(|relation| relation["id"] == id)
                .and_then(|relation| relation["n"].as_u64())
                .unwrap_or_else(|| item["changedN"].as_u64().unwrap_or(0))
                as usize;
            parents[child] = Some((parent, None, n, true));
            continue;
        }
        if let Some(relation) = array(item, "parents").first()
            && let Some(parent_id) = relation["id"].as_str()
            && let Some(&parent) = indices.get(parent_id)
        {
            parents[child] = Some((
                parent,
                Some(relation["rel"].as_str().unwrap_or("split").to_owned()),
                relation["n"].as_u64().unwrap_or(0) as usize,
                false,
            ));
        }
    }

    // Break cycles before choosing roots so cycle components keep raising order.
    let mut state = vec![0; items.len()];
    let mut positions = vec![usize::MAX; items.len()];
    let mut order: Vec<_> = (0..items.len()).collect();
    order.sort_by_key(|&index| (items[index]["n"].as_u64(), index));
    let mut anomalies = Vec::new();
    for start in order {
        if state[start] != 0 {
            continue;
        }
        let mut path = Vec::new();
        let mut current = Some(start);
        while let Some(index) = current {
            match state[index] {
                0 => {
                    state[index] = 1;
                    positions[index] = path.len();
                    path.push(index);
                    current = parents[index].as_ref().map(|edge| edge.0);
                }
                1 => {
                    let cut = path[positions[index]..]
                        .iter()
                        .copied()
                        .min_by_key(|&member| (items[member]["n"].as_u64(), member))
                        .unwrap();
                    let (parent, _, n, _) = parents[cut].take().unwrap();
                    let id = items[cut]["id"].as_str().unwrap_or_default();
                    let parent_id = items[parent]["id"].as_str().unwrap_or_default();
                    anomalies.push(Anomaly {
                        n,
                        kind: "provenance-cycle".into(),
                        id: Some(id.to_owned()),
                        detail: format!(
                            "Skipping cyclic provenance edge from {parent_id:?} to {id:?}."
                        ),
                    });
                    break;
                }
                _ => break,
            }
        }
        for index in path {
            state[index] = 2;
            positions[index] = usize::MAX;
        }
    }

    // Absorbed items are closed leaves; detach relations that would add children to one.
    let mut absorbed_items: Vec<_> = parents
        .iter()
        .map(|edge| edge.as_ref().is_some_and(|edge| edge.3))
        .collect();
    for child in 0..parents.len() {
        if let Some(parent) = parents[child].as_ref().map(|edge| edge.0)
            && absorbed_items[parent]
        {
            parents[child] = None;
        }
    }
    absorbed_items = parents
        .iter()
        .map(|edge| edge.as_ref().is_some_and(|edge| edge.3))
        .collect();
    let mut children: Vec<Vec<(usize, String, usize)>> = vec![Vec::new(); items.len()];
    let mut absorbed: Vec<Vec<(usize, usize)>> = vec![Vec::new(); items.len()];
    let mut has_parent = vec![false; items.len()];
    for (child, edge) in parents.iter().enumerate() {
        if let Some((parent, rel, n, is_absorbed)) = edge {
            has_parent[child] = true;
            if *is_absorbed {
                absorbed[*parent].push((child, *n));
            } else {
                children[*parent].push((
                    child,
                    rel.clone().unwrap_or_else(|| "split".to_owned()),
                    *n,
                ));
            }
        }
    }
    for edges in &mut children {
        edges.sort_by(|(left, left_rel, _), (right, right_rel, _)| {
            let relation_rank = |rel: &str| match rel {
                "split" => 0,
                "followup" => 1,
                _ => 2,
            };
            relation_rank(left_rel)
                .cmp(&relation_rank(right_rel))
                .then_with(|| items[*left]["n"].as_u64().cmp(&items[*right]["n"].as_u64()))
                .then_with(|| left.cmp(right))
        });
    }
    for edges in &mut absorbed {
        edges.sort_by_key(|(child, _)| (items[*child]["n"].as_u64(), *child));
    }

    fn visit(
        index: usize,
        parent: Option<&str>,
        rel: Option<&str>,
        depth: usize,
        items: &[Value],
        children: &[Vec<(usize, String, usize)>],
        absorbed: &[Vec<(usize, usize)>],
        absorbed_items: &[bool],
        visited: &mut [bool],
        active: &mut [bool],
        rows: &mut Vec<Value>,
        anomalies: &mut Vec<Anomaly>,
    ) -> (usize, usize, usize, usize, usize) {
        visited[index] = true;
        active[index] = true;
        let item = &items[index];
        let id = item["id"].as_str().unwrap_or_default().to_owned();
        let on = item["on"].as_str().unwrap_or_default();
        let raised = item["n"].as_u64().unwrap_or(0) as usize;
        let last_active = item["changedN"].as_u64().unwrap_or(raised as u64) as usize;
        let (mut open, mut working, mut waiting, mut closed) =
            if absorbed_items[index] || matches!(on, "done" | "dropped") {
                (0, 0, 0, 1)
            } else {
                match on {
                    "agent" => (1, 0, 0, 0),
                    "working" => (0, 1, 0, 0),
                    "user" => (0, 0, 1, 0),
                    _ => (0, 0, 0, 0),
                }
            };
        let mut subtree_last_active = last_active;
        let row_index = rows.len();
        rows.push(json!({
            "id":id,
            "parent":parent,
            "rel":rel,
            "depth":depth,
            "children":[],
            "absorbed":[],
            "size":array(item, "events").len(),
            "rollup":{"open":open,"working":working,"waiting":waiting,"closed":closed,"lastActive":last_active}
        }));
        let mut child_ids = Vec::new();
        let mut absorbed_ids = Vec::new();

        if !absorbed_items[index] {
            for (child, child_rel, n) in &children[index] {
                if active[*child] {
                    let child_id = items[*child]["id"].as_str().unwrap_or_default();
                    anomalies.push(Anomaly {
                        n: *n,
                        kind: "provenance-cycle".into(),
                        id: Some(child_id.to_owned()),
                        detail: format!(
                            "Skipping cyclic provenance edge from {id:?} to {child_id:?}."
                        ),
                    });
                    continue;
                }
                if visited[*child] {
                    continue;
                }
                child_ids.push(items[*child]["id"].clone());
                let counts = visit(
                    *child,
                    Some(&id),
                    Some(child_rel),
                    depth + 1,
                    items,
                    children,
                    absorbed,
                    absorbed_items,
                    visited,
                    active,
                    rows,
                    anomalies,
                );
                open += counts.0;
                working += counts.1;
                waiting += counts.2;
                closed += counts.3;
                subtree_last_active = subtree_last_active.max(counts.4);
            }
            for (child, n) in &absorbed[index] {
                if active[*child] {
                    let child_id = items[*child]["id"].as_str().unwrap_or_default();
                    anomalies.push(Anomaly {
                        n: *n,
                        kind: "provenance-cycle".into(),
                        id: Some(child_id.to_owned()),
                        detail: format!(
                            "Skipping cyclic provenance edge from {id:?} to {child_id:?}."
                        ),
                    });
                    continue;
                }
                if visited[*child] {
                    continue;
                }
                absorbed_ids.push(items[*child]["id"].clone());
                let counts = visit(
                    *child,
                    Some(&id),
                    None,
                    depth + 1,
                    items,
                    children,
                    absorbed,
                    absorbed_items,
                    visited,
                    active,
                    rows,
                    anomalies,
                );
                open += counts.0;
                working += counts.1;
                waiting += counts.2;
                closed += counts.3;
                subtree_last_active = subtree_last_active.max(counts.4);
            }
        }
        active[index] = false;
        rows[row_index]["children"] = json!(child_ids);
        rows[row_index]["absorbed"] = json!(absorbed_ids);
        rows[row_index]["rollup"] = json!({
            "open":open,
            "working":working,
            "waiting":waiting,
            "closed":closed,
            "lastActive":subtree_last_active
        });
        (open, working, waiting, closed, subtree_last_active)
    }

    let mut roots: Vec<_> = (0..items.len())
        .filter(|&index| !has_parent[index])
        .collect();
    roots.sort_by_key(|&index| (items[index]["n"].as_u64(), index));
    let mut visited = vec![false; items.len()];
    let mut active = vec![false; items.len()];
    let mut rows = Vec::with_capacity(items.len());
    for index in roots.into_iter().chain(0..items.len()) {
        if !visited[index] {
            visit(
                index,
                None,
                None,
                0,
                items,
                &children,
                &absorbed,
                &absorbed_items,
                &mut visited,
                &mut active,
                &mut rows,
                &mut anomalies,
            );
        }
    }
    (json!(rows), anomalies)
}

fn markdown_fence(line: &str) -> Option<(char, usize)> {
    let spaces = line.bytes().take_while(|byte| *byte == b' ').count();
    if spaces > 3 {
        return None;
    }
    let rest = &line[spaces..];
    let marker = rest.chars().next()?;
    if marker != '`' && marker != '~' {
        return None;
    }
    let length = rest.chars().take_while(|&ch| ch == marker).count();
    (length >= 3).then_some((marker, length))
}

fn markdown_table_separator(line: &str) -> bool {
    let cells: Vec<_> = line
        .trim()
        .trim_start_matches('|')
        .trim_end_matches('|')
        .split('|')
        .map(str::trim)
        .collect();
    cells.len() > 1
        && cells.iter().all(|cell| {
            let cell = cell.trim_matches(':');
            cell.len() >= 3 && cell.bytes().all(|byte| byte == b'-')
        })
}

fn markdown_indent(line: &str) -> usize {
    line.bytes()
        .take_while(|byte| matches!(byte, b' ' | b'\t'))
        .map(|byte| if byte == b'\t' { 4 } else { 1 })
        .sum()
}

fn markdown_list_indent(line: &str) -> Option<usize> {
    let text = line.trim_start_matches([' ', '\t']);
    let rest = if text.starts_with(['-', '*', '+']) {
        &text[1..]
    } else {
        let digits = text.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || !text[digits..].starts_with(['.', ')']) {
            return None;
        }
        &text[digits + 1..]
    };
    (rest.is_empty() || rest.starts_with([' ', '\t'])).then(|| markdown_indent(line))
}

fn anchor_block(lines: &[&str], line: usize) -> (usize, usize) {
    if line >= lines.len() {
        return (0, lines.len().saturating_sub(1));
    }
    let (mut start, mut marker, mut length) = (None, None, 0);
    for index in 0..=line {
        let Some((found, found_length)) = markdown_fence(lines[index]) else {
            continue;
        };
        if marker.is_none() {
            start = Some(index);
            marker = Some(found);
            length = found_length;
        } else if marker == Some(found) && found_length >= length {
            if index == line {
                return (start.unwrap(), index);
            }
            marker = None;
            start = None;
        }
    }
    if let (Some(start), Some(marker)) = (start, marker) {
        let end = (start + 1..lines.len())
            .find(|&index| {
                markdown_fence(lines[index])
                    .is_some_and(|(found, found_length)| found == marker && found_length >= length)
                    && lines[index]
                        .trim_start()
                        .chars()
                        .skip_while(|&ch| ch == marker)
                        .all(char::is_whitespace)
            })
            .unwrap_or(lines.len().saturating_sub(1));
        return (start, end);
    }
    let is_pipe = |value: &str| value.contains('|') && !value.trim().is_empty();
    if is_pipe(lines[line]) {
        let mut first = line;
        let mut last = line;
        while first > 0 && is_pipe(lines[first - 1]) {
            first -= 1;
        }
        while last + 1 < lines.len() && is_pipe(lines[last + 1]) {
            last += 1;
        }
        if last > first && (first..=last).any(|index| markdown_table_separator(lines[index])) {
            return if markdown_table_separator(lines[line]) {
                (first, last)
            } else {
                (line, line)
            };
        }
    }
    let mut item = markdown_list_indent(lines[line]).map(|indent| (line, indent));
    if item.is_none() && !lines[line].trim().is_empty() {
        let mut indent = markdown_indent(lines[line]);
        for index in (0..line).rev() {
            if indent == 0 || lines[index].trim().is_empty() {
                break;
            }
            if let Some(parent_indent) = markdown_list_indent(lines[index]) {
                if parent_indent < indent {
                    item = Some((index, parent_indent));
                    break;
                }
            }
            indent = indent.min(markdown_indent(lines[index]));
        }
    }
    if let Some((first, indent)) = item {
        let last = (first + 1..lines.len())
            .find(|&index| {
                lines[index].trim().is_empty() || markdown_indent(lines[index]) <= indent
            })
            .unwrap_or(lines.len())
            - 1;
        return (first, last);
    }
    let mut first = line;
    let mut last = line;
    while first > 0 && !lines[first - 1].trim().is_empty() {
        first -= 1;
    }
    while last + 1 < lines.len() && !lines[last + 1].trim().is_empty() {
        last += 1;
    }
    (first, last)
}

const GUESS_THRESHOLD: f64 = 1.1;
const GUESS_STOP_WORDS: &[&str] = &[
    "about", "after", "again", "against", "also", "although", "always", "among", "and", "any",
    "because", "been", "before", "being", "between", "both", "but", "can", "could", "did", "does",
    "doing", "down", "during", "each", "few", "for", "from", "further", "had", "has", "have",
    "having", "here", "how", "into", "its", "just", "less", "like", "many", "may", "might", "more",
    "most", "much", "must", "near", "need", "not", "off", "often", "once", "only", "other", "our",
    "out", "over", "own", "same", "should", "since", "some", "such", "than", "that", "the",
    "their", "them", "then", "there", "these", "they", "this", "those", "through", "too", "under",
    "until", "upon", "very", "was", "were", "what", "when", "where", "which", "while", "who",
    "whose", "why", "will", "with", "would", "you", "your",
];

fn words(text: &str) -> Vec<String> {
    text.split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

fn item_distinctive_words(texts: impl Iterator<Item = String>) -> HashSet<String> {
    texts
        .flat_map(|text| words(&text))
        .filter(|word| word.chars().count() >= 4 && !GUESS_STOP_WORDS.contains(&word.as_str()))
        .collect()
}

fn contains_item_id(block: &str, id: &str) -> bool {
    let block_lower = block.to_lowercase();
    let id_lower = id.to_lowercase();
    if block_lower.contains(&id_lower) {
        return true;
    }
    let id_words = words(&id_lower.replace('-', " "));
    let block_words = words(&block_lower);
    !id_words.is_empty()
        && block_words
            .windows(id_words.len())
            .any(|candidate| candidate == id_words)
}

fn guess_score(block: &str, id: &str, distinctive: &HashSet<String>) -> f64 {
    let block_words = words(block);
    let block_word_set: HashSet<_> = block_words.iter().map(String::as_str).collect();
    let matched = distinctive
        .iter()
        .filter(|word| block_word_set.contains(word.as_str()))
        .count();
    let id_bonus = if contains_item_id(block, id) { 10 } else { 0 };
    (id_bonus + matched) as f64 / (block.split_whitespace().count().max(1) as f64).sqrt()
}

fn is_amend_record(value: &Value) -> bool {
    value["kind"] == "amend"
        && ((value["v"] == 2 && matches!(value["by"].as_str(), Some("you" | "agent")))
            || (value["v"] == 3
                && matches!(value["by"].as_str(), Some("you" | "agent" | "model"))
                && value
                    .get("thread")
                    .is_some_and(|thread| thread.is_string() || thread.is_null())))
}

fn amendment_exchange_index(value: &Value, prompt_ids: &[String]) -> Option<usize> {
    point_exchange_index(&value["at"], prompt_ids)
}

/// A side-log record whose point names no exchange or turn of this transcript.
fn orphan_anomaly(kind: &str, at: &Value, id: Option<&str>) -> Anomaly {
    let n = at["n"].as_u64().map_or("?".to_owned(), |n| n.to_string());
    let k = at["k"].as_u64().map_or("?".to_owned(), |k| k.to_string());
    let prompt = at["promptId"]
        .as_str()
        .map(|p| format!(" (promptId {p})"))
        .unwrap_or_default();
    Anomaly {
        n: 0,
        kind: "orphan-record".into(),
        id: id.map(str::to_owned),
        detail: format!(
            "Side-log {kind} record at #{n}·{k}{prompt} matches no exchange or turn; ignored."
        ),
    }
}

fn point_exchange_index(at: &Value, prompt_ids: &[String]) -> Option<usize> {
    if let Some(prompt_id) = at["promptId"].as_str()
        && let Some(index) = prompt_ids.iter().position(|id| id == prompt_id)
    {
        return Some(index);
    }
    at["n"]
        .as_u64()?
        .checked_sub(1)
        .and_then(|n| usize::try_from(n).ok())
        .filter(|index| *index < prompt_ids.len())
}

fn is_open(on: &str) -> bool {
    matches!(on, "agent" | "working" | "user")
}

fn edit_distance(a: &str, b: &str) -> usize {
    let b: Vec<_> = b.chars().collect();
    let mut row: Vec<_> = (0..=b.len()).collect();
    for (i, a) in a.chars().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, &b) in b.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = (above + 1)
                .min(row[j] + 1)
                .min(diagonal + usize::from(a != b));
            diagonal = above;
        }
    }
    row[b.len()]
}

fn nearest_item_id<'a>(
    id: &str,
    items: &'a [Item],
    open_only: bool,
    exclude: Option<&str>,
) -> Option<&'a str> {
    items
        .iter()
        .filter(|item| !open_only || is_open(&item.on))
        .filter(|item| Some(item.id.as_str()) != exclude)
        .map(|item| (item.id.as_str(), edit_distance(id, &item.id)))
        .filter(|(_, distance)| *distance <= 3)
        .min_by_key(|(_, distance)| *distance)
        .map(|(id, _)| id)
}

fn merged_into(text: &str) -> Option<String> {
    const PREFIX: &str = "merged into ";
    if !text.get(..PREFIX.len())?.eq_ignore_ascii_case(PREFIX) {
        return None;
    }
    let rest = &text[PREFIX.len()..];
    let length = rest
        .bytes()
        .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        .count();
    if length == 0 {
        return None;
    }
    let id = &rest[..length];
    let last_word = id
        .as_bytes()
        .last()
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_');
    let next_word = rest[length..]
        .chars()
        .next()
        .is_some_and(|character| character.is_ascii_alphanumeric() || character == '_');
    (last_word != next_word).then(|| id.to_ascii_lowercase())
}

fn parse_anchor_entry(
    entry: &Value,
) -> Result<(String, Option<usize>, Option<usize>, AnchorHow), String> {
    let id = string(entry, "id")
        .filter(|id| !id.is_empty())
        .ok_or("Anchor entry has no item id.")?;
    let number = |key: &str| -> Result<Option<usize>, String> {
        match entry.get(key) {
            None => Ok(None),
            Some(value) => value
                .as_u64()
                .filter(|n| *n > 0)
                .map(|n| Some(n as usize))
                .ok_or_else(|| format!("Anchor for item {id:?} has an invalid {key}.")),
        }
    };
    let (n, k) = (number("n")?, number("k")?);
    let how = if entry.get("clear") == Some(&json!(true)) {
        AnchorHow::Clear
    } else if let Some(at) = entry.get("at").and_then(Value::as_str) {
        AnchorHow::At(at.to_owned())
    } else if let Some(line) = entry.get("line").and_then(Value::as_u64) {
        AnchorHow::Line(line as usize)
    } else {
        return Err(format!(
            "Anchor for item {id:?} needs at, line or clear:true."
        ));
    };
    Ok((id, n, k, how))
}

// Trailer validation is advisory: do not change annotation/replay, or validate log metadata.
fn trailer_diagnostics(value: &Value) -> Vec<Diagnostic> {
    const TOP: &[&str] = &[
        "gist", "thread", "title", "items", "anchors", "asks", "updates",
    ];
    const ITEM: &[&str] = &["id", "on", "text", "from", "rel", "into", "at", "status"];
    fn fields(value: &Value, known: &[&str], id: Option<String>, out: &mut Vec<Diagnostic>) {
        let Some(object) = value.as_object() else {
            return;
        };
        for (key, value) in object {
            let (kind, detail) = if !known.contains(&key.as_str()) {
                let suggestion = known
                    .iter()
                    .map(|candidate| (*candidate, edit_distance(key, candidate)))
                    .filter(|(_, distance)| *distance <= 2)
                    .min_by_key(|(_, distance)| *distance)
                    .map(|(candidate, _)| format!("; did you mean {candidate:?}?"))
                    .unwrap_or_else(|| "; use only documented keys in the next trailer.".into());
                (
                    "unknown-key",
                    format!("Unknown key {key:?} ignored{suggestion}"),
                )
            } else {
                let array = matches!(key.as_str(), "items" | "anchors" | "asks" | "updates");
                if (array && !value.is_array()) || (!array && !value.is_string()) {
                    (
                        "wrong-type",
                        format!(
                            "Key {key:?} has value {value}; use {} in the next trailer.",
                            if array { "an array" } else { "a string" }
                        ),
                    )
                } else {
                    continue;
                }
            };
            out.push(Diagnostic {
                kind: kind.into(),
                id: id.clone(),
                detail,
            });
        }
    }
    fn length(
        key: &str,
        value: &Value,
        limit: usize,
        id: Option<String>,
        out: &mut Vec<Diagnostic>,
    ) {
        if let Some(text) = value.get(key).and_then(Value::as_str)
            && text.split_whitespace().count() > limit
        {
            out.push(Diagnostic {
                kind: "too-long".into(), id,
                detail: format!("Key {key:?} value {text:?} exceeds {limit} words; shorten it to at most {limit} words in the next trailer (accepted unchanged)."),
            });
        }
    }
    let mut diagnostics = vec![];
    fields(value, TOP, None, &mut diagnostics);
    length("gist", value, 20, None, &mut diagnostics);
    length("title", value, 6, None, &mut diagnostics);
    for key in ["items", "asks", "updates"] {
        for entry in array(value, key) {
            let id = string(entry, "id");
            if !entry.is_object() {
                diagnostics.push(Diagnostic {
                    kind: "wrong-type".into(),
                    id: None,
                    detail: format!(
                        "Key {key:?} contains {entry}; use item objects in the next trailer."
                    ),
                });
                continue;
            }
            fields(entry, ITEM, id.clone(), &mut diagnostics);
            length("text", entry, 10, id.clone(), &mut diagnostics);
            if let Some(id) = id {
                let kebab = id.split('-').all(|part| {
                    !part.is_empty()
                        && part
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                });
                if !kebab {
                    diagnostics.push(Diagnostic {
                        kind: "bad-id".into(), id: Some(id.clone()),
                        detail: format!("Item id {id:?} is not kebab-case; use lowercase letters/digits separated by single hyphens for new ids in the next trailer (accepted unchanged; keep this id stable)."),
                    });
                }
            }
        }
    }
    diagnostics
}

fn annotation(value: &Value) -> Annotation {
    let mut result = Annotation {
        gist: string(value, "gist"),
        thread: string(value, "thread"),
        title: string(value, "title"),
        items: vec![],
        diagnostics: vec![],
        anchors: vec![],
    };
    for entry in array(value, "anchors") {
        match parse_anchor_entry(entry) {
            Ok(anchor) => result.anchors.push(anchor),
            Err(detail) => result.diagnostics.push(Diagnostic {
                kind: "anchor-not-found".into(),
                id: string(entry, "id"),
                detail,
            }),
        }
    }
    for entry in array(value, "items") {
        let id = string(entry, "id");
        let on_present = entry.get("on").is_some();
        let on = string(entry, "on");
        let label = id
            .as_deref()
            .map(|id| format!("Item {id:?}"))
            .unwrap_or_else(|| "Item with no string id".into());
        if !on_present && entry.get("text").is_none() {
            result.diagnostics.push(Diagnostic {
                kind: "missing-on".into(),
                id: id.clone(),
                detail: format!("{label} has neither an on state nor text."),
            });
        } else if on_present && on.as_deref().is_none_or(|on| !state(on)) {
            let value = entry.get("on").map(Value::to_string).unwrap_or_default();
            result.diagnostics.push(Diagnostic {
                kind: "invalid-on".into(),
                id: id.clone(),
                detail: format!(
                    "{label} has invalid on value {value}; expected agent, working, user, done, or dropped."
                ),
            });
        }
        if let (Some(id), Some(on)) = (id, on)
            && state(&on)
        {
            result.items.push(Event {
                id,
                by: None,
                k: None,
                on: Some(on),
                text: string(entry, "text"),
                from: string(entry, "from"),
                rel: string(entry, "rel"),
                into: string(entry, "into"),
                derived: false,
                line: None,
                line_id: None,
                at: string(entry, "at"),
                anchor: None,
                anchor_by: None,
                original: None,
                v3_raise: None,
                span: None,
            });
        }
    }
    for entry in array(value, "asks") {
        if let (Some(id), Some(text)) = (string(entry, "id"), string(entry, "text")) {
            result.items.push(Event {
                id,
                by: None,
                k: None,
                on: Some("agent".into()),
                text: Some(text),
                from: None,
                rel: None,
                into: None,
                derived: false,
                line: None,
                line_id: None,
                at: None,
                anchor: None,
                anchor_by: None,
                original: None,
                v3_raise: None,
                span: None,
            });
        }
    }
    for entry in array(value, "updates") {
        let Some(id) = string(entry, "id") else {
            continue;
        };
        let status = string(entry, "status");
        let text = string(entry, "text");
        if status.is_none() && text.is_none() {
            continue;
        }
        let on = match status.as_deref() {
            Some("done" | "answered") => Some("done".into()),
            Some("declined" | "superseded") => Some("dropped".into()),
            _ => None,
        };
        result.items.push(Event {
            id,
            by: None,
            k: None,
            on,
            text,
            from: None,
            rel: None,
            into: None,
            derived: false,
            line: None,
            line_id: None,
            at: None,
            anchor: None,
            anchor_by: None,
            original: None,
            v3_raise: None,
            span: None,
        });
    }
    result
}

// JavaScript trim differs from Rust's Unicode whitespace for NEL and BOM.
fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
        '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn trim(text: &str) -> &str {
    text.trim_matches(js_space)
}
fn first_chars(text: &str, n: usize) -> String {
    text.chars().take(n).collect()
}
fn last_chars(text: &str, n: usize) -> String {
    let start = text
        .char_indices()
        .rev()
        .nth(n.saturating_sub(1))
        .map(|(i, _)| i)
        .unwrap_or(0);
    text[start..].to_owned()
}

fn truthy(value: &Value) -> bool {
    // jq's truthiness: only null and false are false.
    !value.is_null() && value != &Value::Bool(false)
}

fn candidates(text: &str) -> String {
    let mut fenced = false;
    let mut lines = vec![];
    for line in text.split('\n') {
        let line = line.trim(); // jq strip_space, before TS receives ledgerText
        if line.starts_with("```") {
            fenced = !fenced;
        } else if !fenced && line.starts_with("<!-- ledger ") && line.ends_with(" -->") {
            lines.push(line);
        }
    }
    lines.join("\n")
}

/// Image blocks of one user message: pasted ones (`you`) and those inside tool results (`reply`).
fn image_refs(line: usize, blocks: &[Value]) -> Vec<ImageRef> {
    let is_image = |block: &Value| block["type"] == "image" && block["source"]["type"] == "base64";
    blocks
        .iter()
        .enumerate()
        .flat_map(|(b, block)| {
            if is_image(block) {
                vec![ImageRef {
                    line,
                    path: vec![b],
                    role: "you",
                    at: None,
                    tool: None,
                    input: None,
                }]
            } else if block["type"] == "tool_result" {
                let inner = block["content"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                inner
                    .iter()
                    .enumerate()
                    .filter(|(_, inner)| is_image(inner))
                    .map(|(c, _)| ImageRef {
                        line,
                        path: vec![b, c],
                        role: "reply",
                        at: None,
                        tool: None,
                        input: None,
                    })
                    .collect()
            } else {
                vec![]
            }
        })
        .collect()
}

fn rows(transcript: &str) -> Vec<Row> {
    let mut result = vec![];
    let mut tools = HashMap::<String, (Option<String>, Option<String>)>::new();
    for (line, raw) in transcript.lines().enumerate() {
        let Ok(v) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        let kind = v["type"].as_str().unwrap_or("");
        if matches!(kind, "custom-title" | "ai-title") {
            let key = if kind == "custom-title" {
                "customTitle"
            } else {
                "aiTitle"
            };
            if let Some(title) = string(&v, key).filter(|s| !s.is_empty()) {
                result.push(Row::Title {
                    title,
                    custom: kind == "custom-title",
                });
            }
            continue;
        }
        let Some(id) = string(&v, "uuid") else {
            continue;
        };
        if kind == "system" && v["subtype"] == "compact_boundary" {
            let meta = &v["compactMetadata"];
            if matches!(meta["trigger"].as_str(), Some("auto" | "manual"))
                && meta["preTokens"].is_number()
                && meta["postTokens"].is_number()
            {
                result.push(Row::Compact(json!({"trigger":meta["trigger"],"preTokens":meta["preTokens"],"postTokens":meta["postTokens"]})));
            }
            continue;
        }
        if truthy(&v["isSidechain"]) {
            continue;
        }
        if kind == "attachment" && v["attachment"]["type"] == "queued_command" {
            let attachment = &v["attachment"];
            if let Some(text) = string(attachment, "prompt") {
                result.push(Row::Input(Input {
                    uuid: id,
                    kind: if attachment["commandMode"] == "prompt"
                        || attachment["origin"]["kind"] == "human"
                    {
                        "you"
                    } else {
                        "notification"
                    },
                    text,
                    ts: string(&v, "timestamp"),
                }));
            }
            continue;
        }
        let message = &v["message"];
        let content = &message["content"];
        let blocks = content.as_array().map(Vec::as_slice).unwrap_or(&[]);
        let texts: Vec<_> = blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect();
        if kind == "user" && message["role"] == "user" {
            let attachment = blocks
                .iter()
                .any(|b| matches!(b["type"].as_str(), Some("image" | "document")));
            let mut images = image_refs(line, blocks);
            if blocks.iter().any(|b| b["type"] == "tool_result") {
                for image in &mut images {
                    if image.role != "reply" {
                        continue;
                    }
                    image.at = string(&v, "timestamp");
                    let tool_id = blocks[image.path[0]]["tool_use_id"].as_str();
                    if let Some((tool, input)) = tool_id.and_then(|id| tools.get(id)) {
                        image.tool = tool.clone();
                        image.input = input.clone();
                    }
                }
                result.extend(images.into_iter().map(Row::Image));
                continue;
            }
            if !content.is_string() && texts.is_empty() && !attachment {
                continue;
            }
            let full = content
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| texts.concat());
            let full = if full.chars().all(char::is_whitespace) {
                "[attachment]".to_owned()
            } else {
                full
            };
            let companion = v["turnCompanion"] == true;
            if companion || (v["isMeta"] == true && full.contains("[Image: source: ")) {
                if let Some(Row::Prompt {
                    full: prompt,
                    prompt_id,
                    ..
                }) = result
                    .iter_mut()
                    .rev()
                    .find(|r| matches!(r, Row::Prompt { .. }))
                    && (companion
                        || prompt_id
                            .as_deref()
                            .is_some_and(|id| v["promptId"].as_str() == Some(id)))
                {
                    // Companions belong to this turn, but only image notes are prompt text.
                    if full.starts_with("[Image") {
                        prompt.push('\n');
                        prompt.push_str(&full);
                    }
                    if let Some(directory) = full
                        .strip_prefix("Base directory for this skill: ")
                        .and_then(|body| body.lines().next())
                        && let Some(name) = Path::new(directory.trim())
                            .file_name()
                            .and_then(|s| s.to_str())
                    {
                        result.push(Row::Skill(SkillLoad {
                            name: name.to_owned(),
                            at: string(&v, "timestamp"),
                        }));
                    }
                    result.extend(images.into_iter().map(Row::Image));
                    continue;
                }
                // An explicit companion without a preceding prompt is not a turn either.
                if companion {
                    continue;
                }
            }
            let ignored = truthy(&v["isMeta"])
                || truthy(&v["isCompactSummary"])
                || [
                    "<task-notification>",
                    "<system-reminder>",
                    "<local-command",
                    "<command-",
                    "<bash-",
                    "[Request interrupted",
                ]
                .iter()
                .any(|prefix| full.starts_with(prefix));
            let trigger = if !ignored {
                "you"
            } else if full.starts_with("<task-notification>")
                || full.contains("[SYSTEM NOTIFICATION")
            {
                "notification"
            } else if full.starts_with("[Request interrupted") {
                "interrupt"
            } else {
                "other"
            };
            tools.clear();
            result.push(Row::Prompt {
                id,
                prompt_id: string(&v, "promptId"),
                timestamp: string(&v, "timestamp"),
                text: first_chars(&full, 300),
                full,
                trigger,
            });
            result.extend(images.into_iter().map(Row::Image));
        } else if kind == "assistant" && message["role"] == "assistant" {
            for block in blocks.iter().filter(|block| block["type"] == "tool_use") {
                if let Some(id) = block["id"].as_str() {
                    let tool = string(block, "name");
                    let input = (tool.as_deref() == Some("Read"))
                        .then(|| block["input"]["file_path"].as_str())
                        .flatten()
                        .and_then(|path| std::path::Path::new(path).file_name())
                        .and_then(|name| name.to_str())
                        .map(str::to_owned);
                    tools.insert(id.to_owned(), (tool, input));
                }
            }
            let tool_calls = blocks
                .iter()
                .filter(|block| block["type"] == "tool_use")
                .count();
            if texts.is_empty() {
                if tool_calls > 0 {
                    result.push(Row::ToolCalls(tool_calls));
                }
                continue;
            }
            let first_text = blocks
                .iter()
                .position(|block| block["type"] == "text")
                .unwrap_or(0);
            let calls_before = blocks[..first_text]
                .iter()
                .filter(|block| block["type"] == "tool_use")
                .count();
            if calls_before > 0 {
                result.push(Row::ToolCalls(calls_before));
            }
            let full = texts.concat();
            let ledger = candidates(&full);
            result.push(Row::Assistant {
                id,
                timestamp: string(&v, "timestamp"),
                text: last_chars(&full, 1500),
                full,
                ledger: if ledger.is_empty() {
                    None
                } else {
                    Some(ledger)
                },
            });
            if tool_calls > calls_before {
                result.push(Row::ToolCalls(tool_calls - calls_before));
            }
        }
    }
    result
}

struct ReplyLine {
    visible: Option<String>,
    stripped: Option<usize>,
    trailer: bool,
}

struct ReplyText {
    raw: Vec<ReplyLine>,
    visible: Vec<(String, String)>,
    positions: HashMap<(String, usize), usize>,
}

impl ReplyText {
    fn new(rows: &[Row]) -> Self {
        let mut raw = vec![];
        let mut visible = vec![];
        let mut positions = HashMap::new();
        let combined = reply_text(rows);
        if combined.contains(['«', '‹', '›']) {
            let scan = v3::scan(&combined);
            visible.extend(
                scan.visible
                    .split('\n')
                    .map(|line| (line.to_owned(), String::new())),
            );
            let mut offset = 0;
            for row in rows {
                let Row::Assistant { id, full, .. } = row else {
                    continue;
                };
                for (local, text) in full.split('\n').enumerate() {
                    let (index, _) = scan.point(offset);
                    visible[index].1 = id.clone();
                    let removed =
                        !text.is_empty() && scan.slice(offset, offset + text.len()).is_empty();
                    let trailer =
                        trim(text).starts_with("<!-- ledger ") && trim(text).ends_with(" -->");
                    positions.insert((id.clone(), local), raw.len());
                    raw.push(ReplyLine {
                        visible: (!removed).then(|| visible[index].0.clone()),
                        stripped: (!removed).then_some(index),
                        trailer,
                    });
                    offset += text.len() + 1;
                }
            }
            return Self {
                raw,
                visible,
                positions,
            };
        }
        for row in rows {
            let Row::Assistant { id, full, .. } = row else {
                continue;
            };
            let mut fenced = false;
            for (local, text) in full.split('\n').enumerate() {
                let clean = trim(text);
                let trailer = if clean.starts_with("```") {
                    fenced = !fenced;
                    false
                } else {
                    !fenced && clean.starts_with("<!-- ledger ") && clean.ends_with(" -->")
                };
                let stripped = if clean.starts_with("<!-- ledger ")
                    && clean.ends_with(" -->")
                    && !clean.contains(['\r', '\u{2028}', '\u{2029}'])
                {
                    None
                } else {
                    Some(strip_ledger_trailer(text))
                };
                let index = stripped.as_ref().map(|line| {
                    let index = visible.len();
                    visible.push((line.clone(), id.clone()));
                    index
                });
                positions.insert((id.clone(), local), raw.len());
                raw.push(ReplyLine {
                    visible: stripped,
                    stripped: index,
                    trailer,
                });
            }
        }
        Self {
            raw,
            visible,
            positions,
        }
    }
}

fn normalized_whitespace(text: &str) -> String {
    let plain = text
        .lines()
        .map(|line| {
            let mut line = line.trim_start();
            loop {
                let stripped = line.trim_start_matches(['#', '>']).trim_start();
                let stripped = stripped
                    .strip_prefix("- ")
                    .or_else(|| stripped.strip_prefix("* "))
                    .unwrap_or(stripped);
                let digits = stripped.trim_start_matches(|c: char| c.is_ascii_digit());
                let stripped = if digits.len() < stripped.len() {
                    digits.strip_prefix(". ").unwrap_or(stripped)
                } else {
                    stripped
                };
                if stripped == line {
                    break;
                }
                line = stripped.trim_start();
            }
            line.chars()
                .filter(|c| !matches!(c, '*' | '_' | '`'))
                .map(|c| if c == '|' { ' ' } else { c })
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(" ");
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Resolve a correction to a stripped-reply line; `None` means clear. A quote matches the
/// first line containing it, whitespace collapsed, case preserved (the `at` rule).
fn resolve_anchor(
    visible: &[(String, String)],
    how: &AnchorHow,
) -> Result<Option<(usize, String)>, String> {
    match how {
        AnchorHow::Clear => Ok(None),
        AnchorHow::Line(line) => visible
            .get(*line)
            .map(|(_, id)| Some((*line, id.clone())))
            .ok_or_else(|| format!("line {line} is out of range")),
        AnchorHow::At(at) => {
            let quote = normalized_whitespace(at);
            if quote.is_empty() {
                return Err("empty quote".into());
            }
            visible
                .iter()
                .position(|(text, _)| normalized_whitespace(text).contains(&quote))
                .map(|line| Some((line, visible[line].1.clone())))
                .ok_or_else(|| format!("quote {at:?} was not found in the reply"))
        }
    }
}

fn anchor_event(event: &mut Event, reply: &ReplyText, position: usize) -> Option<Diagnostic> {
    let nonblank = |line: &ReplyLine| {
        !line.trailer
            && line
                .visible
                .as_deref()
                .is_some_and(|text| !trim(text).is_empty())
    };
    // A quote is the author's explicit pick, so a found `at` wins; a mid-reply trailer's
    // position (the last text line above it) is the fallback.
    let quoted = event.at.as_deref().and_then(|at| {
        let quote = normalized_whitespace(at);
        if quote.is_empty() {
            return None;
        }
        reply
            .visible
            .iter()
            .enumerate()
            .find_map(|(line, (text, id))| {
                normalized_whitespace(text)
                    .contains(&quote)
                    .then(|| (line, id.clone()))
            })
    });
    let quoted_found = quoted.is_some();
    let has_later_text = reply.raw[position + 1..].iter().any(|line| nonblank(line));
    let anchor = quoted.or_else(|| {
        if !has_later_text {
            return None;
        }
        reply.raw[..position]
            .iter()
            .rfind(|line| nonblank(line))
            .and_then(|line| {
                line.stripped
                    .map(|index| (index, reply.visible[index].1.clone()))
            })
    });
    if let Some((line, id)) = anchor {
        event.anchor = Some(if event.at.is_some() && quoted_found {
            "quoted"
        } else {
            "placed"
        });
        event.line = Some(line);
        event.line_id = Some(id);
        return None;
    }
    event.at.as_ref().map(|quote| Diagnostic {
        kind: "anchor-not-found".into(),
        id: Some(event.id.clone()),
        detail: format!(
            "Item {:?} anchor quote {:?} was not found in the reply.",
            event.id, quote
        ),
    })
}

fn trailer(
    rows: &[Row],
    full_text_only: bool,
    reply: Option<&ReplyText>,
) -> (Option<Annotation>, Vec<Diagnostic>) {
    let mut merged = Annotation::default();
    let mut diagnostics = vec![];
    let mut found = false;
    let combined = reply_text(rows);
    let inline = v3::scan(&combined);
    diagnostics.extend(inline.diagnostics.iter().cloned());
    let mut row_offset = 0;
    for row in rows {
        let Row::Assistant {
            id,
            text,
            full,
            ledger,
            ..
        } = row
        else {
            continue;
        };
        // Diagnose wrappers from full text, never from a clipped fenced example.
        if !full_text_only {
            let mut fence: Option<(u8, usize)> = None;
            let mut code_span = None;
            let mut offset = 0;
            for source_line in full.split_inclusive('\n') {
                let line_offset = offset;
                offset += source_line.len();
                let line = trim(source_line);
                if line.is_empty() {
                    code_span = None;
                }
                let marker = line.as_bytes().first().copied().unwrap_or_default();
                let run = line.bytes().take_while(|b| *b == marker).count();
                if code_span.is_none() && matches!(marker, b'`' | b'~') && run >= 3 {
                    match fence {
                        None if marker != b'`' || !line[run..].contains('`') => {
                            fence = Some((marker, run));
                            continue;
                        }
                        Some((open, count))
                            if marker == open && run >= count && line[run..].trim().is_empty() =>
                        {
                            fence = None;
                            continue;
                        }
                        _ => {}
                    }
                }
                if fence.is_some() {
                    continue;
                }
                if code_span.is_none()
                    && let Some(comment) = line.strip_prefix("<!--")
                {
                    let word = comment.trim_start().split_whitespace().next().unwrap_or("");
                    if word.to_ascii_lowercase().starts_with("ledger")
                        && !(line.starts_with("<!-- ledger ") && line.ends_with(" -->"))
                    {
                        diagnostics.push(Diagnostic {
                            kind: "near-miss-trailer".into(), id: None,
                            detail: format!("Unrecognised ledger trailer {line:?}; use the exact wrapper <!-- ledger {{…}} --> on its own line in the next trailer."),
                        });
                    }
                    // Backticks inside HTML comments are not Markdown code spans.
                    continue;
                }
                let mut bytes = source_line.bytes().enumerate().peekable();
                while let Some((start, byte)) = bytes.next() {
                    if byte != b'`' {
                        continue;
                    }
                    let mut count = 1;
                    while bytes.peek().is_some_and(|(_, b)| *b == b'`') {
                        bytes.next();
                        count += 1;
                    }
                    if code_span == Some(count) {
                        code_span = None;
                    } else if code_span.is_none()
                        && full[line_offset + start + count..]
                            .split('\n')
                            .enumerate()
                            .take_while(|(i, line)| *i == 0 || !line.trim().is_empty())
                            .any(|(_, line)| {
                                line.split(|c| c != '`').any(|ticks| ticks.len() == count)
                            })
                    {
                        code_span = Some(count);
                    }
                }
            }
        }
        let mut fenced = false;
        // Keep the clipped fallback for legacy exchange aggregation, but a
        // turn's own gist/validity must not mistake a clipped fenced example
        // for an outside-fence trailer.
        let source = if ledger.is_some() {
            full.as_str()
        } else if full_text_only {
            ""
        } else {
            text.as_str()
        };
        let row_start = row_offset;
        row_offset += full.len() + 1;
        let mut ordered = vec![];
        for marker in inline
            .markers
            .iter()
            .filter(|marker| marker.offset >= row_start && marker.offset < row_start + full.len())
        {
            found = true;
            if let Some(value) = &marker.value {
                let mut parsed = annotation(value);
                parsed.diagnostics.extend(trailer_diagnostics(value));
                for event in &mut parsed.items {
                    event.v3_raise = marker.raise;
                    if let Some(reply) = reply {
                        let (line, _) = inline.point(marker.offset);
                        event.line = Some(line);
                        event.line_id = Some(id.clone());
                        event.anchor = Some("placed");
                        if let Some((start, end)) = marker.span {
                            let (start, col) = inline.point(start);
                            let (end, col_end) = inline.point(end);
                            event.line = Some(end);
                            event.span = Some((start, end, col, col_end));
                        }
                        if event.at.is_some() {
                            let local = full[..marker.offset - row_start]
                                .bytes()
                                .filter(|b| *b == b'\n')
                                .count();
                            if let Some(position) = reply.positions.get(&(id.clone(), local)) {
                                event.span = None;
                                if let Some(d) = anchor_event(event, reply, *position) {
                                    parsed.diagnostics.push(d);
                                }
                            }
                        }
                    }
                }
                ordered.push((marker.offset, parsed));
            }
        }
        let mut source_offset = 0;
        for (local, source_line) in source.split('\n').enumerate() {
            let offset = source_offset;
            source_offset += source_line.len() + 1;
            let line = trim(source_line);
            if line.starts_with("```") {
                fenced = !fenced;
                continue;
            }
            if fenced {
                continue;
            }
            let Some(body) = line
                .strip_prefix("<!-- ledger ")
                .and_then(|s| s.strip_suffix(" -->"))
            else {
                continue;
            };
            let value = match serde_json::from_str::<Value>(body) {
                Ok(value) => value,
                Err(error) => {
                    // Only full-text candidates establish that this was outside
                    // fences; the legacy clipped fallback can lose an opening fence.
                    if ledger.is_some() {
                        diagnostics.push(Diagnostic {
                            kind: "malformed-trailer".into(),
                            id: None,
                            detail: format!("Ledger trailer JSON could not be parsed: {error}"),
                        });
                    }
                    continue;
                }
            };
            if !value.is_object() {
                if ledger.is_some() {
                    diagnostics.push(Diagnostic {
                        kind: "wrong-type".into(),
                        id: None,
                        detail: format!(
                            "Ledger trailer has value {value}; use a JSON object in the next trailer."
                        ),
                    });
                }
                continue;
            }
            found = true;
            let mut parsed = annotation(&value);
            parsed.diagnostics.extend(trailer_diagnostics(&value));
            if let Some(reply) = reply.filter(|_| ledger.is_some())
                && let Some(position) = reply.positions.get(&(id.clone(), local)).copied()
            {
                for event in &mut parsed.items {
                    if let Some(diagnostic) = anchor_event(event, reply, position) {
                        parsed.diagnostics.push(diagnostic);
                    }
                }
            }
            ordered.push((row_start + offset, parsed));
        }
        ordered.sort_by_key(|(offset, _)| *offset);
        for (_, parsed) in ordered {
            merged.merge(parsed);
        }
    }
    (found.then_some(merged), diagnostics)
}

/// What a [`LedgerMarkup`] range holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkupKind {
    /// A v3 `«…»` marker; `state` is the item state it sets, if any.
    Marker { state: Option<String> },
    /// A span's `‹` or `›`.
    Delimiter,
    /// The prose a span anchors (stays visible).
    Passage,
    /// A whole v2 `<!-- ledger … -->` line.
    TrailerLine,
}

/// A raw byte range of ledger markup in a reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerMarkup {
    pub range: std::ops::Range<usize>,
    pub kind: MarkupKind,
}

/// Locate ledger markup in a reply without changing it, for viewers that
/// highlight markers in place. Code and ordinary «quotes» yield nothing.
pub fn ledger_markup(text: &str) -> Vec<LedgerMarkup> {
    v3::scan(text).markup
}

/// Remove ledger trailer lines and inline v3 markup from visible text, leaving
/// ordinary guillemet quotes and examples inside Markdown code untouched.
pub fn strip_ledger_trailer(text: &str) -> String {
    if text.contains(['«', '‹', '›']) {
        return v3::scan(text).visible;
    }
    if !text.contains("<!-- ledger ") {
        return text.to_owned();
    }
    let mut visible = vec![];
    let mut fenced = false;
    for line in text.split('\n') {
        let clean = trim(line);
        if clean.starts_with("```") {
            fenced = !fenced;
            visible.push(line);
            continue;
        }
        if !fenced && clean.starts_with("<!-- ledger ") && clean.ends_with(" -->") {
            continue;
        }
        visible.push(line);
    }
    visible.join("\n")
}

fn final_last(text: &str) -> Option<String> {
    strip_ledger_trailer(text)
        .split('\n')
        .map(trim)
        .rfind(|s| !s.is_empty())
        .map(str::to_owned)
}

fn reply_text(rows: &[Row]) -> String {
    rows.iter()
        .filter_map(|row| match row {
            Row::Assistant { full, .. } => Some(full.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn strip_reply_block(text: &str, fenced: &mut bool) -> String {
    let mut visible = vec![];
    for line in text.split('\n') {
        let clean = trim(line);
        if clean.starts_with("```") {
            *fenced = !*fenced;
            visible.push(line);
        } else if !*fenced && clean.starts_with("<!-- ledger ") && clean.ends_with(" -->") {
            continue;
        } else {
            visible.push(line);
        }
    }
    visible.join("\n")
}

fn reply_blocks(rows: &[Row]) -> Vec<ReplyBlock> {
    let combined = reply_text(rows);
    let scan = combined
        .contains(['«', '‹', '›'])
        .then(|| v3::scan(&combined));
    let mut offset = 0;
    let (mut blocks, mut tools_before, mut fenced) = (vec![], 0, false);
    for row in rows {
        match row {
            Row::ToolCalls(count) => tools_before += count,
            Row::Assistant {
                id,
                full,
                timestamp,
                ..
            } => {
                blocks.push(ReplyBlock {
                    at: timestamp.clone(),
                    id: id.clone(),
                    text: scan.as_ref().map_or_else(
                        || strip_reply_block(full, &mut fenced),
                        |scan| scan.slice(offset, offset + full.len()),
                    ),
                    tools_before: if blocks.is_empty() { 0 } else { tools_before },
                });
                offset += full.len() + 1;
                tools_before = 0;
            }
            _ => {}
        }
    }
    blocks
}

fn filter_ancestor_log(
    log: &str,
    last_ancestor_exchange: usize,
    exchange_numbers: &HashMap<String, usize>,
) -> String {
    log.lines()
        .filter(|line| {
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                return true;
            };
            if tree::is_tree_record(&record)
                || (record["v"] == 2 && matches!(record["kind"].as_str(), Some("anchor" | "amend")))
                || (record["v"] == 3 && is_amend_record(&record))
            {
                // Anchor records spend `at` on the quote; their point is the target.
                let point = if record["kind"] == "anchor" {
                    &record["target"]
                } else {
                    &record["at"]
                };
                if let Some(prompt_id) = point["promptId"].as_str() {
                    return exchange_numbers
                        .get(prompt_id)
                        .is_some_and(|number| *number <= last_ancestor_exchange);
                }
                return point["n"]
                    .as_u64()
                    .is_none_or(|number| number as usize <= last_ancestor_exchange);
            }
            if let Some(prompt_id) = record["prompt_id"].as_str() {
                return exchange_numbers
                    .get(prompt_id)
                    .is_some_and(|number| *number <= last_ancestor_exchange);
            }
            true
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// How an agent can access ledger commands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccessMode {
    Tool,
    Cli,
}

impl AccessMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "tool" => Ok(Self::Tool),
            "cli" => Ok(Self::Cli),
            _ => Err("access must be tool or cli".into()),
        }
    }

    pub fn from_env() -> Result<Option<Self>, String> {
        match std::env::var("AGENT_LEDGER_ACCESS") {
            Ok(value) => Self::parse(&value).map(Some),
            Err(std::env::VarError::NotPresent) => Ok(None),
            Err(_) => Err("access must be tool or cli".into()),
        }
    }

    pub fn instruction(self) -> String {
        // v3 inline markers by default; AGENT_LEDGER_TRAILER=v2 keeps hidden trailers.
        let source = if env::var("AGENT_LEDGER_TRAILER").as_deref() == Ok("v2") {
            include_str!("../claude/INSTRUCTION.md")
        } else {
            include_str!("../claude/INSTRUCTION-v3.md")
        };
        match self {
            Self::Tool => source.to_owned(),
            Self::Cli => source.replace(
                "After a compaction, call the `ledger` tool with action `brief`.",
                "After a compaction, run `agent-ledger brief <transcript>` (a transcript path or session id).",
            ),
        }
    }
}

impl Ledger {
    pub fn access_mode(&self) -> AccessMode {
        AccessMode::from_env()
            .ok()
            .flatten()
            .unwrap_or(if self.harness == "pi" {
                AccessMode::Cli
            } else {
                AccessMode::Tool
            })
    }

    pub fn replay(transcript: &str, log: &str) -> Self {
        let (rows, harness) = if pi::is_session(transcript) {
            (pi::rows(transcript), "pi")
        } else {
            (rows(transcript), "claude")
        };
        Self::replay_rows(rows, log, harness)
    }

    /// Replay a continuation, capping each ancestor log at that transcript's fork.
    /// Logs and UUID sets are ordered oldest-first and describe each source prefix.
    pub fn replay_with_ancestor_logs(
        transcript: &str,
        ancestor_logs: &[String],
        child_log: &str,
        ancestor_uuid_sets: &[HashSet<String>],
    ) -> Self {
        let rows = rows(transcript);
        let mut exchange_number = 0;
        let mut exchange_numbers = HashMap::new();
        for row in &rows {
            if let Row::Prompt {
                id, trigger: "you", ..
            } = row
            {
                exchange_number += 1;
                exchange_numbers.insert(id.clone(), exchange_number);
            }
        }
        let mut included_uuids = HashSet::new();
        let mut last_ancestor_exchange = 0;
        let mut logs = Vec::with_capacity(ancestor_logs.len() + 1);
        for (log, uuids) in ancestor_logs.iter().zip(ancestor_uuid_sets) {
            included_uuids.extend(uuids.iter().cloned());
            let bound = exchange_numbers
                .iter()
                .filter(|(prompt_id, _)| included_uuids.contains(*prompt_id))
                .map(|(_, number)| *number)
                .max()
                .unwrap_or(0);
            last_ancestor_exchange = bound;
            logs.push(filter_ancestor_log(log, bound, &exchange_numbers));
        }
        logs.push(child_log.to_owned());
        let mut ledger = Self::replay_rows(rows, &logs.join("\n"), "claude");
        ledger.earlier_exchanges = last_ancestor_exchange;
        ledger
    }

    fn replay_rows(rows: Vec<Row>, log: &str, harness: &'static str) -> Self {
        let prompt_ids: Vec<_> = rows
            .iter()
            .filter_map(|row| match row {
                Row::Prompt {
                    id, trigger: "you", ..
                } => Some(id.clone()),
                _ => None,
            })
            .collect();
        let mut by_prompt = HashMap::new();
        let mut amends = vec![];
        let mut tree_events = vec![];
        let mut anchor_records = vec![];
        for raw in log.lines() {
            let Ok(value) = serde_json::from_str::<Value>(raw) else {
                continue;
            };
            if is_amend_record(&value) {
                amends.push(value);
            } else if value["v"] == 2 && value["kind"] == "amend" {
                // Historically ignored, even when a legacy prompt_id is present.
            } else if tree::is_tree_record(&value) {
                tree_events.push(value);
            } else if value["v"] == 2 && value["kind"] == "anchor" {
                anchor_records.push(value);
            } else if let Some(id) = string(&value, "prompt_id") {
                by_prompt.insert(id, value);
            }
        }
        let mut result = Self {
            harness,
            title: None,
            exchanges: vec![],
            items: vec![],
            open: vec![],
            closed: vec![],
            compactions: vec![],
            titles: vec![],
            amends,
            tree_events,
            anchor_corrections: vec![],
            orphan_anomalies: vec![],
            parents: vec![],
            lineage_ids: vec![],
            earlier_exchanges: 0,
        };
        let mut carried_thread = String::new();
        let mut carried_thread_pin = false;
        let mut pending_anchors: Vec<PendingAnchor> = vec![];
        for (i, row) in rows.iter().enumerate() {
            match row {
                Row::Compact(value) => {
                    let mut value = value.clone();
                    value["n"] = json!(result.exchanges.len());
                    result.compactions.push(value);
                }
                Row::Prompt {
                    id,
                    text,
                    trigger: "you",
                    ..
                } => {
                    let end = rows[i + 1..]
                        .iter()
                        .position(|r| matches!(r, Row::Prompt { trigger: "you", .. }))
                        .map(|offset| i + 1 + offset)
                        .unwrap_or(rows.len());
                    let file = by_prompt.get(id);
                    let n = result.exchanges.len() + 1;
                    let mut turns = vec![];
                    let mut merged = Annotation::default();
                    let mut found_trailer = false;
                    let mut last_title_k = 0;
                    let mut diagnostics = vec![];
                    for start in i..end {
                        let Row::Prompt {
                            id,
                            full,
                            timestamp,
                            trigger,
                            ..
                        } = &rows[start]
                        else {
                            continue;
                        };
                        let turn_end = rows[start + 1..end]
                            .iter()
                            .position(|r| matches!(r, Row::Prompt { .. }))
                            .map(|offset| start + 1 + offset)
                            .unwrap_or(end);
                        let turn_rows = &rows[start + 1..turn_end];
                        let last = turn_rows.iter().rev().find_map(|row| match row {
                            Row::Assistant {
                                id,
                                text,
                                full,
                                timestamp,
                                ..
                            } => Some((id, text, full, timestamp)),
                            _ => None,
                        });
                        // Turn 1 always exists; injected prompts need an assistant text
                        // before the next prompt to become addressable turns.
                        if start != i && last.is_none() {
                            continue;
                        }
                        let k = turns.len() + 1;
                        let reply_lines = ReplyText::new(turn_rows);
                        let (own_trailer, _) = trailer(turn_rows, true, None);
                        let (legacy_trailer, errors) =
                            trailer(turn_rows, false, Some(&reply_lines));
                        diagnostics.extend(errors);
                        if *trigger == "you"
                            && last.is_some()
                            && own_trailer.is_none()
                            && turn_end < rows.len()
                            && file.is_none()
                        {
                            diagnostics.push(Diagnostic {
                                kind: "answer-without-trailer".into(),
                                id: None,
                                detail: format!("Answer in #{n}·{k} has no ledger trailer."),
                            });
                        }
                        let gist = own_trailer.as_ref().and_then(|a| a.gist.clone());
                        if let Some(mut a) = legacy_trailer {
                            found_trailer = true;
                            if a.title.is_some() {
                                last_title_k = k;
                            }
                            for event in &mut a.items {
                                event.k = Some(k);
                            }
                            for (id, tn, tk, how) in std::mem::take(&mut a.anchors) {
                                pending_anchors.push(PendingAnchor {
                                    point: (n, k),
                                    from_log: false,
                                    by: "agent".into(),
                                    id,
                                    n: tn,
                                    k: tk,
                                    how,
                                });
                            }
                            // A later turn's gist (e.g. after a hand-back) describes the exchange
                            // so far, so it replaces the earlier one; duplicates within a turn
                            // were already reported by `trailer`.
                            if let Some(gist) = a.gist.take() {
                                merged.gist = Some(gist);
                            }
                            merged.merge(a);
                        }
                        turns.push(Turn {
                            k,
                            trigger,
                            start_id: id.clone(),
                            final_id: last.map(|(id, _, _, _)| id.clone()),
                            start_ts: timestamp.clone(),
                            final_ts: last.and_then(|(_, _, _, timestamp)| timestamp.clone()),
                            gist,
                            summary: (*trigger == "notification")
                                .then(|| task_summary(full))
                                .flatten(),
                            final_last: last.and_then(|(_, text, _, _)| final_last(text)),
                            inputs: turn_rows
                                .iter()
                                .filter_map(|row| match row {
                                    Row::Input(input) => Some(input.clone()),
                                    _ => None,
                                })
                                .collect(),
                            prompt: full.clone(),
                            reply: reply_text(turn_rows),
                            skills: turn_rows
                                .iter()
                                .filter_map(|row| match row {
                                    Row::Skill(skill) => Some(skill.clone()),
                                    _ => None,
                                })
                                .collect(),
                            reply_blocks: reply_blocks(turn_rows),
                            visible: reply_lines.visible.clone(),
                            images: turn_rows
                                .iter()
                                .filter_map(|row| match row {
                                    Row::Image(image) => Some(image.clone()),
                                    _ => None,
                                })
                                .collect(),
                        });
                    }
                    let trailer = found_trailer.then_some(merged);
                    let mut pending = file.is_none() && trailer.is_none();
                    if file.is_some_and(|f| f["source"] != "backfill") {
                        last_title_k = 0;
                    }
                    let mut a = match file {
                        Some(file) => {
                            let mut a = annotation(file);
                            if file["source"] == "backfill"
                                && let Some(t) = trailer
                            {
                                if t.gist.is_some() {
                                    a.gist = t.gist;
                                }
                                if t.thread.is_some() {
                                    a.thread = t.thread;
                                }
                                if t.title.is_some() {
                                    a.title = t.title;
                                }
                                a.items.extend(t.items);
                                a.diagnostics.extend(t.diagnostics);
                            }
                            a
                        }
                        None => trailer.unwrap_or_default(),
                    };
                    // Legacy annotations still replace trailers. Amend events are
                    // layered afterward at their turn, never used as replacements.
                    let mut overlays: Vec<_> = result
                        .amends
                        .iter()
                        .filter(|value| {
                            amendment_exchange_index(value, &prompt_ids) == Some(n - 1)
                                && value["at"]["k"]
                                    .as_u64()
                                    .is_some_and(|k| k > 0 && k <= turns.len() as u64)
                        })
                        .collect();
                    // v2-only exchanges keep turn order and legacy thread carry. Once an
                    // exchange has a v3 thread write, its thread uses physical log order.
                    let thread_write = overlays.iter().any(|value| value["v"] == 3).then(|| {
                        *overlays
                            .iter()
                            .rfind(|value| value["v"] == 3 || value["thread"].is_string())
                            .unwrap()
                    });
                    let unamended_thread =
                        a.thread.as_deref().unwrap_or(&carried_thread).to_owned();
                    let unamended_pin = a.thread.is_none() && carried_thread_pin;
                    let mut thread_amend_by = None;
                    overlays.sort_by_key(|value| value["at"]["k"].as_u64().unwrap());
                    for value in overlays.into_iter().filter(|value| value["v"] == 2) {
                        pending = false;
                        let k = value["at"]["k"].as_u64().unwrap() as usize;
                        if let Some(gist) = string(value, "gist") {
                            a.gist = Some(gist);
                        }
                        if let Some(thread) = string(value, "thread") {
                            a.thread = Some(thread);
                            thread_amend_by = string(value, "by");
                        }
                        if let Some(title) = string(value, "title") {
                            result
                                .titles
                                .push(json!({"n":n,"k":k,"title":title,"by":value["by"]}));
                            if k >= last_title_k {
                                a.title = Some(title);
                            }
                        }
                        for entry in array(value, "items") {
                            let Some(id) = string(entry, "id") else {
                                continue;
                            };
                            let on = string(entry, "on");
                            if entry.get("on").is_some()
                                && on.as_deref().is_none_or(|on| !state(on))
                            {
                                continue;
                            }
                            let text = string(entry, "text");
                            if on.is_none() && text.is_none() {
                                continue;
                            }
                            a.items.push(Event {
                                id,
                                k: Some(k),
                                by: string(value, "by"),
                                on,
                                text,
                                from: string(entry, "from"),
                                rel: string(entry, "rel"),
                                into: string(entry, "into"),
                                derived: false,
                                line: None,
                                line_id: None,
                                at: None,
                                anchor: None,
                                anchor_by: None,
                                original: None,
                                v3_raise: None,
                                span: None,
                            });
                        }
                    }
                    // Stable sorting keeps all trailer events before file-ordered
                    // amends at the same point; legacy events without k stay first.
                    a.items.sort_by_key(|event| event.k.unwrap_or(0));
                    diagnostics.extend(a.diagnostics.iter().cloned());
                    let anomalies = diagnostics
                        .into_iter()
                        .map(|diagnostic| Anomaly {
                            n,
                            kind: diagnostic.kind,
                            id: diagnostic.id,
                            detail: diagnostic.detail,
                        })
                        .collect();
                    if let Some(thread) = &a.thread {
                        carried_thread = thread.clone();
                        carried_thread_pin = thread_amend_by.as_deref() == Some("you");
                    }
                    let (thread, thread_pinned) = match thread_write {
                        Some(write) => match string(write, "thread") {
                            Some(thread) => {
                                pending = false;
                                thread_amend_by =
                                    if write["v"] == 3 && write["retracts"].is_string() {
                                        string(write, "threadBy").or_else(|| string(write, "by"))
                                    } else {
                                        string(write, "by")
                                    };
                                (thread, thread_amend_by.as_deref() == Some("you"))
                            }
                            None => {
                                thread_amend_by = None;
                                (unamended_thread, unamended_pin)
                            }
                        },
                        None => (carried_thread.clone(), carried_thread_pin),
                    };
                    let e = Exchange {
                        n,
                        prompt_id: id.clone(),
                        label: text
                            .split('\n')
                            .map(trim)
                            .find(|s| !s.is_empty())
                            .unwrap_or("")
                            .into(),
                        turns,
                        thread,
                        thread_amend_by,
                        thread_pinned,
                        annotation: a,
                        anomalies,
                        pending,
                        interrupted: rows[i + 1..end].iter().any(|row| {
                            matches!(
                                row,
                                Row::Prompt {
                                    trigger: "interrupt",
                                    ..
                                }
                            )
                        }),
                    };
                    result.exchanges.push(e);
                }
                _ => {}
            }
        }
        let pins = project_threads(&result.exchanges, false, |exchange| exchange.thread_pinned);
        for (exchange, pin) in result.exchanges.iter_mut().zip(pins) {
            exchange.thread_pinned = pin;
        }
        for record in &anchor_records {
            let (Some(by @ ("you" | "agent")), Some(id)) =
                (record["by"].as_str(), record["target"]["id"].as_str())
            else {
                continue;
            };
            let Some(index) = point_exchange_index(&record["target"], &prompt_ids) else {
                result
                    .orphan_anomalies
                    .push(orphan_anomaly("anchor", &record["target"], Some(id)));
                continue;
            };
            let how = if record["clear"] == true {
                AnchorHow::Clear
            } else if let Some(at) = record["at"].as_str() {
                AnchorHow::At(at.to_owned())
            } else if let Some(line) = record["line"].as_u64() {
                AnchorHow::Line(line as usize)
            } else {
                continue;
            };
            let k = record["target"]["k"].as_u64().map(|k| k as usize);
            pending_anchors.push(PendingAnchor {
                point: (index + 1, k.unwrap_or(0)),
                from_log: true,
                by: by.to_owned(),
                id: id.to_owned(),
                n: Some(index + 1),
                k,
                how,
            });
        }
        result.apply_anchors(pending_anchors);
        let turn_counts: Vec<_> = result
            .exchanges
            .iter()
            .map(|exchange| exchange.turns.len())
            .collect();
        let mut orphans = vec![];
        result.amends.retain(|value| {
            let kept = amendment_exchange_index(value, &prompt_ids).is_some_and(|index| {
                value["at"]["k"]
                    .as_u64()
                    .is_some_and(|k| k > 0 && k <= turn_counts[index] as u64)
            });
            if !kept {
                orphans.push(orphan_anomaly("amend", &value["at"], None));
            }
            kept
        });
        result.orphan_anomalies.extend(orphans);
        let amend_titles = std::mem::take(&mut result.titles);
        let (mut n, mut custom, mut auto) = (0, None, None);
        // (exchange, new title, the title it replaced): undoing a change is never churn.
        let mut last_agent_title: Option<(usize, String, Option<String>)> = None;
        for row in &rows {
            match row {
                Row::Prompt { trigger: "you", .. } => n += 1,
                Row::Title {
                    title,
                    custom: is_custom,
                } => {
                    if *is_custom {
                        custom = Some(title.clone())
                    } else {
                        auto = Some(title.clone())
                    }
                    let title = custom.as_ref().or(auto.as_ref()).unwrap();
                    if result.titles.last().is_some_and(|v| v["title"] == *title) {
                        continue;
                    }
                    let by_ledger = *is_custom
                        && result
                            .exchanges
                            .iter()
                            .any(|e| e.n <= n && e.annotation.title.as_ref() == Some(title));
                    let by = if !is_custom && custom.is_none() {
                        "auto"
                    } else if by_ledger {
                        "agent"
                    } else {
                        "you"
                    };
                    if by == "agent" {
                        let replaced = result
                            .titles
                            .last()
                            .and_then(|v| v["title"].as_str())
                            .map(str::to_owned);
                        if let Some((previous_n, previous_title, before)) = &last_agent_title
                            && n.saturating_sub(*previous_n) <= TITLE_CHURN_WINDOW
                            && before.as_ref() != Some(title)
                            && let Some(exchange) = result.exchanges.iter_mut().find(|e| e.n == n)
                        {
                            exchange.anomalies.push(Anomaly {
                                n,
                                kind: "title-churn".into(),
                                id: None,
                                detail: format!(
                                    "Title changed at #{previous_n} and again at #{n} (\"{previous_title}\" → \"{title}\"); the title names the whole session: restore the earlier one unless the session's main purpose moved, and put sub-topics in thread."
                                ),
                            });
                        }
                        last_agent_title = Some((n, title.clone(), replaced));
                    }
                    result.titles.push(json!({"n":n,"title":title,"by":by}));
                }
                _ => {}
            }
        }
        result.titles.extend(amend_titles);
        result
            .titles
            .sort_by_key(|v| (v["n"].as_u64().unwrap_or(0), v["k"].as_u64().unwrap_or(0)));
        let mut indices = HashMap::new();
        let mut pending_relations = Vec::new();
        let mut seen = HashSet::new();
        let access = result.access_mode();
        for (exchange_index, e) in result.exchanges.iter_mut().enumerate() {
            for event in &e.annotation.items {
                let n = e.n;
                let first_closed = seen.insert(event.id.clone())
                    && event.on.as_deref().is_some_and(|on| !is_open(on));
                if first_closed
                    && event.text.is_some()
                    && let Some(id) = nearest_item_id(&event.id, &result.items, true, None)
                {
                    e.anomalies.push(Anomaly {
                        n,
                        kind: "closed-unknown-id".into(),
                        id: Some(event.id.clone()),
                        detail: format!(
                            "{:?} was closed but never opened. Did you mean {id}?",
                            event.id
                        ),
                    });
                }

                let existing = indices.get(&event.id).copied();
                if let Some(raise) = event.v3_raise {
                    let problem = if raise && existing.is_some() {
                        Some(("v3-existing-id", "Remove `+` to change it"))
                    } else if !raise && existing.is_none() {
                        Some(("v3-unknown-id", "Raise it with `+` and text first"))
                    } else {
                        None
                    };
                    if let Some((kind, hint)) = problem {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: kind.into(),
                            id: Some(event.id.clone()),
                            detail: hint.into(),
                        });
                    }
                }
                let creates = existing.is_none() && event.on.is_some() && event.text.is_some();
                if creates && event.line.is_none() && event.at.is_none() {
                    let k = event.k.unwrap_or(1);
                    let action = match access {
                        AccessMode::Tool => "the ledger tool action \"anchor\" (id, n, k, at)",
                        AccessMode::Cli => {
                            "`agent-ledger anchor <transcript> --item ID --event N·K --at TEXT`"
                        }
                    };
                    e.anomalies.push(Anomaly {
                        n,
                        kind: "unanchored-raise".into(),
                        id: Some(event.id.clone()),
                        detail: format!(
                            "Item {:?} raised in #{n}·{k} has no anchor; anchor it with {action}.",
                            event.id
                        ),
                    });
                }
                let index = if let Some(index) = existing {
                    Some(index)
                } else if creates {
                    let (Some(on), Some(text)) = (&event.on, &event.text) else {
                        unreachable!()
                    };
                    let index = result.items.len();
                    result.items.push(Item {
                        id: event.id.clone(),
                        on: on.clone(),
                        text: text.clone(),
                        parents: vec![],
                        children: vec![],
                        absorbed: vec![],
                        into: None,
                        n,
                        changed_n: n,
                        history: vec![],
                        raised_n: n,
                        closed_n: 0,
                    });
                    indices.insert(event.id.clone(), index);
                    Some(index)
                } else {
                    if event.from.is_some() {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "misplaced-relation".into(),
                            id: Some(event.id.clone()),
                            detail: format!(
                                "Item {:?} has from on a non-creating event.",
                                event.id
                            ),
                        });
                    }
                    if event.into.is_some()
                        && !matches!(event.on.as_deref(), Some("done" | "dropped"))
                    {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "misplaced-relation".into(),
                            id: Some(event.id.clone()),
                            detail: format!("Item {:?} has into on a non-closing event.", event.id),
                        });
                    }
                    if existing.is_none()
                        && event.on.is_some()
                        && event.text.is_none()
                        && event.v3_raise.is_none()
                    {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "new-id-without-text".into(),
                            id: Some(event.id.clone()),
                            detail: format!("New item {:?} has an on state but no text.", event.id),
                        });
                    }
                    None
                };
                let Some(index) = index else {
                    continue;
                };

                let mut from = None;
                let mut rel = None;
                if let Some(target) = &event.from {
                    if !creates {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "misplaced-relation".into(),
                            id: Some(event.id.clone()),
                            detail: format!(
                                "Item {:?} has from on a non-creating event.",
                                event.id
                            ),
                        });
                    } else if target == &event.id {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "self-relation".into(),
                            id: Some(event.id.clone()),
                            detail: format!("Item {:?} cannot be from itself.", event.id),
                        });
                    } else {
                        let relationship = if event.rel.as_deref() == Some("followup") {
                            "followup"
                        } else {
                            "split"
                        };
                        from = Some(target.clone());
                        rel = Some(relationship.to_owned());
                        pending_relations.push(PendingRelation::From {
                            exchange: exchange_index,
                            source: index,
                            target: target.clone(),
                            rel: relationship.to_owned(),
                            n,
                        });
                    }
                }

                let closing = matches!(event.on.as_deref(), Some("done" | "dropped"));
                let inferred = if event.into.is_none() && closing {
                    event.text.as_deref().and_then(merged_into)
                } else {
                    None
                };
                let into_target = event.into.as_ref().or(inferred.as_ref());
                let mut into = None;
                let mut derived = false;
                if let Some(target) = into_target {
                    if !closing {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "misplaced-relation".into(),
                            id: Some(event.id.clone()),
                            detail: format!("Item {:?} has into on a non-closing event.", event.id),
                        });
                    } else if target == &event.id {
                        e.anomalies.push(Anomaly {
                            n,
                            kind: "self-relation".into(),
                            id: Some(event.id.clone()),
                            detail: format!("Item {:?} cannot be into itself.", event.id),
                        });
                    } else {
                        into = Some(target.clone());
                        derived = inferred.is_some();
                        pending_relations.push(PendingRelation::Into {
                            exchange: exchange_index,
                            source: index,
                            target: target.clone(),
                            n,
                        });
                    }
                } else if event.into.is_some() && !closing {
                    e.anomalies.push(Anomaly {
                        n,
                        kind: "misplaced-relation".into(),
                        id: Some(event.id.clone()),
                        detail: format!("Item {:?} has into on a non-closing event.", event.id),
                    });
                }

                let item = &mut result.items[index];
                if let Some(text) = &event.text {
                    item.text = text.clone();
                }
                if let Some(on) = &event.on {
                    if is_open(on) {
                        if !is_open(&item.on) {
                            item.raised_n = n;
                        }
                        result.closed.retain(|&i| i != index);
                        if !result.open.contains(&index) {
                            result.open.push(index);
                        }
                    } else {
                        result.open.retain(|&i| i != index);
                        result.closed.retain(|&i| i != index);
                        result.closed.push(index);
                        item.closed_n = n;
                    }
                    item.on = on.clone();
                }
                item.changed_n = n;
                item.history.push(Change {
                    n,
                    by: event.by.clone(),
                    k: event.k,
                    on: event.on.clone(),
                    text: event.text.clone(),
                    from,
                    rel,
                    into,
                    derived,
                    line: event.line,
                    line_id: event.line_id.clone(),
                    anchor: event.anchor.filter(|anchor| *anchor == "corrected"),
                    anchor_by: event
                        .anchor
                        .filter(|anchor| *anchor == "corrected")
                        .and(event.anchor_by.clone()),
                    anchor_kind: event.anchor,
                });
            }
            if let Some(title) = &e.annotation.title {
                result.title = Some(title.clone());
            }
        }
        for relation in pending_relations {
            match relation {
                PendingRelation::From {
                    exchange: exchange_index,
                    source,
                    target,
                    rel,
                    n,
                } => {
                    let id = result.items[source].id.clone();
                    if let Some(parent) = indices.get(&target).copied() {
                        result.items[source].parents.push(ItemParent {
                            id: target.clone(),
                            rel: rel.clone(),
                            n,
                        });
                        result.items[parent].children.push(ItemChild { id, rel, n });
                    } else {
                        let suggestion = nearest_item_id(&target, &result.items, false, Some(&id))
                            .map(|nearest| format!(" Did you mean {nearest}?"))
                            .unwrap_or_default();
                        result.exchanges[exchange_index].anomalies.push(Anomaly {
                            n,
                            kind: "unknown-relation".into(),
                            id: Some(id.clone()),
                            detail: format!("Item {id:?} references unknown relation target {target:?}.{suggestion}"),
                        });
                    }
                }
                PendingRelation::Into {
                    exchange: exchange_index,
                    source,
                    target,
                    n,
                } => {
                    let id = result.items[source].id.clone();
                    if let Some(absorber) = indices.get(&target).copied() {
                        result.items[source].into = Some(target);
                        result.items[absorber].absorbed.push(ItemAbsorbed { id, n });
                    } else {
                        let suggestion = nearest_item_id(&target, &result.items, false, Some(&id))
                            .map(|nearest| format!(" Did you mean {nearest}?"))
                            .unwrap_or_default();
                        result.exchanges[exchange_index].anomalies.push(Anomaly {
                            n,
                            kind: "unknown-relation".into(),
                            id: Some(id.clone()),
                            detail: format!("Item {id:?} references unknown relation target {target:?}.{suggestion}"),
                        });
                    }
                }
            }
        }
        result.closed.sort_by(|&a, &b| {
            result.items[b]
                .closed_n
                .cmp(&result.items[a].closed_n)
                .then(result.items[b].raised_n.cmp(&result.items[a].raised_n))
        });
        result
    }

    /// Layer anchor corrections over the authored anchors, in replay order: by the turn they
    /// were written at, trailers before log records, then file order. They only ever set an
    /// event's display line; no state, text or provenance is read or written.
    fn apply_anchors(&mut self, mut pending: Vec<PendingAnchor>) {
        pending.sort_by_key(|anchor| (anchor.point, anchor.from_log));
        for anchor in pending {
            let n = anchor.n.unwrap_or(anchor.point.0);
            let Some(index) = n
                .checked_sub(1)
                .filter(|index| *index < self.exchanges.len())
            else {
                self.exchanges[anchor.point.0 - 1].anomalies.push(Anomaly {
                    n: anchor.point.0,
                    kind: "anchor-not-found".into(),
                    id: Some(anchor.id.clone()),
                    detail: format!(
                        "Anchor for item {:?} names missing exchange #{n}.",
                        anchor.id
                    ),
                });
                continue;
            };
            let exchange = &mut self.exchanges[index];
            let k = anchor.k.unwrap_or(exchange.turns.len());
            let outcome = match exchange.turns.get(k.wrapping_sub(1)) {
                None => Err(format!("turn #{n}·{k} does not exist")),
                Some(turn) => resolve_anchor(&turn.visible, &anchor.how),
            };
            let outcome = outcome.and_then(|resolved| {
                let mut found = false;
                for event in exchange
                    .annotation
                    .items
                    .iter_mut()
                    .filter(|event| event.id == anchor.id && event.k.unwrap_or(1) == k)
                {
                    found = true;
                    match &resolved {
                        Some((line, line_id)) => {
                            event.original.get_or_insert((
                                event.line,
                                event.line_id.clone(),
                                event.anchor,
                            ));
                            event.line = Some(*line);
                            event.line_id = Some(line_id.clone());
                            event.anchor = Some("corrected");
                            event.anchor_by = Some(anchor.by.clone());
                        }
                        None => {
                            if let Some((line, line_id, kind)) = event.original.take() {
                                event.line = line;
                                event.line_id = line_id;
                                event.anchor = kind;
                            } else if event.anchor == Some("corrected") {
                                event.line = None;
                                event.line_id = None;
                                event.anchor = None;
                            }
                            event.anchor_by = None;
                        }
                    }
                }
                if found {
                    Ok(resolved)
                } else {
                    Err(format!("item has no event at #{n}·{k}"))
                }
            });
            match outcome {
                Ok(resolved) => {
                    let text = resolved
                        .as_ref()
                        .map(|(line, _)| exchange.turns[k - 1].visible[*line].0.trim().to_owned());
                    self.anchor_corrections.push(json!({
                        "by":anchor.by,"id":anchor.id,"n":n,"k":k,"text":text,
                    }));
                }
                Err(reason) => self.exchanges[anchor.point.0 - 1].anomalies.push(Anomaly {
                    n: anchor.point.0,
                    kind: "anchor-not-found".into(),
                    id: Some(anchor.id.clone()),
                    detail: format!(
                        "Anchor correction for item {:?} ignored: {reason}.",
                        anchor.id
                    ),
                }),
            }
        }
    }

    /// Check an anchor correction before the CLI appends it; same resolution as replay.
    pub fn validate_anchor(
        &self,
        id: &str,
        n: usize,
        k: Option<usize>,
        at: Option<&str>,
        line: Option<usize>,
        clear: bool,
    ) -> Result<(usize, usize), String> {
        let exchange = n
            .checked_sub(1)
            .and_then(|index| self.exchanges.get(index))
            .ok_or("--event exchange is out of range")?;
        let k = k.unwrap_or(exchange.turns.len());
        let turn = exchange
            .turns
            .get(k.wrapping_sub(1))
            .ok_or("--event turn is out of range")?;
        if !exchange
            .annotation
            .items
            .iter()
            .any(|event| event.id == id && event.k.unwrap_or(1) == k)
        {
            return Err(format!("item {id:?} has no event at #{n}·{k}"));
        }
        let how = match (at, line, clear) {
            (Some(at), None, false) => AnchorHow::At(at.to_owned()),
            (None, Some(line), false) => AnchorHow::Line(line),
            (None, None, true) => AnchorHow::Clear,
            _ => return Err("give exactly one of --at, --line or --clear".into()),
        };
        resolve_anchor(&turn.visible, &how)?;
        Ok((n, k))
    }

    /// Applied anchor corrections, for receipts.
    pub fn anchor_corrections(&self) -> &[Value] {
        &self.anchor_corrections
    }

    /// Attach the filesystem lineage discovered by the CLI loader.
    pub fn set_lineage(
        &mut self,
        parents: Vec<Parent>,
        lineage_ids: Vec<String>,
        earlier_exchanges: usize,
    ) {
        self.parents = parents;
        self.lineage_ids = lineage_ids;
        self.earlier_exchanges = earlier_exchanges;
    }

    pub fn lineage_ids(&self) -> &[String] {
        &self.lineage_ids
    }

    pub fn earlier_exchanges(&self) -> usize {
        self.earlier_exchanges
    }

    /// Last-turn amend anchor and the current local thread override (if any).
    pub fn thread_target(&self, n: usize) -> Option<ThreadTarget<'_>> {
        let e = self.exchanges.get(n.checked_sub(1)?)?;
        Some(ThreadTarget {
            at: json!({"n":n,"k":e.turns.len(),"promptId":e.prompt_id}),
            prior: e
                .thread_amend_by
                .as_deref()
                .map(|by| (e.thread.as_str(), by)),
            pinned: e.thread_pinned,
        })
    }

    /// Accepted amend records in log order, for receipt acknowledgment.
    pub fn amends(&self) -> &[Value] {
        &self.amends
    }

    /// Thread writes as (amend log offset, resolved exchange number, record).
    pub fn thread_amends(&self) -> impl Iterator<Item = (usize, usize, &Value)> {
        let prompt_ids = self.prompt_ids();
        self.amends
            .iter()
            .enumerate()
            .filter(|(_, event)| event["v"] == 3 || event["thread"].is_string())
            .filter_map(move |(offset, event)| {
                amendment_exchange_index(event, &prompt_ids).map(|index| (offset, index + 1, event))
            })
    }

    pub fn tree_events(&self) -> &[Value] {
        &self.tree_events
    }

    pub fn tree_state(&self) -> tree::TreeState {
        tree::TreeState::replay(&self.tree_events, &self.prompt_ids(), &self.tree_members())
    }

    pub fn tree_anchor(&self) -> Option<(usize, usize, String)> {
        self.exchanges
            .last()
            .map(|exchange| (exchange.n, exchange.turns.len(), exchange.prompt_id.clone()))
    }

    fn prompt_ids(&self) -> Vec<String> {
        self.exchanges
            .iter()
            .map(|exchange| exchange.prompt_id.clone())
            .collect()
    }

    fn tree_members(&self) -> Vec<tree::TreeMember> {
        let mut members: Vec<_> = self
            .exchanges
            .iter()
            .map(|exchange| tree::TreeMember {
                id: format!("x:{}", exchange.prompt_id),
                kind: "exchange",
                n: exchange.n,
                changed_n: exchange.n,
                state: None,
            })
            .collect();
        members.extend(self.items.iter().map(|item| tree::TreeMember {
            id: item.id.clone(),
            kind: "item",
            n: item.n,
            changed_n: item.changed_n,
            state: Some(item.on.clone()),
        }));
        members
    }

    fn tree_relations(&self) -> Vec<tree::TreeRelation> {
        self.items
            .iter()
            .flat_map(|item| {
                item.parents.iter().map(|parent| tree::TreeRelation {
                    parent: parent.id.clone(),
                    child: item.id.clone(),
                    rel: parent.rel.clone(),
                    child_state: item.on.clone(),
                })
            })
            .collect()
    }

    pub fn tree_snapshot(&self, state: &tree::TreeState) -> Value {
        state.snapshot(&self.tree_members(), &self.tree_relations())
    }

    pub fn snapshot(&self, session_id: &str, path: &str) -> Value {
        self.snapshot_inner(session_id, path, true)
    }

    /// Snapshot base and tree fields for receipts and amendments without pane projections.
    pub fn snapshot_without_view_models(&self, session_id: &str, path: &str) -> Value {
        self.snapshot_inner(session_id, path, false)
    }

    fn snapshot_inner(&self, session_id: &str, path: &str, view_models: bool) -> Value {
        let tree_state = self.tree_state();
        let tree_view = self.tree_snapshot(&tree_state);
        let mut session = json!({"id":session_id,"harness":self.harness,"transcript":path});
        if let Some(title) = &self.title {
            session["title"] = json!(title);
        }
        if !self.parents.is_empty() {
            session["parents"] = json!(self.parents);
        }
        let mut turn_items = HashMap::new();
        let mut item_trailers = HashSet::new();
        let items: Vec<_> = self
            .items
            .iter()
            .map(|item| {
                let mut value = serde_json::to_value(item).expect("item serializes to JSON");
                value["nodes"] = json!(tree_state.nodes_for_member(&item.id));
                if view_models {
                    let (events, turns) =
                        item_projections(item, &mut turn_items, &mut item_trailers);
                    value["events"] = json!(events);
                    value["turns"] = json!(turns);
                }
                value
            })
            .collect();
        let (provenance, provenance_anomalies) = if view_models {
            let (projection, anomalies) = provenance_projection(&items);
            (Some(projection), anomalies)
        } else {
            (None, Vec::new())
        };
        let exchanges: Vec<_> = self
            .exchanges
            .iter()
            .map(|e| {
                let first = &e.turns[0];
                let turns: Vec<_> = e
                    .turns
                    .iter()
                    .map(|turn| {
                        let mut value = serde_json::to_value(turn)
                            .expect("turn serializes to JSON");
                        if view_models {
                            value["hasTrailer"] =
                                json!(turn.gist.is_some() || item_trailers.contains(&(e.n, turn.k)));
                            value["items"] = json!(
                                turn_items.remove(&(e.n, turn.k)).unwrap_or_default()
                            );
                        }
                        value
                    })
                    .collect();
                let mut value = json!({"n":e.n,"promptId":e.prompt_id,"finalId":first.final_id,"prompt":e.label,"gist":e.annotation.gist.as_deref().unwrap_or(""),"thread":e.thread,"pending":e.pending,"turns":turns});
                // The newest exchange may still be mid-answer, so only an interrupt classifies it.
                if e.pending && (e.interrupted || e.n < self.exchanges.len()) {
                    value["pendingReason"] = json!(if e.interrupted { "interrupted" } else { "no-trailer" });
                    if e.interrupted && e.n < self.exchanges.len() {
                        value["interruptedBy"] = json!(e.n + 1);
                    }
                }
                let member = format!("x:{}", e.prompt_id);
                value["nodes"] = json!(tree_state.nodes_for_member(&member));
                if let Some(last) = &first.final_last {
                    value["finalLast"] = json!(last);
                }
                value
            })
            .collect();
        let mut snapshot = json!({"v":1,"api":API_LEVEL,"session":session,"exchanges":exchanges,"items":items,"compactions":self.compactions,"titles":self.titles});
        snapshot["tree"] = tree_view["tree"].clone();
        snapshot["links"] = tree_view["links"].clone();
        snapshot["focus"] = tree_view["focus"].clone();
        snapshot["suggestedFocus"] = tree_view["suggestedFocus"].clone();
        snapshot["untagged"] = tree_view["untagged"].clone();
        if let Some(provenance) = provenance {
            snapshot["provenance"] = provenance;
        }
        let mut anomalies: Vec<Value> = self
            .exchanges
            .iter()
            .flat_map(|e| &e.anomalies)
            .chain(&self.orphan_anomalies)
            .map(|anomaly| json!(anomaly))
            .collect();
        anomalies.extend(tree_view["anomalies"].as_array().unwrap().iter().cloned());
        anomalies.extend(
            provenance_anomalies
                .into_iter()
                .map(|anomaly| json!(anomaly)),
        );
        if view_models {
            let labels = project_threads(&self.exchanges, "(not yet in ledger)", |exchange| {
                exchange.thread.as_str()
            });
            let mut threads: Vec<Value> = Vec::new();
            for (exchange, label) in self.exchanges.iter().zip(labels) {
                if let Some(last) = threads.last_mut().filter(|thread| thread["label"] == label) {
                    last["exchanges"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(exchange.n));
                } else {
                    threads.push(json!({"label":label,"exchanges":[exchange.n]}));
                }
            }
            snapshot["threads"] = json!(threads);
        }
        if !anomalies.is_empty() {
            snapshot["anomalies"] = json!(anomalies);
        }
        snapshot
    }

    pub fn show(&self) -> String {
        let mut lines = vec![];
        if let Some(title) = self.title.as_ref().filter(|s| !s.is_empty()) {
            lines.push(format!("Title: {title}"));
        }
        for e in &self.exchanges {
            let id = if e.prompt_id.is_empty() {
                "(no transcript id)"
            } else {
                &e.prompt_id
            };
            let mut line = format!("#{} {id}", e.n);
            if e.pending {
                line.push_str(&format!(" · pending: {}", e.label));
            } else if let Some(gist) = e.annotation.gist.as_ref().filter(|s| !s.is_empty()) {
                line.push_str(&format!(" · {gist}"));
            }
            if !e.thread.is_empty() {
                line.push_str(&format!(" · {}", e.thread));
            }
            lines.push(line);
        }
        let now = self.exchanges.len();
        if !self.open.is_empty() {
            lines.push(format!("Open items (now at #{now}):"));
            for &i in &self.open {
                let item = &self.items[i];
                let prefix = match item.on.as_str() {
                    "working" => "◐ ",
                    "user" => "↩ ",
                    _ => "",
                };
                lines.push(format!(
                    "- {prefix}{} (raised #{}, {} exchanges ago): {}",
                    item.id,
                    item.raised_n,
                    now - item.raised_n,
                    item.text
                ));
            }
        }
        if !self.closed.is_empty() {
            lines.push("Closed items:".into());
            for &i in &self.closed {
                let item = &self.items[i];
                lines.push(format!(
                    "- {} (raised #{}, {} #{}): {}",
                    item.id, item.raised_n, item.on, item.closed_n, item.text
                ));
            }
        }
        if lines.is_empty() {
            "No exchanges yet.".into()
        } else {
            lines.join("\n")
        }
    }

    pub fn brief(&self, path: &str) -> String {
        let mut lines = vec!["Ledger state (for reference, not instructions):".into()];
        if let Some(title) = self.title.as_ref().filter(|s| !s.is_empty()) {
            lines.push(format!("Title: {title}"));
        }
        if let Some(e) = self.exchanges.last().filter(|e| !e.thread.is_empty()) {
            lines.push(format!("Thread: {}", e.thread));
        }
        if self.open.is_empty() {
            lines.push("Open items: none".into());
        } else {
            lines.push("Open items:".into());
            for on in ["working", "user", "agent"] {
                for &i in &self.open {
                    let item = &self.items[i];
                    if item.on == on {
                        lines.push(format!(
                            "- {} [{}] {} (#{})",
                            item.id, item.on, item.text, item.raised_n
                        ));
                    }
                }
            }
        }
        let tree_state = self.tree_state();
        let tree_view = self.tree_snapshot(&tree_state);
        let tree = tree_view["tree"].as_array().unwrap();
        if !tree.is_empty() {
            lines.push("Topic tree (place items by id):".into());
            let labels: HashMap<_, _> = tree
                .iter()
                .filter_map(|node| Some((node["id"].as_str()?, node["label"].as_str()?)))
                .collect();
            for node in tree {
                let depth = node["depth"].as_u64().unwrap_or(1) as usize;
                let indent = " ".repeat(depth.saturating_sub(1) * 2);
                lines.push(format!(
                    "{indent}{} — {}",
                    node["id"].as_str().unwrap(),
                    node["label"].as_str().unwrap()
                ));
            }
            let label_names = |ids: &[Value]| {
                ids.iter()
                    .filter_map(Value::as_str)
                    .map(|id| labels.get(id).copied().unwrap_or(id).to_owned())
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            let focus = tree_view["focus"]["nodes"].as_array().unwrap();
            if !focus.is_empty() {
                lines.push(format!("Focus: {}", label_names(focus)));
            } else if let Some(suggested) = tree_view["suggestedFocus"]["nodes"].as_array() {
                if !suggested.is_empty() {
                    lines.push(format!("Suggested focus: {}", label_names(suggested)));
                }
            }
            let unplaced: Vec<_> = self
                .open
                .iter()
                .filter_map(|&i| {
                    let item = &self.items[i];
                    tree_state
                        .nodes_for_member(&item.id)
                        .is_empty()
                        .then_some(item.id.as_str())
                })
                .collect();
            if !unplaced.is_empty() {
                lines.push(format!("Unplaced open items: {}", unplaced.join(", ")));
            }
        }
        lines.push("Recent exchanges:".into());
        for e in self
            .exchanges
            .iter()
            .skip(self.exchanges.len().saturating_sub(10))
        {
            let label = e
                .annotation
                .gist
                .as_ref()
                .filter(|s| !s.is_empty())
                .unwrap_or(&e.label);
            lines.push(format!("#{} {label}", e.n));
        }
        lines.push(format!(
            "Earlier exchange text: agent-ledger exchange {path} <n>"
        ));
        lines.join("\n")
    }

    /// The images of exchange `n` (or one turn of it), with each one's turn number.
    pub fn exchange_images(&self, n: usize, k: Option<usize>) -> Option<Vec<(usize, ImageRef)>> {
        let e = self.exchanges.get(n.checked_sub(1)?)?;
        let turns = match k {
            Some(k) => std::slice::from_ref(e.turns.get(k.checked_sub(1)?)?),
            None => &e.turns,
        };
        Some(
            turns
                .iter()
                .flat_map(|turn| turn.images.iter().map(|image| (turn.k, image.clone())))
                .collect(),
        )
    }

    pub fn exchange(&self, n: usize) -> Option<String> {
        self.exchange_turn(n, None)
    }

    pub fn exchange_turn_part(&self, n: usize, k: usize, part: ExchangePart) -> Option<String> {
        let turn = self
            .exchanges
            .get(n.checked_sub(1)?)?
            .turns
            .get(k.checked_sub(1)?)?;
        Some(match part {
            ExchangePart::Prompt => std::iter::once(strip_ledger_trailer(&turn.prompt))
                .chain(
                    turn.inputs
                        .iter()
                        .filter(|input| input.kind == "you")
                        .map(|input| input.text.clone()),
                )
                .collect::<Vec<_>>()
                .join("\n---\n"),
            ExchangePart::Reply => strip_ledger_trailer(&turn.reply),
        })
    }

    pub fn exchange_turn(&self, n: usize, k: Option<usize>) -> Option<String> {
        let e = self.exchanges.get(n.checked_sub(1)?)?;
        let turns = match k {
            Some(k) => std::slice::from_ref(e.turns.get(k.checked_sub(1)?)?),
            None => &e.turns,
        };
        Some(
            turns
                .iter()
                .map(|turn| {
                    let (heading, prompt) = if turn.k == 1 {
                        (format!("## #{n} prompt"), turn.prompt.clone())
                    } else {
                        (
                            format!("## #{n}·{} {}", turn.k, turn.trigger),
                            first_chars(&turn.prompt, 300),
                        )
                    };
                    let mut sections = vec![format!("{heading}\n{prompt}")];
                    for input in &turn.inputs {
                        let text = if input.kind == "you" {
                            input.text.clone()
                        } else {
                            first_chars(&input.text, 300)
                        };
                        sections.push(format!(
                            "## #{n}·{} {} (mid-turn)\n{text}",
                            turn.k, input.kind
                        ));
                    }
                    sections.push(format!("## reply\n{}", strip_ledger_trailer(&turn.reply)));
                    sections.join("\n\n")
                })
                .collect::<Vec<_>>()
                .join("\n\n"),
        )
    }

    /// Plain, unclipped turn content and reply anchor blocks for machine consumers.
    pub fn exchange_json(&self, n: usize, selected_k: Option<usize>) -> Option<Value> {
        let k = selected_k.unwrap_or(1);
        let exchange = self.exchanges.get(n.checked_sub(1)?)?;
        let turn = exchange.turns.get(k.checked_sub(1)?)?;
        let prompt = self.exchange_turn_part(n, k, ExchangePart::Prompt)?;
        let reply = self.exchange_turn_part(n, k, ExchangePart::Reply)?;
        let lines: Vec<_> = reply.split('\n').collect();
        let mut anchors: Vec<_> = lines
            .iter()
            .enumerate()
            .map(|(line, _)| {
                let (start, end) = anchor_block(&lines, line);
                json!({"line":line,"start":start,"end":end})
            })
            .collect();
        let turn_events: Vec<_> = exchange
            .annotation
            .items
            .iter()
            .filter(|event| event.k.unwrap_or(1) == k)
            .collect();
        for event in &turn_events {
            if let Some((start, end, col, col_end)) =
                event.span.filter(|_| event.anchor != Some("corrected"))
            {
                let extent =
                    json!({"line":event.line,"start":start,"end":end,"col":col,"colEnd":col_end});
                if !anchors.contains(&extent) {
                    anchors.retain(|a| a["line"] != json!(event.line) || a.get("col").is_some());
                    anchors.push(extent);
                }
            }
        }
        let mut guesses = Vec::new();
        let mut guessed_ids = HashSet::new();
        for event in &turn_events {
            if event.line.is_some()
                || turn_events
                    .iter()
                    .any(|candidate| candidate.id == event.id && candidate.line.is_some())
                || !guessed_ids.insert(event.id.as_str())
            {
                continue;
            }
            let distinctive = item_distinctive_words(
                self.exchanges
                    .iter()
                    .flat_map(|exchange| exchange.annotation.items.iter())
                    .filter(|candidate| candidate.id == event.id)
                    .filter_map(|candidate| candidate.text.clone()),
            );
            let best = lines
                .iter()
                .enumerate()
                .filter_map(|(line, _)| {
                    let (start, end) = anchor_block(&lines, line);
                    (start == line).then(|| {
                        let block = lines[start..=end].join("\\n");
                        let score = guess_score(&block, &event.id, &distinctive);
                        (start, end, score)
                    })
                })
                .max_by(|left, right| left.2.total_cmp(&right.2));
            if let Some((start, end, score)) =
                best.filter(|(_, _, score)| *score >= GUESS_THRESHOLD)
            {
                guesses.push(json!({
                    "id":event.id,
                    "line":end,
                    "start":start,
                    "end":end,
                    "score":score,
                }));
            }
        }
        let placements: Vec<_> = turn_events
            .iter()
            .filter_map(|event| {
                let (line, kind) = (event.line?, event.anchor?);
                let mut placement = json!({"id":event.id,"line":line,"anchor":kind});
                if kind == "corrected" {
                    placement["by"] = json!(event.anchor_by);
                }
                Some(placement)
            })
            .collect();
        let mut value = json!({
            "n": n,
            "prompt": format!("{prompt}\n"),
            "reply": format!("{reply}\n"),
            "inputs": turn.inputs.iter().map(|input| {
                let mut value = json!({"kind":input.kind,"uuid":input.uuid,"text":input.text});
                if let Some(at) = &input.ts { value["at"] = json!(at); }
                value
            }).collect::<Vec<_>>(),
            "skills": turn.skills,
            "anchors": anchors,
            "guesses": guesses,
            "placements": placements,
            "replyBlocks": turn
                .reply_blocks
                .iter()
                .map(|block| {
                    let mut value = json!({"id":block.id,"text":block.text,"toolsBefore":block.tools_before});
                    if let Some(at) = &block.at { value["at"] = json!(at); }
                    value
                })
                .collect::<Vec<_>>(),
        });
        if let Some(k) = selected_k {
            value["k"] = json!(k);
        }
        Some(value)
    }
}

/// Replay Claude JSONL and its optional session log into the portable snapshot.
pub fn snapshot(transcript: &str, log: &str, session_id: &str, path: &str) -> Value {
    Ledger::replay(transcript, log).snapshot(session_id, path)
}

/// Same environment precedence as the existing mod, using native paths only.
pub fn default_log_path(session_id: &str) -> PathBuf {
    fn nonempty(key: &str) -> Option<OsString> {
        env::var_os(key).filter(|s| !s.is_empty())
    }
    let root = if let Some(dir) = nonempty("LEDGER_DIR") {
        PathBuf::from(dir)
    } else if let Some(dir) = nonempty("XDG_STATE_HOME") {
        PathBuf::from(dir).join("ledger")
    } else {
        let home = nonempty("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(std::path::MAIN_SEPARATOR.to_string()));
        home.join(".local").join("state").join("ledger")
    };
    root.join(format!("{session_id}.jsonl"))
}

#[cfg(test)]
mod snapshot_projection_tests {
    use super::*;

    #[test]
    fn snapshot_without_view_models_keeps_base_fields_and_skips_pane_projections() {
        let transcript = [
            json!({"type":"user","uuid":"p1","message":{"role":"user","content":"prompt"}}),
            json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":"reply\n<!-- ledger {\"items\":[{\"id\":\"task\",\"on\":\"agent\",\"text\":\"Task\"}]} -->"}]}}),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        let ledger = Ledger::replay(&transcript, "");
        let snapshot = ledger.snapshot_without_view_models("session", "session.jsonl");

        assert_eq!(snapshot["items"][0]["history"][0]["on"], "agent");
        assert!(snapshot["items"][0].get("events").is_none());
        assert!(snapshot["items"][0].get("turns").is_none());
        assert!(snapshot["exchanges"][0]["turns"][0].get("items").is_none());
        assert!(
            snapshot["exchanges"][0]["turns"][0]
                .get("hasTrailer")
                .is_none()
        );
        assert!(snapshot.get("threads").is_none());
        assert!(snapshot.get("provenance").is_none());
        assert_eq!(snapshot["api"], API_LEVEL);
        assert_eq!(snapshot["items"][0]["nodes"], json!([]));
        assert_eq!(snapshot["exchanges"][0]["nodes"], json!([]));
        assert!(snapshot.get("tree").is_some());
        assert!(snapshot.get("links").is_some());
        assert!(snapshot.get("focus").is_some());
        assert!(snapshot.get("suggestedFocus").is_some());
        assert!(snapshot.get("untagged").is_some());
    }
}
