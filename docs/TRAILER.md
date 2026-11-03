# Ledger trailer, v2

Assistant turns can carry hidden trailer lines:

```
<!-- ledger {"gist":"…","thread":"…","items":[{"id":"…","on":"agent","text":"…"}],"title":"…"} -->
```

## Fields

| Field | Meaning |
| --- | --- |
| `gist` | at most 12 words: what this turn did or answered |
| `thread` | short topic label, reused while the topic continues |
| `items` | each new item and each change to an existing one |
| `title` | the session title, at most 6 words, only when the topic clearly shifts |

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

- **`agent`:** the agent owes the work.
- **`working`:** in progress now, this turn or in a running background job (open).
- **`user`:** waiting on the user (a question, an offer, a decision).
- **`done` / `dropped`:** closed. Only on evidence, or on the user's word.
- **`id`:** unique kebab-case, stable for the life of the session.
- **`text`:** at most 10 words. Required for a new id; rewrite it to say what
  remains.

## Where trailers count

- Every trailer line in an assistant reply counts, wherever it sits, provided
  it is on its own line and outside code fences. Trailers belong to turns; item
  events are located as `#n·k` (exchange n, turn k).
- Put an item's trailer on its own line right after the paragraph it concerns;
  leave gist, thread and items without a specific paragraph to the final trailer.
  A mid-reply trailer anchors its items to the last non-blank reply line before
  it when non-trailer text follows later. End-of-reply trailers have no placement
  anchor. Anchors use zero-based lines after trailers are stripped, as printed by
  `agent-ledger exchange <s> <n> --turn k --part reply`.

  ```text
  The `state-colors` item describes this paragraph.
  <!-- ledger {"items":[{"id":"state-colors","on":"working","text":"Color open item states"}]} -->

  The reply continues here.
  <!-- ledger {"gist":"Colored the item states","thread":"Ledger pane"} -->
  ```

  An item may instead include `"at":"first words of the paragraph"` to anchor
  the first stripped-reply line containing that text, with whitespace collapsed
  and case preserved. A placement anchor wins over `at`; an unresolved quote
  records an `anchor-not-found` anomaly and leaves the event unanchored.
- An exchange runs from a prompt the user typed to the next one. Turns the
  user didn't start (task notifications, interrupts) belong to the exchange
  before them, and should carry only changes.
- Mid-turn messages belong to the running turn; their items are raised in
  that turn's trailer.

## Merging, within one exchange

| Field | Rule |
| --- | --- |
| `gist`, `thread` | the first trailer that has them |
| `items` | every event, applied in order |
| `title` | the last one wins |

Items can also change through `agent-ledger amend` events recorded by the user.

## v1 compatibility

v1 used `asks` and `updates[].status`. Readers map them like this:

| v1 | v2 |
| --- | --- |
| `asks[]` | `on: agent` |
| `done`, `answered` | `on: done` |
| `declined`, `superseded` | `on: dropped` |
| other statuses (`parked` …) | state unchanged |
| update with only `text` | text rewritten |
