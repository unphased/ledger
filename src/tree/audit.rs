use super::*;
use std::{collections::BTreeMap, hash::Hash};

mod retract;
pub use retract::RetractionTarget;
use retract::Touches;

type Before<T> = BTreeMap<String, Option<T>>;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Patch {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    nodes: Before<Node>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    placements: Before<Vec<Placement>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    links: Vec<(Link, Option<usize>)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_focus: Option<Option<Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_focus: Option<Option<Vec<String>>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    retired: BTreeMap<String, bool>,
}

impl Patch {
    fn for_operation(state: &TreeState, event: &Value) -> Self {
        let mut patch = Self::default();
        let id = event["id"].as_str().unwrap_or_default();
        match event["op"].as_str() {
            Some("add-node" | "move-node" | "rename") => patch.node(state, id),
            Some("place" | "unplace") => {
                if let Some(member) = event["member"].as_str() {
                    patch.placement(state, member);
                }
            }
            Some("link") => {
                if let (Some(left), Some(right)) = (event["node"].as_str(), event["other"].as_str())
                {
                    patch.link(state, normalize_link(left.into(), right.into()));
                }
            }
            Some("focus") => match event["by"].as_str() {
                Some("you") => patch.user_focus = Some(state.user_focus.clone()),
                Some("agent") => patch.agent_focus = Some(state.agent_focus.clone()),
                _ => (),
            },
            Some("merge" | "remove-node") => {
                let merge = event["op"] == "merge";
                let from = event["from"].as_str().unwrap_or_default();
                let removed = if merge {
                    HashSet::from([from.into()])
                } else {
                    state.subtree_ids(id)
                };
                for id in &removed {
                    patch.node(state, id);
                    patch.retired.insert(id.clone(), state.retired.contains(id));
                }
                if merge {
                    for node in state
                        .nodes
                        .values()
                        .filter(|node| node.parent.as_deref() == Some(from))
                    {
                        patch.node(state, &node.id);
                    }
                }
                for (member, placements) in &state.placements {
                    if placements.iter().any(|p| removed.contains(&p.node)) {
                        patch.placement(state, member);
                    }
                }
                for pair in state.links.keys() {
                    if removed.contains(&pair.0) || removed.contains(&pair.1) {
                        patch.link(state, pair.clone());
                        if merge
                            && let Some(to) =
                                merge_link(pair, from, event["into"].as_str().unwrap_or_default())
                            && to.0 != to.1
                        {
                            patch.link(state, to);
                        }
                    }
                }
                patch.links.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                patch.links.dedup();
                if state
                    .user_focus
                    .iter()
                    .flatten()
                    .any(|id| removed.contains(id))
                {
                    patch.user_focus = Some(state.user_focus.clone());
                }
                if state
                    .agent_focus
                    .iter()
                    .flatten()
                    .any(|id| removed.contains(id))
                {
                    patch.agent_focus = Some(state.agent_focus.clone());
                }
            }
            _ => (),
        }
        patch
    }

    fn node(&mut self, state: &TreeState, id: &str) {
        self.nodes.insert(id.into(), state.nodes.get(id).cloned());
    }

    fn placement(&mut self, state: &TreeState, member: &str) {
        self.placements
            .insert(member.into(), state.placements.get(member).cloned());
    }

    fn link(&mut self, state: &TreeState, pair: Link) {
        let order = state.links.get(&pair).copied();
        self.links.push((pair, order));
    }

