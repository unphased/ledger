# Thread relabel audit log

Threads are consecutive runs of the same label, not objects with IDs or nesting.

```sh
agent-ledger threads "$session" relabel --from 4 --to 8 --label 'Query plan' --note 'Same investigation' --by agent
agent-ledger threads "$session" log [--json]
agent-ledger threads "$session" retract --batch BATCH_ID
```

`relabel` validates the inclusive range and nonblank label, then publishes one
record per changed exchange as a batch. `--by` defaults to `you`; `model` skips
labels supplied by a `you` amend (including inherited labels), reports the skipped
numbers, and fails without appending if all are pinned. Mutating commands print
the new batch ID. `delta` acknowledges each new relabel once.

Each side-log record is `{v:3, kind:"amend", by, at:{n,k,promptId}, ts,
batch:{id,note?}, thread, undo:{thread}}`. `ts` is UTC. `undo.thread` holds the
prior override label, or `null` if the label came from the underlying transcript
or carry. Writing `thread:null` clears the local override; it does not blank the
label. V3 relabels apply only to their addressed exchanges, in log order. Trailers
and v2-only replay keep their legacy turn ordering and label carry.

```mermaid
flowchart LR
    A[Prior label] -->|Relabel A| B[New label]
    B -->|Retract A with B| A
    A -->|Retract B to redo| B
```

`retract` appends a compensating batch marked `retracts: "<target batch id>"`,
using the target's before-images. `undoThreadBy` records the prior override's
author; compensation copies it to `threadBy` so undo and redo restore pins as
well as text. Each compensation has its own `undo`. Retracting an already
retracted batch, or one with no undo, fails. Later active batches that touched
any of the same exchanges block retraction and are listed by ID. Active
compensations count; retracted batches do not. A plain `amend --thread` is a
legacy singleton for conflicts but has no undo.

`log --json` lists batches in replay order with `id`, `ts`, `by`, `note`,
`from`/`to`, exact `exchanges` (pins can leave gaps), `label`, `retracted` and
`retracts`. A mixed compensation has `label:null` and a `labels` map keyed by
exchange number; a uniform clear just has `label:null`. Legacy IDs are
`legacy:N`, using the one-based accepted amend position.
