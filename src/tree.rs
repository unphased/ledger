use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

mod audit;
pub use audit::RetractionTarget;

use std::ops::Range;

type Link = (String, String);

const DEPTH_LIMIT: usize = 3;
/// Top-level branches past this count still get distinct colours, but neighbours grow subtle.
const BREADTH_HINT: usize = 16;

#[derive(Clone, Debug)]
pub struct TreeMember {
    pub id: String,
    pub kind: &'static str,
    pub n: usize,
    pub changed_n: usize,
    pub state: Option<String>,
}

#[derive(Clone, Debug)]
pub struct TreeRelation {
    pub parent: String,
    pub child: String,
    pub rel: String,
    pub child_state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Node {
    id: String,
    label: String,
    parent: Option<String>,
    order: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    human_label: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Placement {
    node: String,
    by: String,
}

/// Replayable topic-tree state. Invalid historical records are ignored and reported.
#[derive(Clone)]
pub struct TreeState {
    nodes: HashMap<String, Node>,
    retired: HashSet<String>,
    placements: HashMap<String, Vec<Placement>>,
    links: HashMap<Link, usize>,
    user_focus: Option<Vec<String>>,
    agent_focus: Option<Vec<String>>,
    known_members: HashSet<String>,
    anomalies: Vec<Value>,
    last_n: usize,
    history: Vec<audit::Step>,
    batches: HashMap<String, Range<usize>>,
    revision: usize,
}

pub fn is_tree_record(event: &Value) -> bool {
    (event["v"] == 2 || event["v"] == 3) && event["kind"] == "tree"
}

impl TreeState {
    fn apply_operation(&mut self, event: &Value, n: usize, order: usize) -> Result<(), String> {
        if !is_tree_record(event) {
            return Err("expected a v:2 or v:3 kind:tree record".into());
        }
        let by = event["by"]
            .as_str()
            .ok_or("tree event requires by: you, agent, or model")?;
        if !matches!(by, "you" | "agent" | "model") {
            return Err(format!(
                "invalid tree author {by:?}; expected you, agent, or model"
            ));
        }
        let op = event["op"].as_str().ok_or("tree event requires op")?;
        let id = event["id"].as_str().unwrap_or("");
        match op {
            "add-node" => {
                if !valid_id(id) {
                    return Err(format!(
                        "invalid node id {id:?}; use stable lowercase kebab-case"
                    ));
                }
                if self.node(id).is_some() {
                    return Err(format!("node {id:?} already exists"));
                }
                if self.retired.contains(id) {
                    return Err(format!("node id {id:?} was retired and cannot be reused"));
                }
                let label = required_string(event, "label")?;
                let parent = optional_parent(event)?;
                if let Some(parent) = &parent {
                    self.require_node(parent)?;
                }
                self.nodes.insert(
                    id.to_owned(),
                    Node {
                        id: id.to_owned(),
                        label,
                        parent,
                        order,
                        human_label: false,
                    },
                );
                self.depth_anomaly(id, n);
            }
            "rename" => {
                self.require_node(id)?;
                let label = required_string(event, "label")?;
                if by != "you" && self.nodes[id].human_label {
                    self.anomaly(
                        n,
                        "user-rename",
                        Some(id),
                        format!(
                            "Node {id:?} was renamed by you and cannot be renamed by {by}; ignored."
                        ),
                    );
                    return Ok(());
                }
                let node = self.nodes.get_mut(id).unwrap();
                node.label = label;
                node.human_label |= by == "you";
            }
            "move-node" => {
                self.require_node(id)?;
                let parent = optional_parent(event)?;
                if let Some(parent_id) = parent.as_deref() {
                    self.require_node(parent_id)?;
                    if parent_id == id || self.is_descendant(parent_id, id) {
                        return Err(format!(
                            "moving {id:?} under {parent_id:?} would create a cycle"
                        ));
                    }
                }
                self.nodes.get_mut(id).unwrap().parent = parent;
                self.depth_anomaly(id, n);
            }
            "merge" => {
                let from = required_string(event, "from")?;
                let into = required_string(event, "into")?;
                self.require_node(&from)?;
                self.require_node(&into)?;
                if from == into {
                    return Err("a node cannot be merged into itself".into());
                }
                if self.is_descendant(&into, &from) {
                    return Err(format!(
                        "merging {from:?} into descendant {into:?} would create a cycle"
                    ));
                }
                if by == "model" {
                    let mut pinned: Vec<_> = self
                        .placements
                        .iter()
                        .filter(|(_, placements)| {
                            placements
                                .iter()
                                .any(|placement| placement.node == from && placement.by == "you")
                        })
                        .map(|(member, _)| member.clone())
                        .collect();
                    if !pinned.is_empty() {
                        pinned.sort_unstable();
                        for member in pinned {
                            self.anomaly(
                                n,
                                "pinned-member",
                                Some(&member),
                                format!(
                                    "Model merge would move user-pinned member {member:?}; ignored."
                                ),
                            );
                        }
                        return Ok(());
                    }
                }
                for node in self.nodes.values_mut() {
                    if node.parent.as_deref() == Some(&from) {
                        node.parent = Some(into.clone());
                    }
                }
                for placements in self
                    .placements
                    .values_mut()
                    .filter(|ps| ps.iter().any(|p| p.node == from))
                {
                    for placement in placements.iter_mut() {
                        if placement.node == from {
                            placement.node = into.clone();
                        }
                    }
                    dedup_placements(placements);
                }
                let moved: Vec<_> = self
                    .links
                    .iter()
                    .filter_map(|(pair, order)| {
                        merge_link(pair, &from, &into).map(|to| (pair.clone(), to, *order))
                    })
                    .collect();
                for (from, to, order) in moved {
                    self.links.remove(&from);
                    if to.0 != to.1 {
                        let slot = self.links.entry(to).or_insert(order);
                        *slot = (*slot).min(order);
                    }
                }
                self.retire(&HashSet::from([from]));
                self.depth_anomaly(&into, n);
            }
            "remove-node" => {
                self.require_node(id)?;
                let removed = self.subtree_ids(id);
                if by == "model" {
                    let mut pinned: Vec<_> = self
                        .placements
                        .iter()
                        .filter(|(_, placements)| {
                            placements.iter().any(|placement| {
                                removed.contains(&placement.node) && placement.by == "you"
                            })
                        })
                        .map(|(member, _)| member.clone())
                        .collect();
                    if !pinned.is_empty() {
                        pinned.sort_unstable();
                        for member in pinned {
                            self.anomaly(
                                n,
                                "pinned-member",
                                Some(&member),
                                format!("Model removal would delete user-pinned member {member:?}; ignored."),
                            );
                        }
                        return Ok(());
                    }
                }
                self.retire(&removed);
            }
            "place" | "unplace" => {
                let member = required_string(event, "member")?;
                let node = required_string(event, "node")?;
                self.require_member(&member)?;
                self.require_node(&node)?;
                if op == "place" {
                    let pinned_elsewhere = by == "model"
                        && self.placements.get(&member).is_some_and(|placements| {
                            placements
                                .iter()
                                .any(|placement| placement.by == "you" && placement.node != node)
                        });
                    if pinned_elsewhere {
                        self.anomaly(
                            n,
                            "pinned-member",
                            Some(&member),
                            format!(
                                "Model placement would move user-pinned member {member:?}; ignored."
                            ),
                        );
                        return Ok(());
                    }
                    let placements = self.placements.entry(member).or_default();
                    if let Some(existing) = placements.iter_mut().find(|p| p.node == node) {
                        if by == "you" {
                            existing.by = "you".into();
                        }
                    } else {
                        placements.push(Placement {
                            node,
                            by: by.to_owned(),
                        });
                    }
                } else {
                    let pinned = by == "model"
                        && self.placements.get(&member).is_some_and(|placements| {
                            placements
                                .iter()
                                .any(|placement| placement.node == node && placement.by == "you")
                        });
                    if pinned {
                        self.anomaly(
                            n,
                            "pinned-member",
                            Some(&member),
                            format!("Model unplacement would remove user-pinned member {member:?}; ignored."),
                        );
                        return Ok(());
                    }
                    if let Some(placements) = self.placements.get_mut(&member) {
                        if let Some(index) = placements.iter().position(|p| p.node == node) {
                            placements.remove(index);
                        }
                        if placements.is_empty() {
                            self.placements.remove(&member);
                        }
                    }
                }
            }
            "link" => {
                let left = required_string(event, "node")?;
                let right = required_string(event, "other")?;
                self.require_node(&left)?;
                self.require_node(&right)?;
                if left == right {
                    return Err("a node cannot link to itself".into());
                }
                let pair = normalize_link(left, right);
                self.links.entry(pair).or_insert(order);
            }
            "focus" => {
                if by == "model" {
                    return Err("focus events must be authored by you or agent".into());
                }
                let nodes = event["nodes"]
                    .as_array()
                    .ok_or("focus requires nodes: an array")?
                    .iter()
                    .map(|value| {
                        let id = value.as_str().ok_or("focus node ids must be strings")?;
                        self.require_node(id)?;
                        Ok(id.to_owned())
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                let mut unique = nodes;
                unique.sort();
                unique.dedup();
                if by == "you" {
                    self.user_focus = (!unique.is_empty()).then_some(unique);
                } else {
                    self.agent_focus = (!unique.is_empty()).then_some(unique);
                }
            }
            _ => return Err(format!("unknown tree operation {op:?}")),
        }
        Ok(())
    }

    pub fn nodes_for_member(&self, member: &str) -> Vec<String> {
        self.placements
            .get(member)
            .into_iter()
            .flatten()
            .filter(|placement| self.node(&placement.node).is_some())
            .map(|placement| placement.node.clone())
            .collect()
    }

    pub fn snapshot(&self, members: &[TreeMember], relations: &[TreeRelation]) -> Value {
        let depths = self.depths();
        let mut subtree_members = HashMap::<String, HashSet<String>>::new();
        for node in self.nodes.values() {
            let descendants = self.subtree_ids(&node.id);
            let set = members
                .iter()
                .filter(|member| {
                    self.placements.get(&member.id).is_some_and(|placements| {
                        placements
                            .iter()
                            .any(|placement| descendants.contains(&placement.node))
                    })
                })
                .map(|member| member.id.clone())
                .collect();
            subtree_members.insert(node.id.clone(), set);
        }

        let mut tree = vec![];
        let hues = self.hue_ring();
        for id in self.preorder() {
            let node = self.node(&id).unwrap();
            let depth = depths[&id];
            let hue = hues[&id];
            let bg = node_colour(hue, depth, BG_LIGHTNESS, 0.11);
            let text = node_colour(hue, depth, TEXT_LIGHTNESS, 0.12);
            let fg = if contrast_luminance(&bg) > 0.48 {
                "#202020"
            } else {
                "#ffffff"
            };
            let member_ids = &subtree_members[&id];
            let scoped: Vec<_> = members
                .iter()
                .filter(|member| member_ids.contains(&member.id))
                .collect();
            let open: Vec<_> = scoped
                .iter()
                .filter(|member| {
                    member.kind == "item" && member.state.as_deref().is_some_and(is_open)
                })
                .collect();
            let waiting = open
                .iter()
                .filter(|member| member.state.as_deref() == Some("user"))
                .count();
            let owed = open
                .iter()
                .filter(|member| matches!(member.state.as_deref(), Some("agent" | "working")))
                .count();
            let oldest_open = open.iter().map(|member| member.n).min();
            let last_active = scoped.iter().map(|member| member.changed_n).max();
            let open_items: HashSet<_> = open.iter().map(|member| member.id.as_str()).collect();
            let blocking = open
                .iter()
                .filter(|member| {
                    open_items.contains(member.id.as_str())
                        && relations.iter().any(|relation| {
                            relation.parent == member.id
                                && relation.rel == "split"
                                && relation.child_state == "user"
                                && is_open(&relation.child_state)
                        })
                })
                .count();
            tree.push(json!({
                "id":node.id,
                "label":node.label,
                "parent":node.parent,
                "color":{"fg":fg,"bg":bg,"text":text,"hue":hue},
                "depth":depth,
                "signals":{
                    "waiting":waiting,
                    "owed":owed,
                    "oldestOpen":oldest_open,
                    "lastActive":last_active,
                    "blocking":blocking
                }
            }));
        }

        let tagged: HashSet<_> = self
            .placements
            .iter()
            .filter(|(_, placements)| placements.iter().any(|p| self.node(&p.node).is_some()))
            .map(|(member, _)| member.as_str())
            .collect();
        let untagged_items = members
            .iter()
            .filter(|member| member.kind == "item" && !tagged.contains(member.id.as_str()))
            .count();
        let untagged_exchanges = members
            .iter()
            .filter(|member| member.kind == "exchange" && !tagged.contains(member.id.as_str()))
            .count();
        let mut anomalies = self.anomalies.clone();
        let roots = self
            .nodes
            .values()
            .filter(|node| node.parent.is_none())
            .count();
        if roots > BREADTH_HINT {
            anomalies.push(json!({
                "n":self.last_n,
                "kind":"breadth",
                "detail":format!("{roots} top-level branches: colours get subtle past {BREADTH_HINT}; consider merging.")
            }));
        }
        json!({
            "tree":tree,
            "links":self.ordered_links().into_iter().map(|(node, other)| json!({"node":node,"other":other})).collect::<Vec<_>>(),
            "focus":{"nodes":self.user_focus.as_deref().unwrap_or(&[]),"by":self.user_focus.as_ref().map(|_| "you")},
            "suggestedFocus":self.agent_focus.as_ref().filter(|_| self.user_focus.is_none()).map(|nodes| json!({"nodes":nodes,"by":"agent"})),
            "untagged":{"items":untagged_items,"exchanges":untagged_exchanges},
            "anomalies":anomalies
        })
    }

    fn anomaly(&mut self, n: usize, kind: &str, id: Option<&str>, detail: impl Into<String>) {
        let mut anomaly = json!({"n":n,"kind":kind,"detail":detail.into()});
        if let Some(id) = id {
            anomaly["id"] = json!(id);
        }
        self.anomalies.push(anomaly);
    }

    fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.get(id)
    }

    fn require_node(&self, id: &str) -> Result<(), String> {
        if self.node(id).is_some() {
            return Ok(());
        }
        let hint = nearest(id, self.nodes.keys().map(String::as_str));
        Err(match hint {
            Some(hint) => format!("unknown node {id:?}. Did you mean {hint:?}?"),
            None => format!("unknown node {id:?}"),
        })
    }

    fn require_member(&self, id: &str) -> Result<(), String> {
        if self.known_members.contains(id) {
            return Ok(());
        }
        let hint = nearest(id, self.known_members.iter().map(String::as_str));
        Err(match hint {
            Some(hint) => format!("unknown member {id:?}. Did you mean {hint:?}?"),
            None => format!("unknown member {id:?}"),
        })
    }

    fn is_descendant(&self, candidate: &str, ancestor: &str) -> bool {
        let mut current = self.node(candidate).and_then(|node| node.parent.as_deref());
        while let Some(id) = current {
            if id == ancestor {
                return true;
            }
            current = self.node(id).and_then(|node| node.parent.as_deref());
        }
        false
    }

    fn subtree_ids(&self, root: &str) -> HashSet<String> {
        self.nodes
            .values()
            .filter(|node| node.id == root || self.is_descendant(&node.id, root))
            .map(|node| node.id.clone())
            .collect()
    }

    fn retire(&mut self, descendants: &HashSet<String>) {
        for id in descendants {
            self.nodes.remove(id);
        }
        self.retired.extend(descendants.iter().cloned());
        for placements in self.placements.values_mut() {
            placements.retain(|placement| !descendants.contains(&placement.node));
        }
        self.placements
            .retain(|_, placements| !placements.is_empty());
        self.links
            .retain(|(left, right), _| !descendants.contains(left) && !descendants.contains(right));
        for focus in [&mut self.user_focus, &mut self.agent_focus] {
            if let Some(nodes) = focus {
                nodes.retain(|node| !descendants.contains(node));
                if nodes.is_empty() {
                    *focus = None;
                }
            }
        }
    }

    fn depths(&self) -> HashMap<String, usize> {
        self.nodes
            .values()
            .map(|node| {
                let mut depth = 1;
                let mut parent = node.parent.as_deref();
                while let Some(id) = parent {
                    depth += 1;
                    parent = self.node(id).and_then(|node| node.parent.as_deref());
                }
                (node.id.clone(), depth)
            })
            .collect()
    }

    fn depth_anomaly(&mut self, root: &str, n: usize) {
        let depths = self.depths();
        let deepest = self
            .nodes
            .values()
            .filter(|node| node.id == root || self.is_descendant(&node.id, root))
            .filter_map(|node| depths.get(&node.id))
            .copied()
            .max()
            .unwrap_or(0);
        if deepest > DEPTH_LIMIT {
            self.anomaly(
                n,
                "tree-depth",
                Some(root),
                format!(
                    "Tree depth {deepest} exceeds the soft limit {DEPTH_LIMIT}; consider merging."
                ),
            );
        }
    }

    /// Hue per node on one ring: the leaves, in preorder, split the circle evenly. Between two
    /// neighbouring leaves goes an extra gap set by the level where their paths part
    /// (`SIBLING_GAPS`: top-level branches widest, deeper sibling groups less); a parent takes the
    /// mean of its descendant leaves' hues (their span is contiguous: the span's midpoint).
    fn hue_ring(&self) -> HashMap<String, f64> {
        let order = self.preorder();
        let has_children: HashSet<_> = self
            .nodes
            .values()
            .filter_map(|node| node.parent.as_deref())
            .collect();
        let path = |id: &str| {
            let mut path = vec![id.to_owned()];
            while let Some(parent) = self
                .node(path.last().unwrap())
                .and_then(|node| node.parent.clone())
            {
                path.push(parent);
            }
            path.reverse();
            path
        };
        let leaves: Vec<Vec<String>> = order
            .iter()
            .filter(|id| !has_children.contains(id.as_str()))
            .map(|id| path(id))
            .collect();
        let gap = |a: &[String], b: &[String]| {
            let parted = a.iter().zip(b).take_while(|(x, y)| x == y).count();
            // Leaves under one parent part at their own level: no gap.
            if a.len() == b.len() && parted + 1 == a.len() {
                0.0
            } else {
                SIBLING_GAPS.get(parted).copied().unwrap_or(0.0)
            }
        };
        // Offsets in leaf widths, then one shared step so the ring (wrap gap included) closes.
        let mut offsets = vec![];
        let mut cursor = 0.0;
        for (index, leaf) in leaves.iter().enumerate() {
            if index > 0 {
                cursor += gap(&leaves[index - 1], leaf);
            }
            offsets.push(cursor);
            cursor += 1.0;
        }
        let wrap = match (leaves.first(), leaves.last()) {
            (Some(first), Some(last)) if leaves.len() > 1 => gap(last, first),
            _ => 0.0,
        };
        let units = cursor + wrap;
        let step = if units > 0.0 { 360.0 / units } else { 0.0 };
        let mut hues = HashMap::new();
        for (leaf, offset) in leaves.iter().zip(offsets) {
            hues.insert(
                leaf.last().unwrap().clone(),
                HUE_START + (offset + 0.5) * step,
            );
        }
        // Parents, deepest first, from their leaf span.
        for id in order.iter().rev() {
            if hues.contains_key(id) {
                continue;
            }
            let span: Vec<f64> = self
                .subtree_ids(id)
                .iter()
                .filter(|other| !has_children.contains(other.as_str()))
                .filter_map(|leaf| hues.get(leaf.as_str()).copied())
                .collect();
            let (low, high) = span
                .iter()
                .fold((f64::MAX, f64::MIN), |(lo, hi), h| (lo.min(*h), hi.max(*h)));
            hues.insert(
                id.clone(),
                if span.is_empty() {
                    HUE_START
                } else {
                    (low + high) / 2.0
                },
            );
        }
        hues
    }

    fn ordered_nodes(&self) -> Vec<&Node> {
        let mut nodes: Vec<_> = self.nodes.values().collect();
        nodes.sort_unstable_by_key(|node| node.order);
        nodes
    }

    fn ordered_links(&self) -> Vec<&Link> {
        let mut links: Vec<_> = self.links.iter().collect();
        links.sort_unstable_by_key(|(_, order)| **order);
        links.into_iter().map(|(pair, _)| pair).collect()
    }

    fn preorder(&self) -> Vec<String> {
        fn visit(nodes: &[&Node], parent: Option<&str>, result: &mut Vec<String>) {
            for node in nodes.iter().filter(|node| node.parent.as_deref() == parent) {
                result.push(node.id.clone());
                visit(nodes, Some(&node.id), result);
            }
        }
        let mut result = vec![];
        visit(&self.ordered_nodes(), None, &mut result);
        result
    }
}

fn optional_parent(value: &Value) -> Result<Option<String>, String> {
    match value.get("parent") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(parent)) if !parent.trim().is_empty() => Ok(Some(parent.clone())),
        Some(Value::String(_)) => Err("tree operation parent cannot be empty".into()),
        Some(_) => Err("tree operation parent must be a node id or null".into()),
    }
}

fn required_string(value: &Value, key: &str) -> Result<String, String> {
    let text = value[key]
        .as_str()
        .ok_or_else(|| format!("tree operation requires {key}"))?;
    if text.trim().is_empty() {
        return Err(format!("tree operation {key} cannot be empty"));
    }
    Ok(text.to_owned())
}

fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_lowercase()) {
        return false;
    }
    let mut previous_hyphen = false;
    for c in chars {
        if c == '-' {
            if previous_hyphen {
                return false;
            }
            previous_hyphen = true;
        } else if c.is_ascii_lowercase() || c.is_ascii_digit() {
            previous_hyphen = false;
        } else {
            return false;
        }
    }
    !previous_hyphen
}

