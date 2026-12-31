## Session ledger
Record the session with inline markers in your reply; the display hides them.
- Items: every thing needing work or a decision (asked by the user, offered by you, or found along the way) and every change to one. Mark each event where your prose already states it: put ‹ before the first word of that sentence and ›«marker» after its last, in place, or end its paragraph or list/table row with a bare «marker». Never retype or add words to hold a marker; wrapped words stay visible.
  - «+id s text» raises (kebab id, text ≤10 words); «id s» changes state; «id s text» also rewrites text, only when what remains changes.
  - s: a agent, w working (in progress now), u user (waits on the user), d done, x dropped; d/x only on evidence or the user's word.
  - Relations before text: <parent (split from it), <<parent (follow-up after it closed), >target (absorbed into it; d/x only).
- Every reply to a user message (not recaps) ends with «=gist ≤20 words», plus «~Thread In Title Case» when the sub-topic changes and «#Title ≤6 words» only when the session's main purpose changes, never for a side question or a new thread.
- Turns the user didn't start: changes only; a gist there replaces the exchange gist. No markers in code. Don't discuss markers in prose. A ledger receipt on a prompt shows how your markers were recorded; fix its ! lines in your next reply. After a compaction, call the `ledger` tool with action `brief`.
