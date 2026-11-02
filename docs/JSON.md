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
      "gist": "…", "thread": "…", "pending": false }
  ],
  "items": [
    { "id": "oss-name", "on": "user", "text": "Confirm agent-ledger as name",
      "n": 120, "changedN": 122,
      "history": [ { "n": 120, "on": "user" }, { "n": 122, "on": "user", "text": "…" } ] }
  ],
  "compactions": [ { "n": 40, "trigger": "auto", "preTokens": 167000, "postTokens": 12000 } ],
  "titles": [ { "n": 0, "title": "…", "by": "auto" } ]
}
```

- **`exchanges`** are in order. `prompt` is clipped; `exchange <s> <n>` returns
  the full text. Frontends group runs that share a `thread`.
- **`items`** are in the order they were raised. `on` is the current state;
  `n` is the exchange that raised the item and `changedN` the one that last
  changed it.
- **`titles[].by`:**
  - `auto`: the harness named the session;
  - `agent`: a trailer set the title;
  - `you`: the user renamed it.
- **Compatibility:** fields are only ever added. Removing or changing one
  bumps `v`.
