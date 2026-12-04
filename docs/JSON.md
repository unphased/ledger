# Ledger JSON, v1 (API 4)

`agent-ledger show <s> --json` prints one snapshot. `watch` prints one snapshot
per change as NDJSON. Sessions are small, so full snapshots are cheap and
there's no diffing. `session.harness` is `"claude"` or `"pi"`. Claude session
and entry identifiers are UUIDs; Pi `session.id` is its header ID and Pi entry
IDs used by `promptId`, `startId`, `finalId`, and `lineId` are typically eight
hex characters. Consumers must treat source IDs as opaque strings, not validate
every ID as a UUID.

```json
{
  "v": 1,
  "api": 3,
  "session": { "id": "a183…", "harness": "claude", "transcript": "/…/a183….jsonl", "title": "Ledger as a task engine",
    "parents": [{ "id": "older-session", "transcript": "/…/older-session.jsonl" }] },
  "exchanges": [
    { "n": 1, "promptId": "…", "finalId": "…", "prompt": "first line of the prompt…",
      "gist": "…", "thread": "…", "pending": false, "nodes": ["engine"], "finalLast": "Last visible reply line",
      "turns": [
        { "k": 1, "trigger": "you", "startId": "…", "finalId": "…",
          "startTs": "2025-01-01T12:00:00Z", "finalTs": "2025-01-01T12:02:34Z",
          "gist": "…", "finalLast": "Last visible reply line", "hasTrailer": true,
          "items": [ { "id": "oss-name", "kind": "raised", "on": "user" } ],
          "inputs": [ { "uuid": "…", "kind": "you", "text": "A mid-turn question", "ts": "2025-01-01T12:01:00Z" } ] },
        { "k": 2, "trigger": "notification", "startId": "…", "finalId": "…", "hasTrailer": false, "items": [] }
      ] }
  ],
  "items": [
    { "id": "oss-name", "on": "user", "text": "Confirm agent-ledger as name",
      "nodes": ["engine"], "n": 120, "changedN": 122,
      "parents": [{"id":"thin-out-milestone","rel":"followup","n":120}],
      "children": [{"id":"ui-md","rel":"split","n":121}],
      "absorbed": [{"id":"topics-view","n":122}], "into": "ontology-next",
      "history": [ { "n": 120, "k": 1, "on": "user", "from": "thin-out-milestone", "rel": "followup" },
        { "n": 122, "k": 2, "on": "user", "text": "…" } ],
      "events": [ { "n": 120, "k": 1, "changes": [ { "kind": "raised", "on": "user", "from": "thin-out-milestone", "rel": "followup" } ] },
        { "n": 122, "k": 2, "changes": [ { "kind": "text", "text": "…" } ] } ],
      "turns": [ "120:1", "122:2" ] }
  ],
  "threads": [ { "label": "…", "exchanges": [ 1 ] } ],
  "tree": [
    { "id": "ledger", "label": "Ledger", "parent": null, "depth": 1,
      "color": { "fg": "#ffffff", "bg": "#8e3b46" },
      "signals": { "waiting": 1, "owed": 2, "oldestOpen": 120, "lastActive": 122, "blocking": 0 } },
    { "id": "engine", "label": "Engine", "parent": "ledger", "depth": 2,
      "color": { "fg": "#ffffff", "bg": "#9b525c" },
      "signals": { "waiting": 0, "owed": 1, "oldestOpen": 121, "lastActive": 122, "blocking": 0 } }
  ],
  "links": [{ "node": "engine", "other": "pane" }],
  "focus": { "nodes": ["ledger"], "by": "you" },
  "suggestedFocus": null,
  "untagged": { "items": 0, "exchanges": 2 },
  "anomalies": [ { "n": 122, "kind": "invalid-on", "id": "oss-name",
    "detail": "Item oss-name has invalid on value waiting; expected agent, working, user, done, or dropped." } ],
  "compactions": [ { "n": 40, "trigger": "auto", "preTokens": 167000, "postTokens": 12000 } ],
  "titles": [ { "n": 0, "title": "…", "by": "auto" } ]
}
```