    /// Keep only changed addresses; return the after-image at those same addresses.
    fn delta(&mut self, state: &TreeState) -> Self {
        fn diff<T: Clone + PartialEq>(
            before: &mut Before<T>,
            after: &HashMap<String, T>,
        ) -> Before<T> {
            before.retain(|key, value| value.as_ref() != after.get(key));
            before
                .keys()
                .map(|key| (key.clone(), after.get(key).cloned()))
                .collect()
        }
        fn focus(
            before: &mut Option<Option<Vec<String>>>,
            after: &Option<Vec<String>>,
        ) -> Option<Option<Vec<String>>> {
            if before.as_ref().is_some_and(|value| value != after) {
                Some(after.clone())
            } else {
                *before = None;
                None
            }
        }
        self.links
            .retain(|(pair, order)| *order != state.links.get(pair).copied());
        self.retired
            .retain(|id, retired| *retired != state.retired.contains(id));
        Self {
            nodes: diff(&mut self.nodes, &state.nodes),
            placements: diff(&mut self.placements, &state.placements),
            links: self
                .links
                .iter()
                .map(|(pair, _)| (pair.clone(), state.links.get(pair).copied()))
                .collect(),
            user_focus: focus(&mut self.user_focus, &state.user_focus),
            agent_focus: focus(&mut self.agent_focus, &state.agent_focus),
            retired: self
                .retired
                .iter()
                .map(|(id, value)| (id.clone(), !value))
                .collect(),
        }
    }

    fn apply(&self, state: &mut TreeState) {
        fn set<K: Clone + Eq + Hash, V: Clone>(
            map: &mut HashMap<K, V>,
            key: &K,
            value: &Option<V>,
        ) {
            if let Some(value) = value {
                map.insert(key.clone(), value.clone());
            } else {
                map.remove(key);
            }
        }
        for (id, value) in &self.nodes {
            set(&mut state.nodes, id, value);
        }
        for (id, value) in &self.placements {
            set(&mut state.placements, id, value);
        }
        for (pair, value) in &self.links {
            set(&mut state.links, pair, value);
        }
        for (id, retired) in &self.retired {
            if *retired {
                state.retired.insert(id.clone());
            } else {
                state.retired.remove(id);
            }
        }
        if let Some(value) = &self.user_focus {
            state.user_focus.clone_from(value);
        }
        if let Some(value) = &self.agent_focus {
            state.agent_focus.clone_from(value);
        }
    }

    fn in_context(&self, state: &TreeState) -> Self {
        Self {
            nodes: self
                .nodes
                .keys()
                .map(|id| (id.clone(), state.nodes.get(id).cloned()))
                .collect(),
            placements: self
                .placements
                .keys()
                .map(|id| (id.clone(), state.placements.get(id).cloned()))
                .collect(),
            links: self
                .links
                .iter()
                .map(|(pair, _)| (pair.clone(), state.links.get(pair).copied()))
                .collect(),
            user_focus: self.user_focus.as_ref().map(|_| state.user_focus.clone()),
            agent_focus: self.agent_focus.as_ref().map(|_| state.agent_focus.clone()),
            retired: self
                .retired
                .keys()
                .map(|id| (id.clone(), state.retired.contains(id)))
                .collect(),
        }
    }

    /// Only needed for legacy logs whose physical prefix replays in a different order.
    fn between(before: &TreeState, after: &TreeState) -> Self {
        let mut patch = Self::default();
        for id in before.nodes.keys().chain(after.nodes.keys()) {
            patch.node(before, id);
        }
        for id in before.placements.keys().chain(after.placements.keys()) {
            patch.placement(before, id);
        }
        for pair in before.links.keys().chain(after.links.keys()) {
            patch.link(before, pair.clone());
        }
        patch.links.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        patch.links.dedup();
        for id in before.retired.symmetric_difference(&after.retired) {
            patch
                .retired
                .insert(id.clone(), before.retired.contains(id));
        }
        patch.user_focus = Some(before.user_focus.clone());
        patch.agent_focus = Some(before.agent_focus.clone());
        patch
    }
}

#[derive(Clone)]
pub(super) struct Step {
    batch: String,
    legacy_key: Option<(String, String)>,
    is_retraction: bool,
    retracts: Option<usize>,
    touches: Touches,
    undo: Patch,
    redo: Patch,
    anomaly_prefix: usize,
    old_anomalies: Vec<Value>,
    new_anomalies: Vec<Value>,
    old_n: usize,
    new_n: usize,
}

