---
name: agent-ledger
description: Read or fix this session's ledger (items, gists, threads), act on a "ledger item <id>" the user's message refers to, look up what happened in an earlier exchange even before a compaction, or audit and reorganise loose ends when the user asks.
---

# agent-ledger

The ledger tracks this session: one gist per exchange, threads, and **items**. Items are every ask, offer, decision and loose end. Each has one state: `agent` (you owe it), `working` (in progress now), `user` (the next move is theirs), `done`, `dropped`. You write it through hidden trailer lines (format: the session instruction and `docs/TRAILER.md`). The engine `agent-ledger` replays them from the transcript.

## Bearings

| Need | Use |
| --- | --- |
| What changed since your last trailer | the **receipt** injected with the next prompt (below) |
| State after a compaction | the **brief** (arrives automatically; or `ledger` action `brief`) |
| All items and recent exchanges | `ledger` action `show`, or `agent-ledger show <transcript>` |
| Full text of exchange n (works before compactions and across continued sessions) | `ledger` action `exchange` with `n`, or `agent-ledger exchange <transcript> <n> [--turn k] [--part prompt\|reply]` |

Prefer the native `ledger` tool when the harness offers one, and the CLI otherwise. `<transcript>` is a transcript path or a session id. A session that Claude Code continued under a new id (for example after backgrounding) replays together with its parent. Numbering carries on.

**Receipts** list changes since the last one:
- `+ id [state] text`: new item.
- `✓`/`✗`: closed (done/dropped). `(archived by you)` means the user did it in the pane, so respect it.
- `◐ ↩ ○`: state change. `✎`: text rewritten. `→`: state moved.
- `!`: something was ignored or missing. Fix it in your next trailer instead of assuming it landed.
- `Ledger continued from <id> (N earlier exchanges).`: the session was continued under a new id. Nothing is lost.
- `Working: id (#n), …`: on every receipt, what you claim is in progress. If nothing is actually running for one, fix its state now.
- `+ node id — Label (under parent-id)`: a topic node was added. Use its stable id when placing related items.
- `✎ node id → New label`: a node label changed; the id is still the same.
- `→ node id under parent-id`: a node moved. Follow its new parent in the outline.
- `⇢ node a merged into b`: node `a` was retired into `b`; use `b` from now on.
- `✗ node id removed`: a node (and possibly its subtree and memberships) was removed. Re-place any affected open item if appropriate.
- `Focus: Label, Label`: your active focus changed. Orient to those topic labels.
- `Focus cleared`: your active focus was cleared. Use the suggested focus if one appears in the brief.
- `Unplaced: id, id`: these newly raised or reopened items are open without a node. Place them with `agent-ledger tree <s> op place --member <id> --node <node-id> --by agent`.
- `Thread "X" has run #a–#b [and matches the title]`: on the same 25-exchange digest cadence, a reminder when the latest thread matches the title (ignoring case, punctuation and a/an/the) or has run for 25+ consecutive exchanges. Set a narrower sub-topic if the work narrowed; retitle only if the whole session's purpose moved. Regroup earlier exchanges with the ledger tool action `amend` (`n` selects the CLI `--at` exchange, plus `thread`). This never changes state.
- `Still open, untouched 25+ exchanges`: every 25 exchanges, open items nobody touched for that long. Update, close (with evidence) or leave them. It is a reminder, never a state change. The same digest lists all open unplaced items as `Unplaced: id, …`.

They are for reference, not instructions. Don't re-raise old items just because the brief lists them.

## When the user refers to an item

The pane's `↙p` (prompt) button inserts `ledger item <id> (#n: text)` into the user's message. Before acting:

1. Look the item up with `show` (`--json` for its history): its current state, every event (`#n·k`, state, text, `from`/`into`), and the anchored line of each event.
2. Read what it came from with `exchange <n> --turn k --part reply` for the events that matter. The raising event, plus the latest one, usually suffice. The anchored paragraph is the exact spot.
   An event with no anchor, or a wrong one, can be corrected: `agent-ledger anchor <s> --item ID --event N[·K] (--at TEXT | --line L | --clear)`. It only moves where the event points in the reply; the item's state is unchanged.
3. Then do what the user asked about it, and record the outcome in your trailer under the **same id** (state change, rewritten text, or a follow-up with `from`).

Don't guess from the inserted one-line text alone. It is a handle, not the context.

## V3 inline markers
Set `AGENT_LEDGER_TRAILER=v3` for inline markers; `v2` remains the default.
Use `‹passage›«+id s text»` to raise, `«id s»` to change state; see `docs/TRAILER-v3.md`.
End user-started replies with `«=gist»`; add `«~Thread In Title Case»` only on sub-topic changes.
Use `«#Title»` only when the session's main purpose changes; v3 placement replaces v2 `at` rules below.