## Recap items (Rust library)

```text
snapshot + ordered selected IDs + closing cutoff
  -> recap_view::recap_items -> waiting / open / recently closed
                            -> render_text() or serde JSON
```

`agent_ledger::recap_view::recap_items(snapshot: &serde_json::Value,
selected: &[String], closed_after: Option<u64>) -> RecapItems` projects an
already-replayed snapshot; no model-provided text or state is trusted.
`RecapItems` serializes `waiting`, `open`, `closed` arrays (each entry has
`id`, current `text`, and `state`), `more_waiting`, `more_open`, `more_closed`
counts, `invalid` IDs, and a `fallback` boolean. Waiting is `user`; open is
`agent` or `working`; closed retains `done` versus `dropped` in `state`.

Selections are whitespace-trimmed/collapsed, case-sensitive, and deduplicated
in first-seen order. Eligible selected items appear in that order within their
real section; all other eligible items are counted, not displayed. Unknown IDs
and closed IDs without a done/dropped history event strictly after the cutoff
are returned in `invalid` (normalized and deduplicated). `None` excludes all
closed items. A later text edit does not advance the closing exchange.

An empty/all-invalid selection falls back to up to 3 waiting, 5 open, and 5
recently closed items, most recently touched first by history `(n, k)`; missing
legacy turns count as zero, and ties preserve snapshot order. Invalid IDs are
still reported. `render_text()` always prints the three section headings,
`- id: text` lines (closed lines end in `[done]` or `[dropped]`), `- none` for
empty arrays, and `- +N more` only for positive counts, without a trailing newline.

## Snapshot fields

- **`session.parents`** is optional and appears only for continued Claude
  sessions. It lists ancestor sessions nearest first as `{id, transcript}`;
  their records and ledger logs are already included in the snapshot replay.
  Pi sessions are never Claude continuations.
- **Topic tree (API 3).** `tree` is a preorder list of active nodes with stable kebab-case
  ids, labels, nullable parent ids, one-based depth, engine-computed colours, and subtree
  `signals`. `color` is `{fg, bg, text, hue}`: every node has its own hue on one OKLCH ring
  (leaves split it evenly in preorder, with extra gaps between top-level branches and smaller
  ones between sibling groups; a parent takes the mean of its leaves), and each nesting level is one step darker. `bg` is the
  node's background, `fg` the text drawn on it, `text` the hue readable on the pane background.
  Hues re-spread when leaves are added or removed. More than sixteen top-level nodes adds a
  `breadth` anomaly with a consider-merging note. A depth beyond the soft limit 3 is accepted and adds `tree-depth`.
  `links` contains undirected `{node, other}` cross-links. `exchanges[].nodes` and
  `items[].nodes` are arrays and may be empty or contain multiple ids. Exchange member refs
  in tree events are `x:<promptId>`; item refs are the item id. `untagged` counts items and
  exchanges without a live placement at the conceptual root.
- **Focus.** `focus` is `{nodes, by}` for an active user focus, otherwise `{nodes:[],by:null}`.
  An agent's nonempty suggestion appears as `suggestedFocus` only when there is no user focus;
  clearing user focus makes the latest suggestion visible again. Focus events are authored by
  `you` or `agent`; an empty `nodes` array clears that author's focus.
- **Tree event storage.** New operations are append-only v3 `kind:"tree"` records;
  v2 records still replay. See [topic-tree audit log](TREE-LOG.md) for revisions, batches
  and undo. `at` includes `{n,k,promptId}`. The engine accepts
  `add-node`, `rename`, `move-node`, `merge`, `remove-node`, `place`, `unplace`, `link`,
  and `focus`. An omitted/null parent makes a top-level node; `root` is an ordinary valid id.
  `tree <s> op …` appends one validated event; `tree <s> auto` sends current tree context
  and eligible members to a configured command (default `claude -p --model haiku`), validates
  its JSON diff, then appends accepted operations as `by:"model"`. `--command` parses quoted
  arguments without invoking a shell. `--dry-run` prints the accepted/rejected diff without
  appending.