fn legacy_key(event: &Value) -> Option<(&str, &str)> {
    if event["v"] != 2 || event.get("batch").is_some() {
        return None;
    }
    Some((event["at"]["promptId"].as_str()?, event["by"].as_str()?))
}

fn explicit_batch_id(event: &Value) -> Option<&str> {
    event["batch"]["id"]
        .as_str()
        .filter(|id| !id.is_empty() && !id.starts_with("legacy:") && !id.starts_with("unbatched:"))
}

impl TreeState {
    pub fn replay(events: &[Value], prompt_ids: &[String], members: &[TreeMember]) -> Self {
        let mut state = Self {
            nodes: HashMap::new(),
            retired: HashSet::new(),
            placements: HashMap::new(),
            links: HashMap::new(),
            user_focus: None,
            agent_focus: None,
            known_members: members.iter().map(|member| member.id.clone()).collect(),
            anomalies: vec![],
            last_n: 0,
            history: vec![],
            batches: HashMap::new(),
            revision: 0,
        };
        let records: Vec<_> = events
            .iter()
            .filter(|e| is_tree_record(e))
            .map(|e| (e, event_exchange(e, prompt_ids)))
            .collect();
        let mut records = records.as_slice();
        while let Some(&first) = records.first() {
            if first.0["v"] == 2 {
                // Keep v2's exchange-ordered replay (unresolved anchors reported first),
                // while revisions always count physical records. v3 never reorders.
                let count = records.iter().take_while(|(e, _)| e["v"] == 2).count();
                let (run, rest) = records.split_at(count);
                if run.windows(2).any(|pair| pair[0].1 > pair[1].1) {
                    state.replay_unordered_legacy(run);
                } else {
                    for &(event, anchor) in run {
                        state.replay_record(event, anchor, state.revision + 1);
                    }
                }
                records = rest;
            } else if first.0["op"] == "retract" {
                state.replay_retraction(first.0, first.1);
                records = &records[1..];
            } else {
                state.replay_record(first.0, first.1, state.revision + 1);
                records = &records[1..];
            }
        }
        state
    }

    fn replay_unordered_legacy(&mut self, run: &[(&Value, Option<usize>)]) {
        let history = std::mem::take(&mut self.history);
        let batches = std::mem::take(&mut self.batches);
        let base = self.clone();
        self.history = history;
        self.batches = batches;
        let mut sorted: Vec<_> = run.iter().copied().enumerate().collect();
        sorted.sort_by_key(|(index, (_, anchor))| (*anchor, *index));
        let mut order = vec![0; run.len()];
        for (rank, &(physical, _)) in sorted.iter().enumerate() {
            order[physical] = base.revision + rank + 1;
        }
        let mut max_order = base.revision;
        for (index, &(event, anchor)) in run.iter().enumerate() {
            if order[index] > max_order {
                max_order = order[index];
                self.replay_record(event, anchor, max_order);
                continue;
            }
            let mut next = base.clone();
            let mut touches = Touches::default();
            for &(physical, (event, anchor)) in &sorted {
                if physical > index {
                    continue;
                }
                let mut before = Patch::for_operation(&next, event);
                next.apply_historical(event, anchor, order[physical]);
                let after = before.delta(&next);
                let actual = Touches::from_step(&next, event, &before, &after);
                // A legacy op can write in exchange order even if its net physical
                // revision delta is empty (or its effect was previously invalid).
                if physical == index {
                    touches = actual;
                } else {
                    self.history[base.revision + physical]
                        .touches
                        .extend(&actual);
                }
            }
            let mut undo = Patch::between(self, &next);
            let redo = undo.delta(&next);
            let prefix = self
                .anomalies
                .iter()
                .zip(&next.anomalies)
                .take_while(|(a, b)| a == b)
                .count();
            touches.extend(&Touches::from_step(&next, event, &undo, &redo));
            let step = Step {
                batch: self.batch_id(event),
                legacy_key: legacy_key(event).map(|(prompt, by)| (prompt.into(), by.into())),
                is_retraction: false,
                retracts: None,
                touches,
                undo,
                redo,
                anomaly_prefix: prefix,
                old_anomalies: self.anomalies[prefix..].to_vec(),
                new_anomalies: next.anomalies[prefix..].to_vec(),
                old_n: self.last_n,
                new_n: next.last_n,
            };
            self.push(step);
            self.seek(self.revision + 1).expect("just added revision");
        }
    }

