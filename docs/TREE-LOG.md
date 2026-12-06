# Topic-tree audit log

The session side log interleaves `kind:"tree"` with `amend` and `anchor`.
Exchange labels have a separate [thread relabel audit log](THREAD-LOG.md).
A **revision** counts v2/v3 tree records in physical log order, starting at 1;
0 is before the first record. Ignored tree records still count. In a continued
session, the inherited log prefix comes first. v3 applies in append order;
each contiguous v2 run keeps its old exchange order within each physical prefix.

## Records and playback

A v3 record has `kind:"tree"`, `op`, `by`, `at:{n,k,promptId}`, `ts` (engine UTC
RFC 3339), `batch:{id,note?}`, and `undo`. `auto` also sets `placer` to
`<command>@<prompt version>` and the batch note to `auto`.

`undo` is a sparse before-image: omitted fields are unchanged; `{}` is a no-op.

| Field | Before-image |
| --- | --- |
| `nodes` | ID → `{id,label,parent,order,human_label?}` or `null` if absent. `order` is a stable insertion rank, not a shifting array index. |
| `placements` | Member ID → ordered list of `{node,by}`, or `null` if absent. |
| `links` | List of `[[node,other], priorOrderOrNull]` for changed undirected pairs (endpoints sorted). |
| `userFocus`, `agentFocus` | Prior node list or `null`, independently. |
| `retired` | ID → whether it was retired before this record. |

```mermaid
flowchart LR
    S0[State 0] -->|Record 1| S1[State 1]
    S1 -->|Record 2| S2[State 2]
    S2 -->|Record 2 undo| S1
    S1 -->|Record 1 undo| S0
```

`TreeState::replay` builds the cursor at the head; `seek(rev)` moves it by
applying deltas for the crossed records in either direction. v2 inverses are
computed in memory. Replay checks v3's stored inverse against the computed
one and reports `undo-mismatch` without trusting the stored value. Stepping
back drops that revision's diagnostics. `canonical()` compares tree content,
including order, placement authors and retired IDs; it omits diagnostics and
cursor position. Tree playback does not rewind the underlying transcript/items.

## Commands

```sh
agent-ledger tree "$session" apply --note 'Condense topics' --by agent < ops.json
agent-ledger tree "$session" view --at 12 --json
agent-ledger tree "$session" log --json
agent-ledger tree "$session" retract --batch BATCH_ID
agent-ledger tree "$session" retract --rev 12
```

`apply` takes a JSON array of operation objects, e.g.
`[{"op":"merge","from":"misc","into":"engine"}]`. The engine supplies record
metadata and validates the entire batch before writing any records. `op` is
one record with optional `--note`; `auto` groups its accepted proposals.
`log` lists each batch's inclusive revision bounds, metadata, op counts and
retraction status (`retractedCount` also covers partial retractions).

`retract` appends a new batch of `op:"retract"` records in reverse target
order. Each names `retracts` (target batch ID) and `target` (one-based record
within that batch), and carries its own `undo`. Consecutive unbatched v2 tree
records with the same `at.promptId` and `by` share a synthetic batch ID derived
from the first record. Records without a prompt ID remain singletons. `--rev`
still targets just one record. Retract a retraction to redo; an already
retracted revision cannot be retracted again while its compensation is active.

A retraction refuses without writing if a later **active** revision writes
an overlapping node, member placement list, link pair or focus slot, or if
undo would interfere with a node-existence or parent-path dependency. Shared
references alone do not conflict. The error lists conflicting revisions.
The latest batch has no later revisions to check; only its changes need to
be applied after the history is loaded.