- **Derived tree signals** count unique open items in a node's subtree: `waiting` is user,
  `owed` is agent or working, `oldestOpen` is the raising exchange number of the oldest open
  item (null if none), `lastActive` is the latest exchange number touching a member, and
  `blocking` counts open items with an open split child waiting on the user.
- **`exchanges`** are in order. `prompt` is clipped; `exchange <s> <n>` returns
  the full exchange, and `--turn k` selects one turn. Add `--part prompt|reply`
  with `--turn k` to print only that turn's full triggering prompt followed by
  its mid-turn human inputs, separated by a line `---`, or its raw full reply,
  without exchange headings; reply output has ledger trailers stripped. Each exchange
  has a `turns` array in transcript order, with one-based `k`. Turn 1 starts at the user prompt,
  even if unanswered; a later turn is included only when assistant text follows
  its prompt before the next prompt. `trigger` is `you`, `notification`,
  `interrupt`, or `other`; `startId` is that prompt's source record ID, and turn
  `finalId` is the last assistant-text record ID in that turn or null.
  `startTs` is the prompt record's RFC 3339 `timestamp`, verbatim, when present;
  `finalTs` is the last
  assistant-text record's timestamp, verbatim, and is omitted when there is no
  such record or timestamp. Each input's optional `ts` is its attachment record's
  timestamp, verbatim. A turn's optional `gist` is its first trailer gist; `finalLast` uses the same last-1,500-character
  reply tail as before: the last non-empty, trimmed line with trailers stripped,
  omitted when absent. Optional `inputs` records `queued_command` attachments
  in arrival order as `{uuid, kind, text}`; it is omitted when empty. `uuid` is
  the attachment row's anchor and `text` is its `prompt`, verbatim. `kind` is
  `you` when `commandMode` is `prompt` or `origin.kind` is `human`, otherwise
  `notification`. Inputs belong to the running turn, never a new turn or
  exchange. Pi's persisted format has no distinct queued/steering input entry,
  so Pi replay currently emits no mid-turn `inputs`. Exchange text prints them
  before that turn's `## reply` as `## #n·k you (mid-turn)` or
  `## #n·k notification (mid-turn)`; only notification
  text is clipped to 300 characters. Turn 1's prompt block remains first.
  Exchange numbering and `promptId` are unchanged. **Deliberate behavior change:**
  exchange `finalId` and `finalLast` now describe turn 1 (the answer to the user),
  not the last reply in the exchange. Exchange `gist` and `thread` still use the first
  trailer across the exchange, independently of turn boundaries, with the
  existing first-present merge rule. Frontends group runs that share a `thread`.
  Each turn's `hasTrailer` boolean indicates that a reply-bearing trailer or item
  event exists; its `items` lists effective item events for that turn as
  `{id, kind, on?}` so panes need not replay item history to draw turn links.