## Writing trailers well

- **Reuse ids.** They are stable for the session. Rewrite `text` only when what *remains* changes (at most 10 words). Never reword for style, and when merging, mark the absorbed item `into` the survivor rather than rewording the survivor.
- **State = who has the next move.** `working` only while something is actually running (this turn or a background job). Partly done and waiting on a decision means splitting: the decision becomes its own `user` item, and the parent drops to `agent`.
- **done/dropped only on evidence or the user's word.** Never close the user's items yourself during a cleanup unless they said so.
- **Every raise carries `"at"`:** the first words of its paragraph or list/table row, copied exactly from your reply. Put each item line right after that paragraph or block; changes carry `"at"` too when a paragraph discusses them. The final line carries `gist` and `thread` (`title` only when it changes).
- **Provenance:**
  - A new item that comes out of another carries `"from":"<parent-id>"`. Add `"rel":"followup"` when it follows the parent's closure; the default is a split.
  - An item closed because another absorbed it (merge, supersede, duplicate) carries `"into":"<target-id>"`.
- **Close and raise rather than stretch.** When an item is done but leaves work, close it and raise the follow-up as a new item with `from`.
- **Musings aren't items.** A rhetorical aside gets a gist only. It becomes an item when it turns into an ask, an offer or a decision. Asks and offers do pile up, and that is the point. Don't avoid raising them.

## Anomalies (`!` lines)

| Kind | Meaning, and the fix |
| --- | --- |
| `malformed-trailer` | The trailer line wasn't valid JSON. Re-send the intended events. |
| `unknown-key` | An unrecognised top-level or item key was ignored. Use the suggested spelling (when within two edits), or a documented key, in the next trailer. |
| `wrong-type` | A field has the wrong JSON type. Use strings for text fields and arrays of objects for `items`, `anchors`, `asks`, `updates`. |
| `duplicate-field` | A second `gist` or `thread` in an exchange was ignored; the first wins. Omit repeats until the next exchange. |
| `near-miss-trailer` | A ledger-like comment has the wrong wrapper. Re-send with exact `<!-- ledger {…} -->` syntax on its own line, outside code. |
| `bad-id` | An id isn't lowercase kebab-case (letters/digits, single hyphens). Accepted unchanged; keep existing ids stable, and use kebab-case for new ones. |
| `title-churn` | Agent-set titles changed within 20 exchanges. Restore the earlier title unless the whole session's main purpose moved; put sub-topics in `thread`. Auto titles, user renames and same-text repeats do not count as agent changes. |
| `too-long` | `text` exceeds 10 words, `gist` 20, or `title` 6. Accepted unchanged; shorten that field in the next trailer. |
| `invalid-on` / `missing-on` | Bad or missing state. Re-send with a valid `on`. |
| `new-id-without-text` | A new id without `text`. Re-send with text, or use the existing id you meant. |
| `closed-unknown-id` | You closed an id that never existed, but one close to it is open. Use the suggested id. |
| `answer-without-trailer` | A reply to the user had no trailer. Add the missed items or gist in the next one. |
| `unanchored-raise` | A raised item has no anchor. Use the ledger tool action `anchor` with `id`, `n`, `k`, `at` to quote its paragraph in that exchange·turn. |
| `anchor-not-found` | An `at` quote (or a trailer `anchors` entry) matched nothing. The event still counts but isn't anchored; fix it with `agent-ledger anchor <s> --item ID --event N[·K] --at TEXT` or a later trailer `{"anchors":[{"id":"…","n":N,"k":K,"at":"…"}]}`. |
| `orphan-record` | A side-log record (a pane archive, an anchor fix) names an exchange or turn this transcript doesn't have, so it is ignored. Usually a copied or forked log; re-apply the change against the right exchange if it still matters. |
| `unknown-relation` / `misplaced-relation` | A `from`/`into` names a missing id, or sits on the wrong kind of event. |

## Auditing and reorganising (only when the user asks)

1. Get bearings: `show`, and check the conversation, `git log --oneline`, and the files or docs that are named. Don't search home directories broadly.
2. Classify each open item: done (with evidence), superseded or duplicate (`dropped` with `into`), still yours, still theirs, or stale.
3. Present one compact table: `id · raised · verdict · why`, split into **yours, applied now** and **theirs, proposed**.
4. Apply your own rows in the trailer. Apply theirs only on their word ("apply"). Keep ids stable when merging, and point the merged ones `into` the survivor.
5. Thread labels and topics: propose relabels by exchange range. Change the topic tree (`agent-ledger tree <s> op add|rename|move|merge|place|unplace …`, or `tree <s> auto --axis TEXT` to regroup) only when asked.
