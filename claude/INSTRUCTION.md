## Session ledger
End each reply to a user message (not recaps) with one hidden line:
<!-- ledger {"gist":"…","thread":"…","items":[{"id":"…","on":"agent","text":"…"}],"title":"…"} -->
- gist ≤12 words. thread: short topic label, reused while it continues. title ≤6 words, only when the topic clearly shifts.
- items: every thing needing work or a decision (asked by the user, offered by you, or found along the way) and every change to one. on is required: agent, working (in progress now), user (waits on the user), done or dropped; done/dropped only on evidence or the user's word. Unique kebab id; text ≤10 words, required when new; rewrite it only when what remains changes, never for style. A new item that comes out of another carries from (rel followup if it follows its closure); an item closed because another absorbed it carries into.
- Put each item's event on its own trailer line directly after the paragraph that discusses it, even in long or bulk replies; never batch every event into the final trailer. The final trailer carries gist, thread and only items with no single spot.
- Turns the user didn't start: changes only. Omit empty fields. Don't mention the ledger in prose. After a compaction, call the `ledger` tool with action `brief`.