- **`items`** are in the order they were raised. `on` is the current state:
  `agent`, `working` (in progress now), and `user` are open; `done` and `dropped` are closed;
  `n` is the exchange that raised the item and `changedN` the one that last
  changed it. Reopening keeps the original raising exchange and position.
  `history` retains every accepted normalized event, including text-only edits.
  `events` groups visible changes by exchange and turn as `{n, k, changes}`;
  each change has a `kind` (`raised`, `state`, `text`, `from`, or `into`) and
  the applicable state, text, and relation values. An event may also carry the
  reply anchor `line`/`lineId`. `turns` lists the item's unique touched turns as
  ascending `"n:k"` strings. These additive pane projections leave `history`
  unchanged. Accepted `from`, `rel`, and `into` remain on their history event; historical
  `Merged into <id>` closures may also have `into` and `derived: true`.
  Trailer-originated events carry `k`, the one-based turn number within `n`, and
  may carry `line` (zero-based line in the stripped reply) plus `lineId` (the
  assistant text record ID containing that line). End-of-reply trailers and
  non-trailer events have no anchor fields. Append-only `amend` events also
  carry `k` and `by: "you" | "agent"`; `by` is omitted for trailer events
  (implicitly the agent). Legacy log-file annotation events have no `k` or `by`,
  including backfill annotations. Append-only amend records anchor `at` with
  `{n, k, promptId}`; replay resolves the prompt UUID first and falls back to
  `n`/`k` when it is missing or unknown. Ancestor logs keep a UUID anchor only
  when it resolves inside that fork prefix.
  `anchor` records (`agent-ledger anchor`, or a trailer `anchors` array) correct the
  display line of an item's events at one `n·k` and nothing else. A corrected
  history entry carries `anchor: "corrected"` and `anchorBy: "you" | "agent"`; `events`
  entries with a `line` carry `anchor` as `placed` (mid-reply trailer), `quoted`
  (`at`) or `corrected` (plus `anchorBy`); no `line` means unanchored.
  The pane calls `done` and `dropped` items **archived**. Optional derived
  relation fields are omitted when empty: `parents` and `children` contain
  `{id, rel, n}`, `absorbed` contains `{id, n}`, and `into` is the target id
  for an item absorbed by another. They refer to item ids across continued
  sessions without session qualification.
- **Provenance projection (API 4).** Full snapshots include `provenance`; lean snapshots used for receipts do not. It is a preorder forest of `{id, parent, rel, depth, children, absorbed, size, rollup}` rows. Roots are ordered by raising exchange, then children by relation (`split` before `followup`) and raising exchange; absorbed items follow normal children as closed leaves. `parent` and `rel` are null for roots, and `rel` is null for absorbed edges. `depth` is zero-based. `children` and `absorbed` list accepted direct child ids in display order. `size` is the number of grouped entries in that item's `events` array. `rollup` counts the item and its descendants: `open` is `agent`, `working` is `working`, `waiting` is `user`, and `closed` is `done`/`dropped` (absorbed items count as closed); `lastActive` is the greatest `changedN` in the subtree. An `into` cycle is broken at the back edge, each item is emitted once, and a `provenance-cycle` anomaly identifies the skipped edge.
- **Pending exchanges** retain `pending: true` and add `pendingReason`: `"interrupted"`
  when an explicit `[Request interrupted` user marker occurs before the next
  human exchange, otherwise `"no-trailer"`. An interrupted exchange also has
  `interruptedBy` with the next exchange number when one exists. An assistant
  text reply does not imply completion: it can precede tool use and an interrupt.
  Conversely a malformed trailer is not an interruption. These are transcript
  signals, not a guarantee about completion when an interrupt marker is absent.
  Non-pending exchanges omit both fields, as does the newest exchange unless
  interrupted (it may still be mid-answer).
- **`threads`** groups consecutive exchanges by label, listing each exchange
  number exactly once. Interrupted pending exchanges join the next exchange's
  group when available; other pending exchanges join the previous group, or
  `"(not yet in ledger)"` if there is no previous exchange. Exchange `thread`
  fields remain unchanged.