fn event_exchange(event: &Value, prompt_ids: &[String]) -> Option<usize> {
    if let Some(prompt_id) = event["at"]["promptId"].as_str()
        && let Some(index) = prompt_ids.iter().position(|id| id == prompt_id)
    {
        return Some(index + 1);
    }
    event["at"]["n"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= prompt_ids.len() as u64)
        .map(|n| n as usize)
}

fn normalize_link(left: String, right: String) -> (String, String) {
    if left <= right {
        (left, right)
    } else {
        (right, left)
    }
}

fn dedup_placements(placements: &mut Vec<Placement>) {
    let mut unique: Vec<Placement> = vec![];
    for placement in placements.drain(..) {
        if let Some(existing) = unique.iter_mut().find(|p| p.node == placement.node) {
            if placement.by == "you" {
                existing.by = "you".into();
            }
        } else {
            unique.push(placement);
        }
    }
    *placements = unique;
}

fn merge_link((left, right): &Link, from: &str, into: &str) -> Option<Link> {
    if left == from {
        Some(normalize_link(into.into(), right.clone()))
    } else if right == from {
        Some(normalize_link(left.clone(), into.into()))
    } else {
        None
    }
}

fn is_open(state: &str) -> bool {
    matches!(state, "agent" | "working" | "user")
}