    fn replay_record(&mut self, event: &Value, anchor: Option<usize>, order: usize) {
        let undo = Patch::for_operation(self, event);
        let old_n = self.last_n;
        let prefix = self.anomalies.len();
        self.apply_historical(event, anchor, order);
        self.finish_step(event, undo, prefix, old_n, true, None);
    }

    fn apply_historical(&mut self, event: &Value, anchor: Option<usize>, order: usize) {
        let n = anchor.unwrap_or_else(|| event["at"]["n"].as_u64().unwrap_or(0) as usize);
        self.last_n = self.last_n.max(n);
        if anchor.is_none() {
            self.anomaly(
                n,
                "tree-anchor",
                event["id"].as_str(),
                "Tree event has no anchor resolving to an exchange in this session.",
            );
        } else if let Err(error) = self.apply_operation(event, n, order) {
            let kind = if error.starts_with("unknown node") {
                "unknown-tree-id"
            } else if error.starts_with("unknown member") {
                "unknown-tree-member"
            } else if error.contains("cycle") {
                "tree-cycle"
            } else {
                "tree-invalid"
            };
            let id = ["id", "node", "member", "from"]
                .iter()
                .find_map(|key| event[*key].as_str());
            self.anomaly(n, kind, id, error);
        }
    }

    /// Validate and apply one operation at the cursor. A successful write fills in engine undo.
    pub fn prepare_record(&mut self, event: &mut Value, n: usize) -> Result<(), String> {
        self.require_head()?;
        if event["v"] != 3 {
            return Err("new tree records require v:3".into());
        }
        let undo = Patch::for_operation(self, event);
        let old_n = self.last_n;
        let prefix = self.anomalies.len();
        self.apply_operation(event, n, self.revision + 1)?;
        self.last_n = old_n.max(n);
        event["undo"] = self
            .finish_step(event, undo, prefix, old_n, false, None)
            .expect("v3 undo");
        Ok(())
    }

    /// Apply one validated-format event to the cursor, without changing the supplied record.
    pub fn apply_event(&mut self, event: &Value, n: usize) -> Result<(), String> {
        if !is_tree_record(event) {
            return Err("expected a v:2 or v:3 kind:tree record".into());
        }
        let mut event = event.clone();
        event["v"] = json!(3);
        self.prepare_record(&mut event, n)
    }

    fn require_head(&self) -> Result<(), String> {
        if self.revision != self.history.len() {
            return Err("tree writes require the latest revision".into());
        }
        Ok(())
    }

