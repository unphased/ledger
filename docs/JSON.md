# Ledger JSON, v1 (engine API 2)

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
  "api": 2,
  "session": { "id": "a183…", "harness": "claude", "transcript": "/…/a183….jsonl", "title": "Ledger as a task engine",
    "parents": [{ "id": "older-session", "transcript": "/…/older-session.jsonl" }] },
  "exchanges": [
    { "n": 1, "promptId": "…", "finalId": "…", "prompt": "first line of the prompt…",
      "gist": "…", "thread": "…", "pending": false, "finalLast": "Last visible reply line",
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
      "n": 120, "changedN": 122,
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
  "anomalies": [ { "n": 122, "kind": "invalid-on", "id": "oss-name",
    "detail": "Item oss-name has invalid on value waiting; expected agent, working, user, done, or dropped." } ],
  "compactions": [ { "n": 40, "trigger": "auto", "preTokens": 167000, "postTokens": 12000 } ],
  "titles": [ { "n": 0, "title": "…", "by": "auto" } ]
}
```

- **`session.parents`** is optional and appears only for continued Claude
  sessions. It lists ancestor sessions nearest first as `{id, transcript}`;
  their records and ledger logs are already included in the snapshot replay.
  Pi sessions are never Claude continuations.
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
  The pane calls `done` and `dropped` items **archived**. Optional derived
  relation fields are omitted when empty: `parents` and `children` contain
  `{id, rel, n}`, `absorbed` contains `{id, n}`, and `into` is the target id
  for an item absorbed by another. They refer to item ids across continued
  sessions without session qualification.
- **`threads`** groups consecutive exchanges that share a thread label. Each
  `{label, exchanges}` entry lists one-based exchange numbers in order; pending
  exchanges use `"(not yet in ledger)"`.
- **`anomalies`** is omitted when replay found none. Each entry has the one-based
  exchange number `n`, a `kind`, a human-readable `detail`, and an optional item
  `id`. Kinds are `malformed-trailer` (own-line, outside fences, invalid JSON),
  `invalid-on` (`on` present but not agent/working/user/done/dropped), `missing-on` (v2
  entry missing both `on` and `text`), `new-id-without-text` (new item state
  without text), `closed-unknown-id` (an id's first event is `done` or `dropped`
  with text, and a currently open id is within edit distance 3),
  `anchor-not-found` (an item's optional trailer `at` quote matches no
  stripped-reply line), `misplaced-relation` (`from` on a non-creating event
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
  Anomalies explain ignored or missing input
  without changing replay results. Delta receipts keep their existing item-diff
  lines and mark anomaly lines with `!`. Diagnostics follow effective
  log/trailer precedence; malformed trailers are
  reported even when a log entry overrides them.
- **`titles[].by`:**
  - `auto`: the harness named the session;
  - `agent`: a trailer set the title;
  - `you`: the user renamed it.
- **`api`** is the engine's frontend compatibility level (`agent_ledger::API_LEVEL`). It is `2` for the pane's snapshot projections and structured exchange previews. It is bumped when a frontend starts relying on new snapshot fields or CLI behaviour; a frontend declares the minimum it needs and, when the installed binary is older, says `make install` instead of misbehaving.
- **`exchange --json`** returns a structured turn preview with
  `agent-ledger exchange <s> <n> --turn <k> --json`. `prompt` and `reply` are
  the plain strings printed by `--part prompt` and `--part reply`; `inputs`
  preserves queued human/notification inputs and their UUIDs. `anchors` has one
  entry per zero-based reply line, with inclusive `{start, end}` bounds for its
  whole Markdown block (paragraph, table, or fenced block). The optional `k`
  field is present when `--turn` was specified.
- **Compatibility:** consumers must tolerate added fields. The turn-1 meaning of
  exchange `finalId`/`finalLast` is an intentional behavior change within v1;
  other removals or semantic changes bump `v`.
