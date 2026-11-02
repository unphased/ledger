---
name: ledger-review
description: Review open items, thread labels, tags, and loose ends when the user asks to audit or clean up the ledger.
---

# Ledger review

1. Call `ledger` with `show` for exchanges and open/closed items.
2. Check this conversation, `git log --oneline` and repo status, then named files or docs. Do not grep home directories.
3. Classify each open item:
   - **done / answered** → `on: "done"` with evidence.
   - **superseded / declined** → `on: "dropped"`; text may point to `→ other-id`.
   - **in progress now** → `on: "working"` (this turn or a running background job).
   - **needs the user's call** → `on: "user"`.
   - **unchanged** → still open; leave its state alone.
4. Keep ids stable. Tighten vague text, merge duplicates, and reopen an item with its existing id if later work shows it is unfinished.
5. Review thread labels and tags. Propose relabels by exchange range; tags may overlap, with at most 12 total.
6. Show a compact item table (`id · raised · age · verdict · evidence/new text`), proposed relabels and tags, then questions needing the user's call.
7. Apply only when the user asked or confirmed: item changes in the reply trailer's `items` entries or `ledger` `amend` with `items`; replace tags with `set_tags`. Never mark a user-call item done or dropped without the user's word.