- **`anomalies`** is omitted when replay found none. Each entry has the one-based
  exchange number `n`, a `kind`, a human-readable `detail`, and an optional item
  `id`. Kinds are `malformed-trailer` (own-line, outside fences, invalid JSON),
  `invalid-on` (`on` present but not agent/working/user/done/dropped), `missing-on` (v2
  entry missing both `on` and `text`), `new-id-without-text` (new item state
  without text), `closed-unknown-id` (an id's first event is `done` or `dropped`
  with text, and a currently open id is within edit distance 3),
  `anchor-not-found` (an item's optional trailer `at` quote matches no
  stripped-reply line, or an anchor correction could not be applied or parsed), `misplaced-relation` (`from` on a non-creating event
  or `into` on a non-closing event), `unknown-relation` (unknown relation target,
  with a near match when available), `self-relation` (self-reference), and
  `answer-without-trailer` (a `you` turn has assistant
  text, a later prompt boundary of any kind is present, its turn has no valid
  trailer, and no matching log-file annotation exists). Unanswered and
  still-in-progress turns do not get this anomaly. `closed-unknown-id` details read
  `"<id>" was closed but never opened. Did you mean <nearest>?`, suggesting the
  nearest existing id that is open (`agent`/`working`/`user`) at that event.
  Without a near open match, a one-shot closure with text is normal, not an
  anomaly. A new id without text gets only `new-id-without-text` instead.
  Tree diagnostics also include `tree-depth` (accepted nesting beyond 3), `pinned-member`
  (an ignored model edit), `user-rename` (an ignored model/agent rename), `breadth` (more
  than eight top-level branches), and validation anomalies such as `unknown-tree-id` and
  `tree-cycle`. Anomalies explain ignored or missing input without changing replay results.
  Delta receipts keep their existing item-diff lines and mark anomaly lines with `!`.
  Tree receipts report new, renamed, moved, merged, and removed nodes, and report user-focus
  changes by current labels. `Unplaced: id, …` lists items raised or reopened since the prior
  receipt that remain open without a node; every 25 exchanges the stale digest also lists all
  open unplaced items. Receipts use the lean snapshot path, omitting turn and provenance
  projections. `agent-ledger brief` lists all open items, then (when nonempty) the topic tree in
  preorder as `id — Label`, indented two spaces per level, followed by active `Focus:` or
  `Suggested focus:` labels and any `Unplaced open items:` IDs. It omits tree signals and the
  entire tree section when there are no active nodes.
  Diagnostics follow effective log/trailer precedence; malformed trailers are reported even
  when a log entry overrides them.
- **`titles[].by`:**
  - `auto`: the harness named the session;
  - `agent`: a trailer set the title;
  - `you`: the user renamed it.
- **`api`** is the engine's frontend compatibility level (`agent_ledger::API_LEVEL`), currently `4`. API 3 introduced the topic-tree projection; API 4 adds `provenance`. Frontends declare the minimum they need and, when the installed binary is older, say `make install` instead of misbehaving. The pane's declared minimum is maintained separately and should be raised when it starts consuming this field.
- **`exchange --json`** returns a structured turn preview with
  `agent-ledger exchange <s> <n> --turn <k> --json`. `prompt` and `reply` are
  the plain strings printed by `--part prompt` and `--part reply`; `replyBlocks`
  lists assistant text records in order as `{id, text, toolsBefore}`: `id` is
  the record UUID, `text` is its trailer-stripped text, and `toolsBefore` counts
  tool calls since the preceding text record (always zero for the first). Joining
  block texts with newlines and the reply's final newline reconstructs `reply`.
  `inputs` preserves queued human/notification inputs as `{kind, uuid, text, at?}`.
  Both inputs and reply blocks include optional `at`, the record's verbatim ISO
  transcript timestamp (omitted when absent), including in batch `N·K … --json`
  results. Consumers can merge inputs and reply blocks chronologically by `at`.
  `anchors` has one entry per zero-based reply line, with inclusive
  `{start, end}` bounds for its
  whole Markdown block (paragraph, table, or fenced block). `guesses` contains
  `{id, line, start, end, score}` for unanchored item events when a block scores
  at least 1.1: +10 for a verbatim item-ID mention (hyphens may be spaces), +1
  per distinctive item-text word, divided by the square root of the block word
  count. Guesses are heuristic, not authored placements; real anchors always
  take precedence. `placements` lists the turn's anchored item events as
  `{id, line, anchor, by?}` (`anchor` is `placed`, `quoted` or `corrected`; `by` only when
  corrected); an item present there is never guessed. The optional `k` field is present when `--turn` was specified.
- **Compatibility:** consumers must tolerate added fields. The turn-1 meaning of
  exchange `finalId`/`finalLast` is an intentional behavior change within v1;
  other removals or semantic changes bump `v`.
