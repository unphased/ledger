# Ledger trailer, v2

See [v3](TRAILER-v3.md) for compact inline markers and exact spans.
To change labels after the fact, see the [thread relabel audit log](THREAD-LOG.md).
V3 inline markers ([TRAILER-v3.md](TRAILER-v3.md)) are the default instruction; set `AGENT_LEDGER_TRAILER=v2` for these hidden trailers.

Assistant turns can carry hidden trailer lines:

```
<!-- ledger {"gist":"…","thread":"…","items":[{"id":"…","on":"agent","text":"…"}],"title":"…"} -->
```

## Fields

| Field | Meaning |
| --- | --- |
| `gist` | at most 20 words: what this turn did or answered |
| `thread` | the current sub-topic in Title Case words (e.g. `Recap Live Stream`), never a kebab-case id; narrower than the title, reused while it continues |
| `items` | each new item and each change to an existing one |
| `title` | at most 6 words: names the whole session; change it only when the session's main purpose changes, never for a side question or a new thread |

Empty fields are left out. An item has exactly one state, `on`, which is
required:

```mermaid
stateDiagram-v2
  [*] --> agent
  [*] --> user
  [*] --> working
  agent --> working
  working --> agent
  working --> user
  user --> working
  working --> done
  working --> dropped
  agent --> user
  user --> agent
  agent --> done
  user --> done
  agent --> dropped
  user --> dropped
  done --> agent: reopen
  done --> user: reopen
  done --> working: reopen
  dropped --> agent: reopen
  dropped --> user: reopen
  dropped --> working: reopen
```

Open states can change freely; closed items can reopen, including to `working`.

`from` and `into` record item provenance, not tags. A child created from an
existing item defaults to `rel: "split"`; use `"followup"` when work was raised
because the parent closed. Set `into` when a closing item was merged into,
superseded by, or duplicated another item. For example:

```json
{"items":[{"id":"ui-md","on":"user","text":"Write docs/UI.md now?","from":"thin-out-milestone"}]}
{"items":[{"id":"topics-view","on":"dropped","text":"Merged","into":"ontology-next"}]}
```

`agent-ledger amend --item id=on[:text]` accepts `--from id`, `--rel split|followup`,
and `--into id` for its single `--item`.

- **`agent`:** the agent owes the work.
- **`working`:** in progress now, this turn or in a running background job (open).
- **`user`:** waiting on the user (a question, an offer, a decision).
- **`done` / `dropped`:** closed. Only on evidence, or on the user's word.
- **`id`:** unique kebab-case, stable for the life of the session.
- **`text`:** at most 10 words. Required for a new id; rewrite it to say what
  remains.
- **`from`:** optional parent item id, only when creating an item.
- **`rel`:** optional `split` (default) or `followup`, used with `from`.
- **`into`:** optional absorbed-by item id, only on a `done` or `dropped` event.

## Where trailers count

- Every trailer line in an assistant reply counts, wherever it sits, provided
  it is on its own line and outside code fences. Trailers belong to turns; item
  events are located as `#n·k` (exchange n, turn k).
- Put an item's trailer on its own line right after the paragraph it concerns;
  leave gist, thread and items without a specific paragraph to the final trailer.
  A mid-reply trailer anchors its items to the last non-blank reply line before
  it when non-trailer text follows later. End-of-reply trailers have no placement
  anchor; placement beats any preview guess. Anchors use zero-based lines after
  trailers are stripped, as printed by
  `agent-ledger exchange <s> <n> --turn k --part reply`.
  The highlighted extent is one list item (including indented continuations and
  nested items), one table row, or otherwise the enclosing paragraph or fenced
  block. Anchoring a list continuation highlights its enclosing item; anchoring
  a table separator highlights the whole table.

  ```text
  The `state-colors` item describes this paragraph.
  <!-- ledger {"items":[{"id":"state-colors","on":"working","text":"Color open item states","at":"The `state-colors` item"}]} -->

  The reply continues here.
  <!-- ledger {"gist":"Colored the item states","thread":"Ledger pane"} -->
  ```

  Every raise must include `"at":"first words of the paragraph"` (or list/table
  row), copied exactly; changes carry `at` too when a paragraph discusses them.
  It anchors the first stripped-reply line containing that text, with whitespace
  collapsed, markdown decoration stripped and case preserved. A found `at` wins
  over placement; otherwise placement is the fallback. An unresolved quote with
  no placement records `anchor-not-found`; a raise with neither quote nor placement
  records `unanchored-raise`. The final line carries gist and thread (title only when it changes).