    fn batch_id(&mut self, event: &Value) -> String {
        if event["v"] == 2 {
            // Preserve singleton ids as aliases for already-written compensations.
            // The first record's content-based id also anchors a group across forks.
            let hash = event
                .to_string()
                .bytes()
                .fold(0xcbf29ce484222325u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
                });
            let id = (1..)
                .map(|occurrence| format!("legacy:{hash:016x}:{occurrence}"))
                .find(|id| !self.batches.contains_key(id))
                .unwrap();
            let Some(key) = legacy_key(event) else {
                return id;
            };
            let start_id = format!("legacy:group:{}", id.trim_start_matches("legacy:"));
            self.batches.insert(id, self.revision..self.revision + 1);
            if let Some(previous) = self.history.last()
                && previous
                    .legacy_key
                    .as_ref()
                    .map(|(prompt, by)| (prompt.as_str(), by.as_str()))
                    == Some(key)
            {
                previous.batch.clone()
            } else {
                start_id
            }
        } else if let Some(id) = explicit_batch_id(event)
            && self.batches.get(id).is_none_or(|range| {
                range.end == self.revision
                    && self.history[range.start].is_retraction == (event["op"] == "retract")
            })
        {
            id.into()
        } else {
            format!("unbatched:{}", self.revision + 1)
        }
    }

    fn push(&mut self, step: Step) {
        debug_assert_eq!(self.revision, self.history.len());
        self.batches
            .entry(step.batch.clone())
            .or_insert(self.revision..self.revision)
            .end = self.revision + 1;
        self.history.push(step);
    }

    fn finish_step(
        &mut self,
        event: &Value,
        mut undo: Patch,
        prefix: usize,
        old_n: usize,
        check: bool,
        retracts: Option<usize>,
    ) -> Option<Value> {
        let redo = undo.delta(self);
        let encoded = (event["v"] == 3).then(|| json!(undo));
        if check
            && let Some(expected) = &encoded
            && event.get("undo") != Some(expected)
        {
            let n = event["at"]["n"].as_u64().unwrap_or(0) as usize;
            self.anomaly(
                n,
                "undo-mismatch",
                None,
                format!(
                    "Tree revision {} has an invalid or missing undo patch; using computed undo.",
                    self.revision + 1
                ),
            );
        }
        let mut touches = Touches::from_step(self, event, &undo, &redo);
        if let Some(target) = retracts {
            // The compensation also disables the original operation's semantic
            // writes, including any v2 writes shadowed in the physical delta.
            touches.extend(&self.history[target].touches);
        }
        let batch = self.batch_id(event);
        self.push(Step {
            batch,
            legacy_key: legacy_key(event).map(|(prompt, by)| (prompt.into(), by.into())),
            is_retraction: event["op"] == "retract",
            retracts,
            touches,
            undo,
            redo,
            anomaly_prefix: prefix,
            old_anomalies: vec![],
            new_anomalies: self.anomalies[prefix..].to_vec(),
            old_n,
            new_n: self.last_n,
        });
        self.revision += 1;
        encoded
    }

    pub fn revision(&self) -> usize {
        self.revision
    }

    /// Move the cursor in either direction using the in-memory delta for each crossed record.
    pub fn seek(&mut self, revision: usize) -> Result<(), String> {
        if revision > self.history.len() {
            return Err(format!(
                "tree revision {revision} is out of range (0..={})",
                self.history.len()
            ));
        }
        let mut history = std::mem::take(&mut self.history);
        while self.revision != revision {
            let forward = self.revision < revision;
            let index = if forward {
                self.revision
            } else {
                self.revision - 1
            };
            let step = &mut history[index];
            self.anomalies.truncate(step.anomaly_prefix);
            if forward {
                step.redo.apply(self);
                self.anomalies.extend_from_slice(&step.new_anomalies);
                self.last_n = step.new_n;
                self.revision += 1;
            } else {
                step.undo.apply(self);
                self.anomalies.extend_from_slice(&step.old_anomalies);
                self.last_n = step.old_n;
                self.revision -= 1;
            }
        }
        self.history = history;
        Ok(())
    }

    /// Canonical tree content (including authorship and order), independent of the cursor and diagnostics.
    pub fn canonical(&self) -> Value {
        let mut retired: Vec<_> = self.retired.iter().collect();
        retired.sort_unstable();
        json!({
            "nodes":self.ordered_nodes().into_iter().map(|node| json!({
                "id":node.id,"label":node.label,"parent":node.parent,"humanLabel":node.human_label
            })).collect::<Vec<_>>(),
            "retired":retired,"placements":self.placements,"links":self.ordered_links(),
            "userFocus":self.user_focus,"agentFocus":self.agent_focus,
        })
    }
}
