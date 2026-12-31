# Ledger markers, v3

Compact inline markers replace hidden trailers and identify exact anchor spans.
Engine parsing is separate from the transcript display stripper.

## Delimiters and events

`‹` opens an anchor span; optional `›` closes it. `«…»` is a marker.
Inline code and fenced code never contain markers or spans. Contents that do
not fit the grammar are plain text: ordinary `«quotes»` are safe.

| Marker | Event (one per marker) |
| --- | --- |
| `«+id s [rel…] text»` | Raise a new id; text required, at most 10 words |
| `«id s»` | Change state |
| `«id s text»` | Change state and rewrite text |

`id` is kebab-case: `[a-z0-9][a-z0-9-]*`. States (`s`): `a` agent,
`w` working, `u` user, `d` done, `x` dropped. Relations precede text:

- `<parent`: `from`, split.
- `<<parent`: `from`, followup after the parent closed.
- `>target`: `into`; only with `d` or `x`.

Several events share a span through back-to-back markers:
`‹passage›«a w»«+b u <a Split-off task»`.

## Anchoring

| Written as | Anchor extent |
| --- | --- |
| `‹passage›«marker»` (documented) or `‹passage«marker»` (`›` omitted, accepted) | Exactly that passage; may cross lines; spans nest LIFO |
| `«marker»` without an opener | Its list/table row, else its paragraph |
| Legacy v2 `at` quote | The quoted text's list item / table row, else paragraph or fence |
| Legacy v2 by position | The list item / table row above the trailer, else paragraph or fence |

Legacy list extents include indented continuations and nested items; a
continuation anchors its enclosing item. A table separator anchors the whole table.

```mermaid
flowchart LR
  Reply[Reply] --> Pair[Pair spans LIFO]
  Pair --> Events[Events in reply order]
  Pair --> Extents[Exact passages or fallback blocks]
  Reply --> Display[Display strips markers and span delimiters]
```

Pairing produces event anchors independently of the cleaned display text.
Anchor `col` and `colEnd` are zero-based character offsets in the stripped
lines (not byte offsets in the source); `colEnd` is exclusive.

## Turn fields and escape hatch

- `«=gist»`: at most 20 words.
- `«~Thread In Title Case»`: the current sub-topic in Title Case; only when
  the thread changes, and omitted means the same thread.
- `«#Title»`: at most 6 words; only when the session's main purpose changes,
  never for a side question or a new thread.

`«{…}»` holds a v2 trailer object for anchor corrections or anything the
compact grammar cannot say. Short aliases work alongside full field names:
`i` = `items`, `t` = `text`, `g` = `gist`, `th` = `thread`,
`ti` = `title`, `a` = `anchors`.

## Diagnostics

Every diagnostic reaches the receipt as a `!` anomaly line with a fix hint:

| Anomaly | Fix hint |
| --- | --- |
| Unknown state letter | Use `a`, `w`, `u`, `d`, or `x` |
| `+` on an existing id | Remove `+` to change it |
| Change to an unknown id | Raise it with `+` and text first |
| Raise without text | Supply at most 10 words |
| Marker-shaped contents fail to parse (e.g. starts `«+` or `«id `) | Correct the marker grammar |
| Bad JSON in `«{…}»` | Supply a valid v2 JSON object |
| `‹` not closed by a marker before its block ends | End the span with a marker in that block |
| `›` not directly followed by a marker | Put the marker immediately after `›` |
| `›` without an opener | Add `‹` or remove `›` |
| Span retypes words already earlier in its paragraph | Wrap the words where they stand; don't retype them |
| Relation misuse: `>` on a non-closing state | Use `d`/`x` or remove `>` |

## Compatibility

The engine parses v1, v2, and v3 in one reply. Events apply in reply order;
merge rules remain those in [TRAILER.md](TRAILER.md). Set
`AGENT_LEDGER_TRAILER=v2` to keep hidden trailers; v3 is the default session
instruction, both in the pane and with `agent-ledger instruction`.
