---
name: ledger-review
description: Review the session ledger's open asks, thread labels and tags and clean them up. Use only when the user asks to review, audit, triage or clean up the ledger, its asks, tags or loose ends.
---

# Ledger review

The user wants their loose ends audited. Asks are never closed by time; only evidence or the user's word closes one.

1. Call the `ledger` tool with `show`: every exchange (`#n · gist · thread`), open asks with where they were raised and their age, and closed asks with where they were settled.
2. For each open ask, look for evidence in this order, cheaply: this conversation; `git log --oneline` and status of the repos involved; files or docs the ask names. Do not grep home directories.
3. Classify each ask:
   - **done / answered** — evidence it was delivered; cite it (commit, file, exchange).
   - **superseded** — a later ask or decision replaced it; name which.
   - **documented** — parked in a plan/doc; keep it open but rewrite its text to point there (e.g. "Build out docs/plan.md").
   - **unclear** — needs the user's call.
   - **open** — still live; leave it.
   Merge duplicates (supersede the weaker one) and tighten vague texts. A closed ask that later work shows is unfinished can be reopened by raising it again with the same id.
4. Review thread labels: the pane groups consecutive exchanges sharing a label. Look for one topic split across alternating labels, labels that no longer describe their exchanges, and side work filed under the wrong thread. Propose relabels as ranges (`#93–#96 → Repo housekeeping`).
5. Review tags (the colored chips; Haiku makes them from the pane, you can do better): call `ledger` with `tags` for each tag's members and what is untagged. Propose a better set: merge overlapping tags, split bloated ones, rename vague ones, add missing topics (at most 12), and fill memberships, remembering an item can carry several tags. When the user gives a direction for the tags ("split by repo", "one per feature"), follow it.
6. Show one compact table for asks (`id · raised · age · verdict · evidence/new text`), then the proposed relabels, then the proposed tag set (name · members · change), then a short question list for **unclear** items.
7. Apply: confident verdicts, relabels and tag changes at once if the user asked to clean up, otherwise after they confirm. Never settle **unclear** asks without the user's word.
   - Asks: this reply's ledger trailer (`updates` with a status to settle or a text to rewrite; `asks` to reopen).
   - Relabels: one `ledger` tool `amend` call per exchange, with `n` and the new `thread`.
   - Tags: one `ledger` tool `set_tags` call with the complete new set (it replaces all tags); pass `from` with the old name when renaming so the tag keeps its color.
