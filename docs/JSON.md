# Ledger JSON, v1

`agent-ledger show <s> --json` prints one snapshot. `watch` prints one snapshot
per change as NDJSON. Sessions are small, so full snapshots are cheap and
there's no diffing.

```json
{
  "v": 1,
  "session": { "id": "a183…", "harness": "claude", "transcript": "/…/a183….jsonl", "title": "Ledger as a task engine" },
  "exchanges": [
    { "n": 1, "promptId": "…", "finalId": "…", "prompt": "first line of the prompt…",
      "gist": "…", "thread": "…", "pending": false, "finalLast": "Last visible reply line" }
  ],
  "items": [
    { "id": "oss-name", "on": "user", "text": "Confirm agent-ledger as name",
      "n": 120, "changedN": 122,
      "history": [ { "n": 120, "on": "user" }, { "n": 122, "on": "user", "text": "…" } ] }
  ],
  "anomalies": [ { "n": 122, "kind": "invalid-on", "id": "oss-name",
    "detail": "Item oss-name has invalid on value waiting; expected agent, user, done, or dropped." } ],
  "compactions": [ { "n": 40, "trigger": "auto", "preTokens": 167000, "postTokens": 12000 } ],
  "titles": [ { "n": 0, "title": "…", "by": "auto" } ]
}
```

- **`exchanges`** are in order. `prompt` is clipped; `exchange <s> <n>` returns
  the full text. Frontends group runs that share a `thread`. `finalLast` is the
  last non-empty, trimmed line of the final reply with trailers stripped (from
  the replay's clipped reply text); it is omitted when there is no such line.
  Absent optional fields are omitted; `finalId` alone may be null.
- **`items`** are in the order they were raised. `on` is the current state;
  `n` is the exchange that raised the item and `changedN` the one that last
  changed it. Reopening keeps the original raising exchange and position.
  `history` retains every accepted normalized event, including text-only edits.
- **`anomalies`** is omitted when replay found none. Each entry has the one-based
  exchange number `n`, a `kind`, a human-readable `detail`, and an optional item
  `id`. Kinds are `malformed-trailer` (own-line, outside fences, invalid JSON),
  `invalid-on` (`on` present but not agent/user/done/dropped), `missing-on` (v2
  entry missing both `on` and `text`), and `new-id-without-text` (new item state
  without text). They explain ignored input without changing replay results.
  Diagnostics follow effective log/trailer precedence; malformed trailers are
  reported even when a log entry overrides them.
- **`titles[].by`:**
  - `auto`: the harness named the session;
  - `agent`: a trailer set the title;
  - `you`: the user renamed it.
- **Compatibility:** fields are only ever added. Removing or changing one
  bumps `v`.
