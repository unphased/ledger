---
name: ledger-review
description: Review the session ledger's open asks for staleness and clean them up. Use only when the user asks to review, audit, triage or clean up ledger asks or loose ends.
---

# Ledger review

The user wants their loose ends audited. Asks are never closed by time; only evidence or the user's word closes one.

1. Call the `ledger` tool with `show` to get open asks (id, text, exchange raised) and the current exchange number.
2. For each open ask, look for evidence in this order, cheaply: this conversation; `git log --oneline` and status of the repos involved; files or docs the ask names. Do not grep home directories.
3. Classify each ask:
   - **done / answered** — evidence it was delivered; cite it (commit, file, exchange).
   - **superseded** — a later ask or decision replaced it; name which.
   - **documented** — parked in a plan/doc; keep it open but rewrite its text to point there (e.g. "Build out docs/plan.md").
   - **unclear** — needs the user's call.
   - **open** — still live; leave it.
   Merge duplicates (supersede the weaker one) and tighten vague texts.
4. Show one compact table: `id · age (exchanges) · verdict · evidence/new text`. Put **unclear** items in a short question list.
5. Apply via the ledger trailer `updates` (status for settled ones, text for rewrites): confident verdicts at once if the user asked to clean up, otherwise after they confirm. Never settle **unclear** asks without the user's word.
