use super::*;

pub enum RetractionTarget<'a> {
    Batch(&'a str),
    Revision(usize),
}

#[derive(Clone, Default)]
pub(super) struct Touches {
    nodes: HashSet<String>,
    structural: HashSet<String>,
    ancestors: HashSet<String>,
}

impl Touches {
    pub(super) fn from_step(state: &TreeState, event: &Value, undo: &Patch, redo: &Patch) -> Self {
        let mut touches = Self::default();
        let parent = |node: &Option<Node>| node.as_ref().and_then(|n| n.parent.clone());
        for (id, old) in &undo.nodes {
            touches.nodes.insert(id.clone());
            let new = &redo.nodes[id];
            if old.is_some() != new.is_some() || parent(old) != parent(new) {
                touches.structural.insert(id.clone());
                // Both endpoints matter: a later move could make restoring the old
                // parent create a cycle, even when the direct endpoints don't overlap.
                let mut path = parent(old);
                while let Some(id) = path {
                    path = undo
                        .nodes
                        .get(&id)
                        .map_or_else(|| state.node(&id).and_then(|n| n.parent.clone()), parent);
                    touches.ancestors.insert(id);
                }
                let mut path = parent(new);
                while let Some(id) = path {
                    path = state.node(&id).and_then(|n| n.parent.clone());
                    touches.ancestors.insert(id);
                }
            }
        }
        for patch in [undo, redo] {
            touches.nodes.extend(patch.retired.keys().cloned());
            for (pair, _) in &patch.links {
                touches.nodes.extend([pair.0.clone(), pair.1.clone()]);
            }
            for placement in patch.placements.values().flatten().flatten() {
                touches.nodes.insert(placement.node.clone());
            }
            touches
                .nodes
                .extend(patch.user_focus.iter().flatten().flatten().cloned());
            touches
                .nodes
                .extend(patch.agent_focus.iter().flatten().flatten().cloned());
        }
        if !touches.nodes.is_empty() {
            for field in ["id", "from", "into", "parent", "node", "other"] {
                touches
                    .nodes
                    .extend(event[field].as_str().map(str::to_owned));
            }
        }
        touches
    }

    pub(super) fn inherit_nodes(&mut self, original: &Self) {
        self.nodes.extend(original.nodes.iter().cloned());
    }
}

impl Step {
    fn conflicts(&self, later: &Self) -> bool {
        let a = &self.touches;
        let b = &later.touches;
        !a.nodes.is_disjoint(&b.nodes)
            || !a.ancestors.is_disjoint(&b.structural)
            || !a.structural.is_disjoint(&b.ancestors)
            || self
                .undo
                .placements
                .keys()
                .any(|id| later.undo.placements.contains_key(id))
            || (self.undo.user_focus.is_some() && later.undo.user_focus.is_some())
            || (self.undo.agent_focus.is_some() && later.undo.agent_focus.is_some())
    }
}

impl TreeState {
    pub fn prepare_retraction(
        &mut self,
        template: &Value,
        n: usize,
        target: RetractionTarget<'_>,
    ) -> Result<Vec<Value>, String> {
        self.require_head()?;
        if template["v"] != 3
            || !is_tree_record(template)
            || !matches!(template["by"].as_str(), Some("you" | "agent"))
            || template["batch"]["id"].as_str().is_none_or(|id| {
                id.is_empty()
                    || id.starts_with("legacy:")
                    || id.starts_with("unbatched:")
                    || self.batches.contains_key(id)
            })
        {
            return Err(
                "compensating records require a new v3 batch authored by you or agent".into(),
            );
        }
        let range = match target {
            RetractionTarget::Batch(id) => self
                .batches
                .get(id)
                .cloned()
                .ok_or_else(|| format!("unknown tree batch {id:?}"))?,
            RetractionTarget::Revision(rev) if rev > 0 && rev <= self.revision => rev - 1..rev,
            RetractionTarget::Revision(rev) => {
                return Err(format!(
                    "tree revision {rev} is out of range (1..={})",
                    self.revision
                ));
            }
        };
        self.check_retraction(&range)?;
        let mut records = Vec::with_capacity(range.len());
        for target in range.rev() {
            let batch = &self.history[target].batch;
            let mut event = template.clone();
            event["op"] = json!("retract");
            event["retracts"] = json!(batch);
            event["target"] = json!(target - self.batches[batch].start + 1);
            event["undo"] = self.apply_retraction(&event, n, target, false);
            records.push(event);
        }
        Ok(records)
    }

