use super::*;

type Span = Range<usize>;

pub enum RetractionTarget<'a> {
    Batch(&'a str),
    Revision(usize),
}

#[derive(Clone, Eq, PartialEq, Hash)]
enum Entity {
    Node(String),
    Member(String),
    Link(Link),
    UserFocus,
    AgentFocus,
}

#[derive(Clone, Default)]
pub(super) struct Touches {
    writes: HashSet<Entity>,
    existence: HashSet<String>,
    references: HashSet<String>,
    structure: HashSet<String>,
    ancestors: HashSet<String>,
}

impl Touches {
    pub(super) fn from_step(state: &TreeState, event: &Value, undo: &Patch, redo: &Patch) -> Self {
        let mut touches = Self::default();
        let parent = |node: &Option<Node>| node.as_ref().and_then(|n| n.parent.clone());
        for (id, old) in &undo.nodes {
            touches.writes.insert(Entity::Node(id.clone()));
            let new = &redo.nodes[id];
            if old.is_some() != new.is_some() {
                touches.existence.insert(id.clone());
            }
            if old.is_some() != new.is_some() || parent(old) != parent(new) {
                touches.structure.insert(id.clone());
                touches.references.extend(parent(old));
                touches.references.extend(parent(new));
                // A later move on either path can make restoring the prior edge form a cycle.
                for (image, mut path) in [(undo, parent(old)), (redo, parent(new))] {
                    let mut seen = HashSet::new();
                    while let Some(id) = path {
                        if !seen.insert(id.clone()) {
                            break;
                        }
                        path = image
                            .nodes
                            .get(&id)
                            .map_or_else(|| state.node(&id).and_then(|n| n.parent.clone()), parent);
                    }
                    touches.ancestors.extend(seen);
                }
            }
        }
        for id in undo.retired.keys() {
            touches.writes.insert(Entity::Node(id.clone()));
            touches.existence.insert(id.clone());
        }
        for (pair, _) in &undo.links {
            touches.writes.insert(Entity::Link(pair.clone()));
            touches.references.extend([pair.0.clone(), pair.1.clone()]);
        }
        touches
            .writes
            .extend(undo.placements.keys().cloned().map(Entity::Member));
        for patch in [undo, redo] {
            for placement in patch.placements.values().flatten().flatten() {
                touches.references.insert(placement.node.clone());
            }
            if let Some(focus) = &patch.user_focus {
                touches.writes.insert(Entity::UserFocus);
                touches.references.extend(focus.iter().flatten().cloned());
            }
            if let Some(focus) = &patch.agent_focus {
                touches.writes.insert(Entity::AgentFocus);
                touches.references.extend(focus.iter().flatten().cloned());
            }
        }
        if !touches.writes.is_empty() && event["op"] == "merge" {
            touches
                .references
                .extend(event["into"].as_str().map(str::to_owned));
        }
        touches
    }

    pub(super) fn extend(&mut self, other: &Self) {
        self.writes.extend(other.writes.iter().cloned());
        self.existence.extend(other.existence.iter().cloned());
        self.references.extend(other.references.iter().cloned());
        self.structure.extend(other.structure.iter().cloned());
        self.ancestors.extend(other.ancestors.iter().cloned());
    }

    fn conflicts(&self, later: &Self) -> bool {
        !self.writes.is_disjoint(&later.writes)
            || !self.existence.is_disjoint(&later.references)
            || !self.references.is_disjoint(&later.existence)
            || !self.ancestors.is_disjoint(&later.structure)
            || !self.structure.is_disjoint(&later.ancestors)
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
            || explicit_batch_id(template).is_none_or(|id| self.batches.contains_key(id))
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
        self.check_retraction(&range, range.end..self.revision)?;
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

    fn check_retraction(&self, target: &Span, later: Span) -> Result<(), String> {
        // A tail target cannot already be retracted and has no later conflicts.
        if later.is_empty() {
            return Ok(());
        }
        let mut touches = Touches::default();
        for step in &self.history[target.clone()] {
            touches.extend(&step.touches);
        }
        let mut conflicts = vec![];
        let mut disabled = HashSet::new();
        for index in later.rev() {
            if disabled.contains(&index) {
                continue;
            }
            let later = &self.history[index];
            if let Some(retracted) = later.retracts {
                disabled.insert(retracted);
            }
            if touches.conflicts(&later.touches) {
                conflicts.push((index + 1).to_string());
            }
        }
        if target.clone().any(|index| disabled.contains(&index)) {
            return Err("retraction target includes an already retracted revision".into());
        }
        if !conflicts.is_empty() {
            conflicts.reverse();
            return Err(format!("conflicting revisions: {}", conflicts.join(", ")));
        }
        Ok(())
    }

    fn resolve_retraction(&self, event: &Value) -> Result<usize, String> {
        let id = explicit_batch_id(event).ok_or("missing or invalid retraction batch id")?;
        if !matches!(event["by"].as_str(), Some("you" | "agent")) {
            return Err("invalid retraction author".into());
        }
        let batch = event["retracts"]
            .as_str()
            .ok_or("missing retracts batch id")?;
        if batch == id {
            return Err("a retraction must target a prior batch".into());
        }
        let whose = self.batches.get(batch).ok_or("missing target batch")?;
        let offset = event["target"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n > 0 && *n <= whose.len())
            .ok_or("invalid retraction target index")?;
        let target = whose.start + offset - 1;
        // Check each compensation as it arrives, so a malformed suffix can never
        // invalidate an earlier cursor. A continuation sees only the outside suffix;
        // the intervening original records have just been compensated in reverse.
        let later = if let Some(group) = self.batches.get(id) {
            if group.end != self.revision
                || self.history[group.end - 1].retracts != Some(target + 1)
                || self.history[target + 1].batch != batch
            {
                return Err(
                    "retraction batch must be new or target consecutive revisions in reverse"
                        .into(),
                );
            }
            (self.history[group.start]
                .retracts
                .ok_or("invalid retraction batch")?
                + 1)..group.start
        } else {
            target + 1..self.revision
        };
        self.check_retraction(&(target..target + 1), later)?;
        Ok(target)
    }

    pub(super) fn replay_retraction(&mut self, event: &Value, anchor: Option<usize>) {
        if let Some(n) = anchor {
            match self.resolve_retraction(event) {
                Ok(target) => {
                    self.apply_retraction(event, n, target, true);
                }
                Err(error) => {
                    let old_n = self.last_n;
                    let prefix = self.anomalies.len();
                    self.last_n = self.last_n.max(n);
                    self.anomaly(n, "tree-invalid", None, error);
                    self.finish_step(event, Patch::default(), prefix, old_n, true, None);
                }
            }
        } else {
            self.replay_record(event, None, self.revision + 1);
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