- **Correcting anchors later.** An event left unanchored (trailers batched at
  the reply end without `"at"`) can be fixed afterwards. An anchor correction is
  a display annotation on existing events of one item in one turn; it never
  changes state, text or provenance. A later correction beats the original
  placement or `at`; among corrections for one target the last wins; `clear`
  restores the original anchor (or none). Two ways to write one, same meaning:

  ```text
  agent-ledger anchor <s> --item ID --event N[·K] (--at TEXT | --line L | --clear) [--by you|agent]
  <!-- ledger {"anchors":[{"id":"rust-no-daemon-engine","n":17,"k":1,"at":"On a Rust engine"}]} -->
  ```

  The trailer form is a top-level `anchors` array (entries `{id, n?, k?, at | line | clear:true}`;
  `n` defaults to the trailer's own exchange, `k` to that exchange's last turn),
  kept apart from `items` and recorded as `by: agent`. `at` and `line` use the
  rules above. A bad entry (unknown item, no event there, unresolvable quote or
  line) records an `anchor-not-found` anomaly and is ignored; the CLI refuses it
  with exit 2 and writes nothing. The receipt acknowledges each applied
  correction with `⚓ <id> #n·k → "<line start>…"`.
- An exchange runs from a prompt the user typed to the next one. Turns the
  user didn't start (task notifications, interrupts) belong to the exchange
  before them, and should carry only changes. A gist there (e.g. after a
  hand-back) replaces the exchange gist; each turn keeps its own.
- Mid-turn messages belong to the running turn; their items are raised in
  that turn's trailer.

## Merging, within one exchange

| Field | Rule |
| --- | --- |
| `gist` | per turn, the first trailer that has one; the exchange takes the latest turn's |
| `thread` | the first trailer that has one |
| `items` | every event, applied in order |
| `title` | the last one wins |

Items can also change through `agent-ledger amend` events recorded by the user.

## Anomalies

Trailer diagnostics reach the next receipt as `! #n: detail` lines, once per
anomaly key (not repeated on subsequent receipts). Reporting does not change
replay: valid events still apply, non-kebab ids and long strings remain accepted,
and a typo such as `txt` does not substitute for required `text`.

| Kind | Meaning and next-trailer fix |
| --- | --- |
| `unknown-key` | An unknown top-level or item field was ignored. Use the closest known key suggested within edit distance 2, or a documented key. |
| `wrong-type` | A field has the wrong JSON type. Use strings for text fields; `items`, `anchors`, v1 `asks` and `updates` must be arrays of objects. |
| `duplicate-field` | A later `gist` in the same turn, or `thread` in the same exchange, was ignored (first wins). Omit repeats. |
| `near-miss-trailer` | A ledger-like comment has an incorrect wrapper. Re-send using exact `<!-- ledger {…} -->` syntax, on its own line outside code. Ordinary comments and code examples are not flagged. |
| `bad-id` | An id is not lowercase kebab-case: nonempty letters/digits separated by single hyphens. Accepted unchanged; keep existing ids stable and use kebab-case for new ones. |
| `title-churn` | Agent-set titles changed within 20 exchanges. Restore the earlier title unless the whole session's main purpose moved; put sub-topics in `thread`. Auto titles, user renames and same-text repeats do not count as agent changes. |
| `too-long` | A `text`, `gist`, or `title` value exceeds 10, 20, or 6 whitespace-separated words respectively. Accepted unchanged; shorten the named field in the next trailer. |

Known top-level keys are `gist`, `thread`, `title`, `items`, `anchors`, `asks`,
and `updates`. Known item fields are `id`, `on`, `text`, `from`, `rel`, `into`,
`at`, and v1 `status`. Diagnostics name the offending field or value; unknown
keys never become events.

## v1 compatibility

v1 used `asks` and `updates[].status`. Readers map them like this:

| v1 | v2 |
| --- | --- |
| `asks[]` | `on: agent` |
| `done`, `answered` | `on: done` |
| `declined`, `superseded` | `on: dropped` |
| other statuses (`parked` …) | state unchanged |
| update with only `text` | text rewritten |
