# Semantic tree: open design

Status: proposal, 2026-11-13. Collects the undecided parts of the topic tree (items
`trailer-node-design`, `place-at-raise`, `auto-placement-regression`,
`node-colour-collision`, `semantic-open-first`, `semantic-both-mode`,
`semantic-map-popup`). Decisions marked **(you)** need the
person's call; the rest are recommendations.

## Where it stands

See the [topic-tree audit log](TREE-LOG.md) for revision playback, batches, and retraction.

| Part | Today |
| --- | --- |
| Engine | Tree events in the side log: `add`, `rename`, `move`, `merge`, `remove`, `place`, `unplace`, `link`, `focus`. |
| Placement | Nothing places automatically. Since job 2c the per-turn auto-tagging is gone. Receipts list `Unplaced:` items, and the agent may run `tree op place`. |
| Pane, semantic tab | Tree with members. The top input takes `add id=Label` / `rename id=Label`. A row's move control places the member under one node (multi-membership: see Manual editing). |
| Pane, chrono | Collapsible `Topics` list, labels in their tinted colour. |
| Band | Icicle chip rows (level, height, scroll), `ctx:chain` breadcrumb line, hover-scroll cues. |

## How items get placed

```mermaid
flowchart LR
  A[agent raises item<br/>trailer node: id] -->|engine validates| P[place by: agent]
  A2[agent: new topic<br/>nodeLabel + under] --> N[add node by: agent] --> P
  U[person: pane picker] --> PU[place/unplace by: you, pinned]
  P --> R[receipt: + node, placements]
```

This proposal lets the agent that raises an item also place it in the trailer.
Existing model-authored placements still replay, but there is no model fallback.

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | Trailer `node` field | Any item event, and the final trailer for the exchange, may carry `node` (an id or a list). |
| D2 | Who grows the tree **(you)** | The trailer may create a node: `node:"new-id", nodeLabel:"…", under:"parent-id"`. The receipt flags it (`+ node`). Otherwise agents cram items into ill-fitting nodes rather than stop to run a command. |
| D3 | Reassignment | A later `node` replaces the agent's and the model's placements of that member, never yours. A clash with yours raises an anomaly. |
| D4 | Safety nets | An `unknown-node` anomaly names the closest id. `Unplaced:` stays in receipts. |

## Colour channels **(you)**

Topic hues use the whole colour wheel, so some topics land on the orange and yellow of
"on you" and "working". Proposed rule:

- **State** owns the glyph's text colour, everywhere.
- **Topic** owns rails, chip backgrounds and topic-list labels: places where no state
  glyph sits beside it. Item ids beside a state glyph stay plain.

## Manual editing (pane)

The command box (`add id=Label`) goes. Instead:

- **Edit topics** on any row opens a short list of nodes with checkboxes. It adds or
  removes memberships, and multi-membership is the norm. Pending pane job: move adds a
  membership instead of replacing them all.
- **+ topic under X** takes a plain label; the id is derived (kebab case, made unique).
- **Rename** inline on the node row.
- **Regroup** ("by build vs plan") happens in chat: when asked, the agent inspects
  the tree and makes explicit `tree op` edits. The pane has no natural-language box.

## Viewing

| View | Proposal |
| --- | --- |
| Semantic tab | Open items first under each node (`semantic-open-first`). Exchanges with their items nested (`semantic-both-mode`) later. |
| Band | The compact map: icicle rows plus the chain line. Hover highlights through shared groups, click reveals. Hover cannot scroll it (no code runs on hover). |
| Full map | A pane popup drawn as a kitty image with a `Client` overlay, like the priority plot, for precise picking and panning. Spike first (`semantic-map-popup`). |

## Build order

1. Trailer `node` (D1, D3, D4) in the engine, receipts and docs; pane shows placements.
2. Node creation from the trailer (D2), if you say yes.
3. Colour rule across pane and band.
4. Manual editor: picker, new topic, inline rename. The command box goes.
5. Map popup spike, then the full map.

## Questions

1. D2: may a trailer create nodes, flagged in the receipt?
2. Colour channels: state on glyphs only, topic on rails, chips and lists only?
3. Manual editing: checkbox picker as above, or something else?
