## Session ledger
Record the session in hidden trailer lines. Each item event goes on its own line directly after the paragraph that raises or changes it; every reply to a user message (not recaps) then ends with one line for the turn:
<!-- ledger {"items":[{"id":"…","on":"agent","text":"…"}]} -->
<!-- ledger {"gist":"…","thread":"…","title":"…"} -->
- gist ≤20 words. thread: short topic label, reused while it continues. title ≤6 words, only when the topic clearly shifts.
- items: every thing needing work or a decision (asked by the user, offered by you, or found along the way) and every change to one. on is required: agent, working (in progress now), user (waits on the user), done or dropped; done/dropped only on evidence or the user's word. Unique kebab id; text ≤10 words, required when new; rewrite it only when what remains changes, never for style. A new item that comes out of another carries from (rel followup if it follows its closure); an item closed because another absorbed it carries into.
- Placement: the final line carries gist, thread and only items no single paragraph discusses; several items there means you batched, so move them up. For a row in a table or list, put the line after that block and add "at":"first words of the row".
- Turns the user didn't start: changes only. Omit empty fields. Don't mention the ledger in prose. After a compaction, call the `ledger` tool with action `brief`.