    fn check_retraction(&self, range: &Range<usize>) -> Result<(), String> {
        // A tail target cannot already be retracted and has no later conflicts.
        if range.end == self.revision {
            return Ok(());
        }
        let mut conflicts = vec![];
        let mut disabled = HashSet::new();
        for index in (range.end..self.revision).rev() {
            if disabled.contains(&index) {
                continue;
            }
            let later = &self.history[index];
            if let Some(target) = later.retracts {
                disabled.insert(target);
            }
            if self.history[range.clone()]
                .iter()
                .any(|target| target.conflicts(later))
            {
                conflicts.push((index + 1).to_string());
            }
        }
        if range.clone().any(|index| disabled.contains(&index)) {
            return Err("retraction target includes an already retracted revision".into());
        }
        if !conflicts.is_empty() {
            conflicts.reverse();
            return Err(format!("conflicting revisions: {}", conflicts.join(", ")));
        }
        Ok(())
    }

    pub(super) fn replay_retraction(&mut self, records: &[(&Value, Option<usize>)]) {
        let result: Result<Vec<usize>, String> = (|| {
            let batch = records[0].0["retracts"]
                .as_str()
                .ok_or("missing retracts batch id")?;
            let batch = self.batches.get(batch).ok_or("missing target batch")?;
            let mut indexes = Vec::with_capacity(records.len());
            for &(event, n) in records {
                if n.is_none()
                    || event["op"] != "retract"
                    || !matches!(event["by"].as_str(), Some("you" | "agent"))
                    || event["retracts"] != records[0].0["retracts"]
                {
                    return Err("invalid retraction batch".into());
                }
                let index = event["target"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|n| *n > 0 && *n <= batch.len())
                    .ok_or("invalid retraction target index")?;
                indexes.push(batch.start + index - 1);
            }
            if indexes.windows(2).any(|pair| pair[0] != pair[1] + 1) {
                return Err("retraction targets must be contiguous and in reverse order".into());
            }
            self.check_retraction(&(*indexes.last().unwrap()..indexes[0] + 1))?;
            Ok(indexes)
        })();
        match result {
            Ok(indexes) => {
                for (&(event, n), target) in records.iter().zip(indexes) {
                    self.apply_retraction(event, n.unwrap(), target, true);
                }
            }
            Err(error) => {
                for &(event, n) in records {
                    let old_n = self.last_n;
                    let prefix = self.anomalies.len();
                    let n = n.unwrap_or_else(|| event["at"]["n"].as_u64().unwrap_or(0) as usize);
                    self.last_n = self.last_n.max(n);
                    self.anomaly(n, "tree-invalid", None, &error);
                    self.finish_step(event, Patch::default(), prefix, old_n, true, None);
                }
            }
        }
    }

    fn apply_retraction(&mut self, event: &Value, n: usize, target: usize, check: bool) -> Value {
        let old_n = self.last_n;
        let prefix = self.anomalies.len();
        let after = self.history[target].undo.clone();
        let before = after.in_context(self);
        after.apply(self);
        self.last_n = old_n.max(n);
        self.finish_step(event, before, prefix, old_n, check, Some(target))
            .unwrap()
    }

    pub fn batch_id_at(&self, revision: usize) -> Option<&str> {
        revision
            .checked_sub(1)
            .filter(|index| *index < self.revision)
            .map(|index| self.history[index].batch.as_str())
    }

    pub fn retracted_revisions(&self) -> HashSet<usize> {
        let mut disabled = HashSet::new();
        for (index, step) in self.history[..self.revision].iter().enumerate().rev() {
            if !disabled.contains(&(index + 1))
                && let Some(target) = step.retracts
            {
                disabled.insert(target + 1);
            }
        }
        disabled
    }
}
