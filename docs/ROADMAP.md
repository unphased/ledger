# Roadmap

The plan: steps, sequence and why. **Live state is not kept here**: each step names its
ledger item, and the ledger (pane hover, `agent-ledger show`) is the source of truth for where
it stands. Item ids are immutable once raised. References use `<session>/<id>` (the session
that raised it; continuations share it), e.g. `bd01c6eb/ontology-engine`.

```mermaid
flowchart LR
  A2a["2a view-model → engine"] --> L1[land 2a]
  A2b["2b topic tree engine"] --> L2[land 2b after 2a]
  L1 --> L2
  L2 --> S[seed tree]
  L1 --> C2c["2c semantic view + minimap + pivots"]
  L2 --> C2c
  C2c --> D2d["2d provenance view"]
  L1 --> TTE["time travel: engine --at"]
  TTE --> TTU["time travel UI: strands first"]
  L1 --> PI3["Pi spike 3: extension"]
```

## Thin-out and ontology track

| Step | Scope | Ledger item |
| --- | --- | --- |
| 1 | One engine: Rust only, the TS/jq engine deleted | (done before items existed) |
| 2a | View-model into the engine JSON: `items[].events`, `turns[].items`, `items[].turns`, `turns[].hasTrailer`, `threads`, `exchange --json` segments; `api` 2; no visible change | `bd01c6eb/view-model-2a` |
| 2b | Topic tree engine (ONTOLOGY.md): tree events, ops, pinning, colours, signals, focus, `tree` CLI incl. the since-removed `tree auto`; `api` 3 | `bd01c6eb/ontology-engine` |
| seed | Used `tree auto --dry-run` on the live session, then checked and applied (historical; regrouping now uses explicit `tree op` edits) | `bd01c6eb/seed-topic-tree` |
| 2c | Pane: semantic view with exchanges/items toggle, minimap replacing tag chips, anchored pivots, semantic pointed-row cue | `bd01c6eb/ontology-pane` |
| 2d | Provenance view: forest of `from` edges, absorbed leaves, roll-ups, `×n` sizes | `bd01c6eb/provenance-view` |
| time travel (core) | Engine `show --at N[·K]`: any snapshot as of a point, by replay cut-off; positions exposed on tree events. A core capability. | `bd01c6eb/time-travel-engine` |
| time travel (UI) | The cursor and scrub experience: attempted in **strands** first; the harness pane only if it earns its place | `bd01c6eb/time-travel` |

**Why this order:** 2a and 2b touch different code (pane vs. a new engine module), so they run in
parallel and merge mechanically. 2c rewrites the pane, so it waits for both. 2d and the time-travel
UI reuse 2c's multi-view framework. The time-travel core only needs 2a's positioned events.

## Other tracks

| Step | Ledger item |
| --- | --- |
| Item size `×n` on item rows | `bd01c6eb/item-event-count` |
| Pi spike 3: extension (instruction, receipts, hide trailer lines) | `bd01c6eb/pi-spikes` |
| aghist ledger view | `bd01c6eb/aghist-ledger-view` |
| Publishing: name, marketplace.json | `bd01c6eb/oss-name`, `bd01c6eb/marketplace-json` |

## Landing rule

`scripts/land <worktree>`: merge --no-ff into master in a staging worktree, test the merge,
install its binary, then fast-forward master to the merge commit. The binary goes first because the mod reloads itself on file change and a new engine
is safe with an old mod, but not the reverse. Bump `API_LEVEL` and the pane's `ENGINE_API`
together.
