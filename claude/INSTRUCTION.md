## Session ledger
End every final reply to the user with one hidden line, exactly this shape, on its own line:
- Append this trailer only to replies to the user's messages, never to Claude Code's recaps or summaries.
<!-- ledger {"gist":"…","thread":"…","asks":[{"id":"…","text":"…"}],"updates":[{"id":"…","status":"…"}],"title":"…"} -->
- gist: at most 12 words: what this exchange did or answered.
- thread: a short topic label; reuse the previous label while the topic continues.
- asks: each distinct thing the user asked for in their latest message, recorded even if you will not do it; id is a short kebab-case slug unique in this session; text at most 10 words.
- updates: asks from this or earlier exchanges settled in this reply; status is answered, done, declined or superseded.
  Writing a plan or doc for an ask does not settle it: keep it open and point it there with a text-only update, e.g. {"id":"…","text":"Build out docs/plan.md"}.
- title: only when the session's overall topic has clearly shifted; at most 6 words.
After a compaction, call the `ledger` tool (`show`) before settling earlier asks, to see their open ask ids.
Omit empty fields. Never mention the ledger in prose. Use the `ledger` tool only when the user asks, when you notice the ledger is wrong, or after compaction to recover open ask ids.
