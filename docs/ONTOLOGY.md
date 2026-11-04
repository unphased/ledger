# Ledger ontology: topic tree, provenance, focus

Status: **draft for review**. Thin-out step 2b (moving tags into the engine) builds this,
not today's flat tags.

The ledger organises a session along three independent axes. None of them is a
priority field. What to work on next comes from a **focus** the person picks, aided by
**signals** the engine derives.

```mermaid
flowchart TB
  subgraph Topic["1 · Topic tree (what it's about)"]
    R[root] --> L[Ledger]
    R --> H[aghist]
    L --> LU[Pane UX]
    L --> LE[Engine]
  end
  subgraph Prov["2 · Provenance (where work came from)"]
    P1([thin-out-milestone]) -- split --> P2([ui-md])
    P3([topics-view]) -- into --> P4([ontology-next])
  end
  subgraph Time["3 · Time (exchanges, turns)"]
    X1[#279] --> X2[#280] --> X3[#281]
  end
  F{{focus}} -.-> LU
```

## 1. Topic tree

- **Nodes:** `{id, label, parent}`. `id` is stable (kebab-case, never reused), while `label` may change. The tree is shallow: 2–3 levels below a session root.
- **Watertight membership:** every item and every exchange has **exactly one primary node**. The tree partitions the session, so roll-up counts per node are exact and nothing falls through. Unclassified content sits in a visible `unsorted` node until it is placed.
- **Secondary links (optional):** a member may also *mention* other nodes. They are shown as dim cross-links and never counted in roll-ups. Today's overlapping tags become secondary links when migrated.
- **Granularity:** exchanges are placed as wholes. An item's node is independent of the node of the exchange that raised it.

## 2. Provenance

Already shipped (`from`/`rel`/`into`, see TRAILER.md). It is kept separate on purpose: a
split often crosses topics, for example engine work spun out of a pane discussion.
The tree never encodes provenance, and provenance never moves nodes.

## 3. Focus (stands in for priority)

- **Focus:** a set of node ids, recorded as an append-only `by: you` event.
  - **Effect in the pane:** it narrows to the focused subtrees (with the same `≡` gaps as item focus).
  - **Effect in receipts:** the next receipt carries `Focus: Pane UX, Engine`, so the agent orients to it.
- **Suggested focus:** the agent may record `by: agent` suggestions. The pane shows them dimmed
  (`suggested: Pane UX — 4 ↩ waiting, active today`). Any `by: you` focus overrides
  them until cleared.
- **Ordering inside a focus is not stored.** With a focus set, the agent proposes the next
  item in prose. No ranking field exists.

## 4. Derived signals (never authored)

Per node, computed by the engine from replay:

| Signal | Definition |
| --- | --- |
| `waiting` | open `user` items (↩) in the subtree |
| `owed` | open `agent` and `working` items |
| `oldestOpen` | the exchange of the oldest open item |
| `lastActive` | the latest exchange that touched any member |
| `blocking` | open items with an open `split` child waiting on the user |

They make the right focus obvious while browsing, and they cannot go stale.

## 5. Maintenance: stability first

```mermaid
sequenceDiagram
  participant E as engine
  participant M as model (configured command)
  participant U as person
  E->>M: new exchange/item + current tree (ids, labels)
  M-->>E: diff: place X under node, maybe add node
  E->>E: append tree events (by: model)
  E-->>U: receipt/pane shows the change
  U->>E: move/rename/merge (by: you, pinned)
```

- **Incremental placement:** each new exchange or item is classified as it appears.
  Whole-tree regrouping happens only when asked, through an axis prompt, as the tag-axis input works today.
- **Diffs, not rewrites:** the model returns operations (`place`, `add-node`, `rename`,
  `merge`, `move`), and the engine validates them. Unknown ids are rejected, and a cycle or a depth over 3 is rejected.
- **Pinning:** a member placed `by: you` is never moved by the model. Merges and
  renames by the person are final.
- **Model calls** go through a configured command (default `claude -p --model haiku`), so the
  engine holds no credentials.

## 6. Storage and JSON

- **Events** (`v:2`, `kind: tree`) are appended to the session log alongside amends:
  `add-node`, `rename`, `move-node`, `merge`, `place {member, node}`, `link {member, node}`,
  `focus {nodes}`, each with `by` and `at` (with prompt uuid).
- **Lineage:** continuation sessions inherit the parent's tree events, like amends.
- **Snapshot** (additive, bumps `api`):
  - `tree: [{id, label, parent, signals}]`;
  - `exchanges[].node`, `items[].node`, and optional `links: [nodeId]`;
  - `focus: {nodes, by}`, `suggestedFocus`.
- **Migration:** each existing tag becomes a top-level node, and each member's first tag becomes its
  primary node (the rest become links). Untagged content goes to `unsorted`.

## 7. Pane (after the engine work)

- **A Topics view beside the Threads list:** a tree with roll-up counts (`○ 3 ◐ 1 ↩ 4`) per
  node. Pressing a node sets focus, and members list under it.
- **Tag stripes become node colours:** primary node colour plus secondary links. The hover spec
  (strong background for the pointed node, inverse for direct links, bold for second-order) carries over.

## Open questions for review

1. Is depth 3 enough, or should it be unbounded?
2. Should exchanges be placed at all, or only items, with exchanges inheriting from their items?
3. Should focus persist across sessions (per project), or stay per session?
4. Should suggested focus be shown always, or only when no focus is set?