fn nearest<'a>(id: &str, values: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    values
        .map(|candidate| (candidate, edit_distance(id, candidate)))
        .filter(|(_, distance)| *distance <= 3)
        .min_by(|(a, da), (b, db)| da.cmp(db).then_with(|| a.cmp(b)))
        .map(|(candidate, _)| candidate)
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

const HUE_START: f64 = 25.0;
/// Extra hue, in leaf widths, between neighbouring leaves whose paths part at this index:
/// different top-level branches, then different groups inside one branch, then one level down.
const SIBLING_GAPS: [f64; 3] = [1.5, 0.8, 0.4];
/// OKLCH lightness at depth 1 and the step down per level: deeper nodes are darker.
const BG_LIGHTNESS: (f64, f64) = (0.58, 0.07);
const TEXT_LIGHTNESS: (f64, f64) = (0.86, 0.07);

/// Node colour in OKLCH: its ring hue, darkened one step per nesting level.
fn node_colour(hue: f64, depth: usize, lightness: (f64, f64), chroma: f64) -> String {
    let level = depth.saturating_sub(1).min(4) as f64;
    oklch_hex(lightness.0 - lightness.1 * level, chroma, hue % 360.0)
}

/// OKLCH → sRGB hex, reducing chroma until the colour fits the sRGB gamut.
fn oklch_hex(l: f64, c: f64, hue_degrees: f64) -> String {
    let h = hue_degrees.to_radians();
    let mut chroma = c;
    loop {
        let (a, b) = (chroma * h.cos(), chroma * h.sin());
        let l_ = (l + 0.396_337_777_4 * a + 0.215_803_757_3 * b).powi(3);
        let m_ = (l - 0.105_561_345_8 * a - 0.063_854_172_8 * b).powi(3);
        let s_ = (l - 0.089_484_177_5 * a - 1.291_485_548 * b).powi(3);
        let linear = [
            4.076_741_662_1 * l_ - 3.307_711_591_3 * m_ + 0.230_969_929_2 * s_,
            -1.268_438_004_6 * l_ + 2.609_757_401_1 * m_ - 0.341_319_396_5 * s_,
            -0.004_196_086_3 * l_ - 0.703_418_614_7 * m_ + 1.707_614_701 * s_,
        ];
        if linear.iter().all(|v| (-0.000_1..=1.000_1).contains(v)) || chroma <= 0.0 {
            let gamma = |v: f64| {
                let v = v.clamp(0.0, 1.0);
                let srgb = if v <= 0.003_130_8 {
                    12.92 * v
                } else {
                    1.055 * v.powf(1.0 / 2.4) - 0.055
                };
                (srgb * 255.0).round() as u8
            };
            return format!(
                "#{:02x}{:02x}{:02x}",
                gamma(linear[0]),
                gamma(linear[1]),
                gamma(linear[2])
            );
        }
        chroma -= 0.005;
    }
}

