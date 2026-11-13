# Ledger ontology: topic tree, provenance, focus

Status: **approved for build (2026-11-04)**; decisions recorded under "Decisions". Thin-out step 2b (moving tags into the engine) builds this,
not today's flat tags.

**Tags are the nodes.** This is not a replacement for tagging: the existing tag core (and
what the frontends already do with it) becomes a mind map: tags gain parent edges, the
person curates it by hand, and the agent auto-tunes it by proposing diffs.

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

- **Nodes are tags:** `{id, label, parent, color}`. `id` is stable (kebab-case, never reused), while `label` may change. The tree is shallow: 2–3 levels below a session root. Optional cross-links between nodes make it a mind map rather than a strict tree.
- **Membership stays many-to-many**, as tags are today: an item or exchange may carry several nodes, and stripes and hover keep working unchanged.
- **Coverage is not enforced.** Untagged items and exchanges are allowed. They render without colour and count as `untagged` at the root. A hands-off person can leave them; an auto-tuning agent may choose to gather leftovers under a prudent `misc` node. Roll-up counts count a member once per subtree.

### Colour encodes position

Every node has its own colour on one hue ring in OKLCH (perceptually even):

- **Leaves split the ring:** the tree is flattened in preorder (the order it renders in) and
  its leaf nodes take equal slices of the hue circle. Neighbouring leaves get an extra gap set by
  where their paths part: 1.5 slices between top-level branches, 0.8 between groups inside a
  branch, 0.4 one level further down, none under the same parent, so families read apart.
- **Parents sit between their children:** a node's hue is the mean of its leaves' hues.
- **Depth darkens:** each nesting level is one lightness step darker, so intermediate nodes
  sit brighter than the leaves beneath them.
- **Members wear their node's colour** on their leading token; untagged content has none.
- **Trade-off:** hues re-spread when leaves are added or removed (even spacing over stability).
  Past 16 top-level branches the view shows a soft note (`colours get subtle; consider merging`).
- **Granularity:** exchanges are placed as wholes. An item's nodes are independent of the nodes of the exchange that raised it.

### Continuity with today's tags

| Today | In the ontology |
| --- | --- |
| `<sid>.tags.json`, inherited by continued sessions | tree events in the session log, inherited the same way |
| a fixed palette colour per tag (least-used first) | hue per top-level branch, shade per depth (see "Colour encodes position") |
| band chips: pin keeps members' sections open; `×` removes | chips for focused nodes: pinning a chip sets focus |
| the tag-axis input ("tag by… build vs plan") | regroup by axis: the model proposes a diff, not a rewrite |
| auto-tag mode with a reviewed set | incremental placement, same reviewed-set bookkeeping |
| `ledger` tool `tags` / `set_tags` | agent tree operations: add, rename, move, merge, place |
| stripes, tag hover scopes, strong background on the pointed tag | unchanged: a stripe per node, same hover spec |

2b first ports the tag core into the engine unchanged, then adds parent edges, tree operations, focus and signals on top.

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
  Whole-tree regrouping happens only when asked, through an axis prompt (`agent-ledger tree <s> auto --axis TEXT`).
  The pane no longer has an axis input (removed in job 2c); ask the agent in chat. See SEMANTIC.md for the open design.
- **Diffs, not rewrites:** the model returns operations (`place`, `add-node`, `rename`,
  `merge`, `move`), and the engine validates them. Unknown ids and cycles are rejected;
  depth beyond 3 is accepted with a `tree-depth` anomaly, because 3 is a soft limit.
- **Pinning:** a member placed `by: you` is never moved by the model. Merges and
  renames by the person are final.
- **Model calls** go through a configured command (default `claude -p --model haiku`), so the
  engine holds no credentials.

## 6. Storage and JSON

- **Events** (`v:2`, `kind: tree`) are appended to the session log alongside amends:
  `add-node`, `rename`, `move-node`, `merge`, `remove-node`, `place`, `unplace`, `link`,
  and `focus`. Each has `by: you|agent|model` and an `at` anchor including the prompt UUID.
  Exchange members are addressed as `x:<promptId>`; item members use their item id. A link
  joins two node ids.
