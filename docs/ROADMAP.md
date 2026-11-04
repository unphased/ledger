# Roadmap

One page: what is running and what comes next. Design lives in DESIGN.md and ONTOLOGY.md, and
data formats in JSON.md and TRAILER.md. Update this page when a job starts, lands or parks.

```mermaid
flowchart LR
  A2a["2a view-model → engine<br/>(running)"] --> L1[land 2a]
  A2b["2b topic tree engine<br/>(done, on branch)"] --> L2[land 2b after 2a]
  L1 --> L2
  L2 --> S[seed tree: tree auto]
  L2 --> C2c["2c semantic view + minimap + pivots"]
  L1 --> C2c
  C2c --> D2d["2d provenance view"]
  C2c --> TT["time travel cursor"]
  L1 --> PI3["Pi spike 3: extension"]
```

## Thin-out and ontology track

| Job | Scope | State |
| --- | --- | --- |
| 1 | One engine: Rust only, TS/jq engine deleted | done |
| **2a** | View-model into the engine JSON: `items[].events`, `turns[].items`, `items[].turns`, `turns[].hasTrailer`, `threads`, `exchange --json` segments (replaces pane regex parsing); `api` 2; no visible change | running (`~/ledger-wt/2a`) |
| **2b** | Topic tree engine per ONTOLOGY.md: tree events in the log, ops, pinning, colours (hue per branch, shade per depth), signals, focus, `tree` CLI incl. `tree auto` via a configured model command; `api` 3 | done on branch `job-2b`; lands after 2a |
| seed | `tree auto --dry-run` on the live session, check, apply | after 2b lands |
| **2c** | Pane: semantic view (home) with exchanges/items toggle, minimap replacing tag chips, pivots anchored on the member, old tag UI removed, semantic pointed-row cue (notes: `~/ledger-wt/job-2c-brief-notes.md`) | after 2a and 2b |
| **2d** | Provenance view: forest of `from` edges, absorbed items as closed leaves, roll-ups per root, `×n` sizes | after 2c; design section pending |
| time travel | Engine `show --at N[·K]`; pane time cursor in the Threads list (items and provenance as of the cursor; tree current by default, as-known-then as a toggle) | after 2c; design section pending |

## Other tracks

| Item | State |
| --- | --- |
| Item size `×n` on item rows | small; after 2a |
| Pi spike 3: Pi extension (instruction, receipts, hide trailer lines) | after 2a (needs the view-model JSON) |
| aghist ledger view | parked |
| Publishing: name, marketplace.json | waits on the name decision |

## Landing rule

`make land WT=<worktree>`: job tests, then install that worktree's binary, then fast-forward
master. The binary goes first because the mod reloads itself on file change and a new engine
is safe with an old mod, but not the reverse. Bump `API_LEVEL` and the pane's `ENGINE_API`
together.