fn contrast_luminance(hex: &str) -> f64 {
    let value = u32::from_str_radix(&hex[1..], 16).unwrap();
    let r = ((value >> 16) & 0xff) as f64 / 255.0;
    let g = ((value >> 8) & 0xff) as f64 / 255.0;
    let b = (value & 0xff) as f64 / 255.0;
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

#[cfg(test)]
mod tests {
    use super::*;

    fn members() -> Vec<TreeMember> {
        vec![
            TreeMember {
                id: "x:p1".into(),
                kind: "exchange",
                n: 1,
                changed_n: 1,
                state: None,
            },
            TreeMember {
                id: "x:p2".into(),
                kind: "exchange",
                n: 2,
                changed_n: 2,
                state: None,
            },
            TreeMember {
                id: "work".into(),
                kind: "item",
                n: 1,
                changed_n: 3,
                state: Some("user".into()),
            },
            TreeMember {
                id: "split-child".into(),
                kind: "item",
                n: 2,
                changed_n: 2,
                state: Some("user".into()),
            },
            TreeMember {
                id: "active".into(),
                kind: "item",
                n: 2,
                changed_n: 2,
                state: Some("working".into()),
            },
        ]
    }

    fn event(op: &str, by: &str, fields: Value) -> Value {
        let mut value = json!({"v":2,"kind":"tree","op":op,"by":by,"at":{"n":1,"promptId":"p1"}});
        for (key, field) in fields.as_object().unwrap() {
            value[key] = field.clone();
        }
        value
    }

    fn replay(events: &[Value]) -> TreeState {
        TreeState::replay(events, &["p1".into(), "p2".into()], &members())
    }

    fn fingerprint(state: &TreeState) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        state.canonical().to_string().hash(&mut hash);
        state.anomalies.hash(&mut hash);
        state.last_n.hash(&mut hash);
        hash.finish()
    }

    #[test]
    fn seeded_seek_round_trips_through_every_operation_and_author() {
        let mut seed = 17331u64;
        let mut sample = |limit: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            ((seed >> 32) as usize) % limit
        };
        let mut coverage = HashSet::new();
        for _ in 0..240 {
            let mut state = replay(&[]);
            let mut records = vec![];
            let mut expected = vec![fingerprint(&state)];
            let mut record = |state: &mut TreeState, op, by, fields| {
                let mut e = event(op, by, fields);
                e["v"] = json!(3);
                state.prepare_record(&mut e, 1).unwrap();
                coverage.insert((op, by));
                let undo = e["undo"].clone();
                records.push(e);
                expected.push(fingerprint(state));
                undo
            };
            for id in ["a", "b", "c"] {
                record(&mut state, "add-node", "you", json!({"id":id,"label":id}));
            }
            record(
                &mut state,
                "place",
                "you",
                json!({"member":"work","node":"a"}),
            );
            let pinned_undo = record(
                &mut state,
                "place",
                "model",
                json!({"member":"work","node":"b"}),
            );
            assert_eq!(pinned_undo, json!({}));
            assert_eq!(state.anomalies.last().unwrap()["kind"], "pinned-member");
            for i in 0..40 {
                let by = ["you", "agent", "model"][sample(3)];
                let nodes = state.ordered_nodes();
                let id = nodes[sample(nodes.len())].id.clone();
                let parent = ["a", "b", "c"][sample(3)];
                let member = ["work", "active", "x:p1"][sample(3)];
                let (op, f) = match sample(9) {
                    1 => ("rename", json!({"id":id,"label":format!("Label {i}")})),
                    2 if id.starts_with('n') => (
                        "move-node",
                        json!({"id":id,"parent":(sample(2)==0).then_some(parent)}),
                    ),
                    3 if id.starts_with('n') => ("merge", json!({"from":id,"into":parent})),
                    4 if id.starts_with('n') => ("remove-node", json!({"id":id})),
                    5 => ("place", json!({"member":member,"node":id})),
                    6 => ("unplace", json!({"member":member,"node":id})),
                    7 if id != parent => ("link", json!({"node":id,"other":parent})),
                    8 if by != "model" => (
                        "focus",
                        json!({"nodes":if sample(2)==0 { vec![id, parent.into()] } else { vec![] }}),
                    ),
                    _ => (
                        "add-node",
                        json!({"id":format!("n{i}"),"label":format!("Node {i}"),"parent":parent}),
                    ),
                };
                record(&mut state, op, by, f);
            }
            let mut cursor = replay(&records);
            assert_eq!(cursor.revision(), records.len());
            for revision in (0..=records.len()).rev() {
                cursor.seek(revision).unwrap();
                assert_eq!(
                    fingerprint(&cursor),
                    expected[revision],
                    "rewind to {revision}"
                );
            }
            for _ in 0..12 {
                let revision = sample(expected.len());
                cursor.seek(revision).unwrap();
                assert_eq!(
                    fingerprint(&cursor),
                    expected[revision],
                    "seek to {revision}"
                );
                assert_eq!(
                    fingerprint(&replay(&records[..revision])),
                    expected[revision]
                );
            }
        }
        for op in [
            "add-node",
            "rename",
            "move-node",
            "merge",
            "remove-node",
            "place",
            "unplace",
            "link",
            "focus",
        ] {
            for by in ["you", "agent", "model"] {
                assert!(
                    op == "focus" && by == "model" || coverage.contains(&(op, by)),
                    "{op} {by}"
                );
            }
        }
    }

    #[test]
    fn legacy_revisions_are_physical_but_keep_exchange_ordered_replay() {
        let mut rename = event("rename", "you", json!({"id":"topic","label":"Later"}));
        rename["at"] = json!({"n":2,"promptId":"p2"});
        let add = event("add-node", "you", json!({"id":"topic","label":"Original"}));
        let mut unanchored = event("focus", "you", json!({"nodes":[]}));
        unanchored["at"] = json!({"n":30});
        let records = [rename, add, unanchored];
        let mut cursor = replay(&records);
        assert_eq!(cursor.node("topic").unwrap().label, "Later");
        for revision in (0..=records.len()).rev() {
            cursor.seek(revision).unwrap();
            assert_eq!(
                fingerprint(&cursor),
                fingerprint(&replay(&records[..revision]))
            );
        }
        cursor.seek(1).unwrap();
        assert_eq!(cursor.anomalies[0]["kind"], "unknown-tree-id");
        cursor.seek(2).unwrap();
        assert!(cursor.anomalies.is_empty());
    }

    #[test]
    fn seek_past_stored_undo_mismatch_drops_the_anomaly() {
        let mut add = event("add-node", "you", json!({"id":"topic","label":"Topic"}));
        add["v"] = json!(3);
        add["undo"] = json!({});
        let mut cursor = replay(&[add]);
        assert_eq!(cursor.anomalies[0]["kind"], "undo-mismatch");
        cursor.seek(0).unwrap();
        assert!(cursor.anomalies.is_empty());
        assert!(cursor.nodes.is_empty());
        cursor.seek(1).unwrap();
        assert_eq!(cursor.anomalies[0]["kind"], "undo-mismatch");
        assert!(cursor.node("topic").is_some());
    }

    #[test]
    fn replay_validation_cycles_unknown_ids_soft_depth_and_retired_ids() {
        let state = replay(&[
            event("add-node", "you", json!({"id":"work","label":"Work"})),
            event(
                "add-node",
                "you",
                json!({"id":"engine","label":"Engine","parent":"work"}),
            ),
            event("move-node", "you", json!({"id":"work","parent":"engine"})),
            event("rename", "you", json!({"id":"engne","label":"Typo"})),
            event("remove-node", "you", json!({"id":"engine"})),
            event("add-node", "you", json!({"id":"engine","label":"Reused"})),
        ]);
        assert_eq!(state.nodes.len(), 1);
        assert!(state.nodes.contains_key("work"));
        assert_eq!(state.anomalies.len(), 3);
        assert!(
            state.anomalies[0]["detail"]
                .as_str()
                .unwrap()
                .contains("cycle")
        );
        assert!(
            state.anomalies[1]["detail"]
                .as_str()
                .unwrap()
                .contains("engine")
        );
        assert!(
            state.anomalies[2]["detail"]
                .as_str()
                .unwrap()
                .contains("cannot be reused")
        );

        let mut events = vec![];
        let mut parent = None;
        for id in ["a", "b", "c", "d"] {
            let mut fields = json!({"id":id,"label":id});
            if let Some(parent) = parent {
                fields["parent"] = json!(parent);
            }
            events.push(event("add-node", "you", fields));
            parent = Some(id);
        }
        let deep = replay(&events);
        assert_eq!(deep.nodes.len(), 4);
        assert_eq!(
            deep.anomalies
                .iter()
                .filter(|a| a["kind"] == "tree-depth")
                .count(),
            1
        );
    }

    #[test]
    fn merge_rename_move_retire_placements_and_focus_precedence() {
        let state = replay(&[
            event("add-node", "you", json!({"id":"plan","label":"Plan"})),
            event(
                "add-node",
                "you",
                json!({"id":"build","label":"Build","parent":"plan"}),
            ),
            event("add-node", "you", json!({"id":"misc","label":"Misc"})),
            event("rename", "you", json!({"id":"plan","label":"Planning"})),
            event("rename", "agent", json!({"id":"plan","label":"Reverted"})),
            event("move-node", "you", json!({"id":"build","parent":"misc"})),
            event("place", "you", json!({"member":"work","node":"misc"})),
            event("merge", "you", json!({"from":"misc","into":"plan"})),
            event("focus", "agent", json!({"nodes":["plan"]})),
            event("focus", "you", json!({"nodes":["plan"]})),
            event("focus", "you", json!({"nodes":[]})),
        ]);
        assert_eq!(state.node("plan").unwrap().label, "Planning");
        assert!(state.node("misc").is_none());
        assert_eq!(state.node("build").unwrap().parent.as_deref(), Some("plan"));
        assert!(state.retired.contains("misc"));
        assert_eq!(state.placements["work"][0].node, "plan");
        assert!(state.anomalies.iter().any(|a| a["kind"] == "user-rename"));
        let value = state.snapshot(&members(), &[]);
        assert_eq!(value["suggestedFocus"]["nodes"], json!(["plan"]));
        assert_eq!(value["focus"]["nodes"], json!([]));
        let focused = replay(&[
            event("add-node", "you", json!({"id":"plan","label":"Plan"})),
            event("focus", "agent", json!({"nodes":["plan"]})),
            event("focus", "you", json!({"nodes":["plan"]})),
        ])
        .snapshot(&members(), &[]);
        assert_eq!(focused["focus"]["by"], "you");
        assert_eq!(focused["focus"]["nodes"], json!(["plan"]));
        assert_eq!(focused["suggestedFocus"], Value::Null);
    }

    #[test]
    fn unresolved_anchors_fall_back_to_valid_numbers_and_out_of_range_events_are_ignored() {
        let mut fallback = event("add-node", "you", json!({"id":"valid","label":"Valid"}));
        fallback["at"]["promptId"] = json!("unknown-prompt");
        let mut invalid = event("add-node", "you", json!({"id":"invalid","label":"Invalid"}));
        invalid["at"]["n"] = json!(99);
        invalid["at"]["promptId"] = json!("unknown-prompt");
        let state = replay(&[fallback, invalid]);
        assert!(state.node("valid").is_some());
        assert!(state.node("invalid").is_none());
        assert!(state.anomalies.iter().any(|a| a["kind"] == "tree-anchor"));
    }

    #[test]
    fn malformed_parent_values_are_rejected_instead_of_treated_as_roots() {
        let mut malformed = event("add-node", "model", json!({"id":"child","label":"Child"}));
        malformed["parent"] = json!(42);
        let state = replay(&[malformed]);
        assert!(state.node("child").is_none());
        assert!(state.anomalies.iter().any(|a| {
            a["kind"] == "tree-invalid" && a["detail"].as_str().unwrap().contains("parent")
        }));
    }

    #[test]
    fn model_cannot_move_user_pinned_member_and_colors_stay_stable() {
        let state = replay(&[
            event("add-node", "you", json!({"id":"first","label":"First"})),
            event("add-node", "you", json!({"id":"second","label":"Second"})),
            event("place", "you", json!({"member":"work","node":"first"})),
            event("merge", "model", json!({"from":"first","into":"second"})),
            event("place", "model", json!({"member":"work","node":"second"})),
        ]);
        let value = state.snapshot(&members(), &[]);
        assert_eq!(value["anomalies"][0]["kind"], "pinned-member");
        let colors: Vec<_> = value["tree"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node["color"]["bg"].clone())
            .collect();
        assert_ne!(colors[0], colors[1]);
        assert_eq!(value["tree"][0]["color"]["bg"], colors[0]);
    }

    #[test]
    fn model_cannot_remove_a_subtree_with_user_pinned_members() {
        let state = replay(&[
            event("add-node", "you", json!({"id":"root","label":"Root"})),
            event(
                "add-node",
                "you",
                json!({"id":"child","label":"Child","parent":"root"}),
            ),
            event("place", "you", json!({"member":"work","node":"child"})),
            event("remove-node", "model", json!({"id":"root"})),
        ]);
        assert!(state.node("root").is_some());
        assert!(state.node("child").is_some());
        assert_eq!(state.nodes_for_member("work"), ["child"]);
        assert!(state.anomalies.iter().any(|a| a["kind"] == "pinned-member"));
    }

    #[test]
    fn merge_normalizes_links_before_deduplicating_them() {
        let state = replay(&[
            event("add-node", "you", json!({"id":"alpha","label":"Alpha"})),
            event("add-node", "you", json!({"id":"beta","label":"Beta"})),
            event("add-node", "you", json!({"id":"gamma","label":"Gamma"})),
            event("link", "you", json!({"node":"alpha","other":"beta"})),
            event("link", "you", json!({"node":"beta","other":"gamma"})),
            event("merge", "you", json!({"from":"alpha","into":"gamma"})),
        ]);
        let links = state.snapshot(&members(), &[])["links"].clone();
        assert_eq!(links, json!([{"node":"beta","other":"gamma"}]));
    }

    #[test]
    fn breadth_note_appears_past_sixteen_top_level_branches() {
        let breadth = |count: usize| {
            let events: Vec<_> = (0..count)
                .map(|index| {
                    event(
                        "add-node",
                        "you",
                        json!({"id":format!("b{index}"),"label":"B"}),
                    )
                })
                .collect();
            replay(&events).snapshot(&members(), &[])["anomalies"]
                .as_array()
                .is_some_and(|all| all.iter().any(|a| a["kind"] == "breadth"))
        };
        assert!(!breadth(16));
        assert!(breadth(17));
    }

    #[test]
    fn hue_ring_splits_leaves_evenly_gaps_branches_averages_parents_and_darkens_by_depth() {
        let add = |id: &str, parent: Option<&str>| {
            let mut fields = json!({"id":id,"label":id});
            if let Some(parent) = parent {
                fields["parent"] = json!(parent);
            }
            event("add-node", "you", fields)
        };
        let view = replay(&[
            add("a", None),
            add("a1", Some("a")),
            add("a2", Some("a")),
            add("b", None),
            add("c", None),
            add("c1", Some("c")),
            add("c1a", Some("c1")),
            add("c1b", Some("c1")),
            add("c2", Some("c")),
        ])
        .snapshot(&members(), &[]);
        let node = |id: &str| {
            view["tree"]
                .as_array()
                .unwrap()
                .iter()
                .find(|node| node["id"] == id)
                .unwrap()
                .clone()
        };
        let hue = |id: &str| node(id)["color"]["hue"].as_f64().unwrap();
        // Leaves in preorder: a1 a2 | b | c1a c1b — evenly spaced inside a branch, wider across.
        let step = hue("a2") - hue("a1");
        assert!(step > 0.0);
        assert!((hue("c1b") - hue("c1a") - step).abs() < 1e-9);
        assert!(hue("b") - hue("a2") > step * 1.5);
        assert!(hue("c1a") - hue("b") > step * 1.5);
        // A parent sits at the mean of its children; a leaf root keeps its own slot.
        assert!((hue("a") - (hue("a1") + hue("a2")) / 2.0).abs() < 1e-9);
        assert!((hue("c1") - (hue("c1a") + hue("c1b")) / 2.0).abs() < 1e-9);
        assert!((hue("c") - (hue("c1a") + hue("c2")) / 2.0).abs() < 1e-9);
        // Same hue, one level deeper: darker background and darker text.
        assert!(
            contrast_luminance(node("c")["color"]["bg"].as_str().unwrap())
                > contrast_luminance(node("c1")["color"]["bg"].as_str().unwrap())
        );
        assert!(
            contrast_luminance(node("c")["color"]["text"].as_str().unwrap())
                > contrast_luminance(node("c1")["color"]["text"].as_str().unwrap())
        );
        // Sibling groups inside a branch are set apart too, by less than branches are.
        let group_gap = hue("c2") - hue("c1b");
        assert!(
            group_gap > step * 1.5,
            "group gap {group_gap} vs step {step}"
        );
        assert!(group_gap < hue("b") - hue("a2"));
        // Every node gets its own background.
        let all: HashSet<_> = view["tree"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node["color"]["bg"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(all.len(), 9);
    }

    #[test]
    fn subtree_signals_count_open_items_and_split_blockers_once() {
        let state = replay(&[
            event("add-node", "you", json!({"id":"topic","label":"Topic"})),
            event(
                "add-node",
                "you",
                json!({"id":"sub","label":"Sub","parent":"topic"}),
            ),
            event("place", "you", json!({"member":"work","node":"sub"})),
            event("place", "you", json!({"member":"split-child","node":"sub"})),
            event("place", "you", json!({"member":"active","node":"sub"})),
            event("place", "you", json!({"member":"x:p1","node":"topic"})),
        ]);
        let value = state.snapshot(
            &members(),
            &[TreeRelation {
                parent: "work".into(),
                child: "split-child".into(),
                rel: "split".into(),
                child_state: "user".into(),
            }],
        );
        let topic = &value["tree"][0]["signals"];
        assert_eq!(topic["waiting"], 2);
        assert_eq!(topic["owed"], 1);
        assert_eq!(topic["oldestOpen"], 1);
        assert_eq!(topic["lastActive"], 3);
        assert_eq!(topic["blocking"], 1);
        assert_eq!(value["untagged"]["exchanges"], 1);
    }
}