- **Lineage:** continuation sessions inherit the parent's tree events, like amends.
- **Snapshot** (additive, bumps `api`):
  - `tree: [{id, label, parent, color, depth, signals}]`;
  - `exchanges[].nodes`, `items[].nodes`, `links: [{node, other}]`;
  - `focus: {nodes, by}`, `suggestedFocus`, and root `untagged` item/exchange counts.
- **No migration:** old flat tags are dropped; the tree starts fresh.

## 7. Views: semantic first, other topologies as pivots

The topic map is meant to become the **first port of call**: you navigate by meaning, and
items and exchanges both hang off the nodes they belong to. The other two topologies remain
as alternative views over the same members:

```mermaid
flowchart LR
  S["Semantic view (default)<br/>nodes → items + exchanges"] <-->|pivot on a member| T["Time view<br/>threads → exchanges → turns"]
  S <-->|pivot on a member| P["Provenance view<br/>parent → children / absorbed"]
  T <--> P
```

- **Semantic view:** the tree with roll-up counts (`○ 3 ◐ 1 ↩ 4`) and member lists under each node.
  Pressing a node sets focus. Items and exchanges sit side by side under their nodes.
- **Time view:** today's Threads list. **Provenance view:** an item's ancestry and descendants.
- **Pivoting:** from any member in one view, switch to another view **anchored on that same
  member**, so you never lose your place. The first version is an instant switch that keeps the
  member in view; animated transitions between topologies are a later exploration.
- **Stripes and hover** carry over: a stripe per node in its tree colour, strong background for
  the pointed node, inverse for direct links, bold for second-order.

## 8. Provenance view (2d)

A third view, beside the semantic and chronological views, of **where work came from**.

```
○ thin-out-milestone #186 ×9            ← root, roll-up ○2 ↩1 ✓5
├ ✓ view-model-2a  #309 ×4   (split)
├ ○ ontology-pane  #297 ×6   (split)
└ ○ time-travel    #305 ×2   (split)
    └ ○ time-travel-engine #309 ×1 (split)
    ← absorbed: tags-to-engine ✗
```

- **Forest:** `from` gives each item at most one parent, so roots are the items raised on their own.
  Children are listed by relation (`split`, `followup`) in raising order. Absorbed items (`into`) hang
  under their absorber as closed leaves. An `into` edge that would form a loop is shown once and flagged.
- **Rows:** state glyph, id, `#raised`, size `×n` (the turns that changed it), and the relation kind.
- **Roll-ups per subtree:** open/working/waiting/closed counts and the last-active exchange,
  computed by the engine (`provenance` in the full snapshot).
- **Interaction:** expand/collapse per subtree; an "open subtrees only" filter; pivots from and to
  the semantic and chronological views anchored on the item; hover follows as everywhere.

## Decisions (review, 2026-11-04)

- **No migration** of old flat tags; the tree starts fresh and the old tag code paths are removed.
- **The semantic view is home**, with a toggle for listing **exchanges** or **items** under each node.
- **The minimap replaces the tag chips:** a mini tree in the band with the same shape and colours. It stays
  visible in the chronological view (threads plus items, combined as today) and lights up on hover,
  so the semantic colouring is always felt while browsing.
- **Depth:** a soft limit of 3 (beyond it the pane suggests merging). **Focus:** per session. **Suggested focus:**
  shown only when no focus is set.
- **Editing semantics:** merging moves the source node's children and memberships to the target,
  rewrites cross-links, and retires the source id. Removing a node removes its subtree and
  memberships and retires every removed id. A user's rename cannot be overwritten by an
  agent/model rename. An empty focus clears that author's focus; a nonempty user focus hides
  agent suggestions until the user clears it.
- **Build split:** 2b = engine (tree data, operations, focus, signals, model diffs, CLI, JSON);
  2c = pane (semantic view, toggle, minimap, pivots, old tag UI removed), after 2a lands.
