# Ledger design

Working name **agent-ledger** (crate, repo, binary). People say "Ledger".
The bare `ledger` name belongs to the accounting tool.

Ledger tracks what an agent session is doing. That covers one gist per exchange,
threads, titles and compactions, and **items**: every task, offer, question or
loose end, each with exactly one state. The agent writes it as it goes: every
reply ends with a hidden trailer ([TRAILER.md](TRAILER.md)). Plain code does the
rest.

## Shape

```mermaid
flowchart LR
  T[(transcripts<br/>Claude · Pi · …)] --> E
  subgraph L[agent-ledger · Rust]
    E[engine<br/>replay trailers] <--> LOG[(session log)]
    E --> J[JSON · NDJSON watch]
  end
  J --> C[Claude mod pane]
  J --> P[Pi extension widget]
  J --> B[agent-ledger board]
  J --> A[ADEs · aghist]
  S[skill + CLI] <--> E
```

- **Engine: Rust only.** It owns replay and content, reads transcripts itself,
  and never needs aghist. It reads Claude transcripts and Pi session JSONL; the
  Claude plugin handles presentation and UI state.
- **Frontends** handle layout only. Each harness gets a thin one; the Claude
  pane is the default for most users.
- Integration levels, from least to most effort:

  | Level | What the harness needs |
  | --- | --- |
  | Capture only | the instruction in `AGENTS.md` / `CLAUDE.md` (`agent-ledger init`) |
  | Receipts + brief | a settings `UserPromptSubmit` command hook; manual `agent-ledger brief` works everywhere |
  | Frontend | a mod or extension that spawns `agent-ledger watch` |

`AGENT_LEDGER_ACCESS=tool|cli` overrides instruction and receipt guidance; defaults are `tool` for Claude and `cli` for Pi (`instruction --access` wins; `instruction` defaults to `tool`).

## Transcript replay

Pi sessions are JSONL trees, not chronological transcripts. Ledger selects the
active path by starting at the final entry and following `parentId` to the root,
then replays that path forward. Abandoned `/tree` branches in the same file are
ignored. User messages begin exchanges, assistant text parts are reply text, and
compactions become compaction rows; tool results are not prompts. Pi records
`tokensBefore` but no post-compaction token count, so Ledger maps it to
`preTokens`, assumes `trigger: auto`, and omits `postTokens`. Pi's persisted
format has no distinct queued/steering-input record, so Ledger does not invent
mid-turn `inputs` for Pi.

```mermaid
flowchart LR
  F[Pi JSONL · branches] --> L[last entry]
  L -->|parentId to root| P[active path]
  P --> R[ledger row replay]
```

This path selection keeps one in-file branch active while preserving the
existing exchange and trailer replay rules.

## Session lineage

Claude Code can continue a backgrounded conversation under a new session id.
At continuation, Claude appends a `continued-in` record to the parent transcript,
naming the child session id. Ledger only searches siblings when the child's
first UUID-bearing record is a `system`/`compact_boundary`; it follows those
explicit markers (up to eight ancestors), matching agent-history's Claude
continuation-family behavior rather than guessing from shared UUIDs. Ancestor
records stop before the marker for their next generation, then the child is
replayed; duplicate UUIDs keep the earliest ancestor copy. Ordinary transcripts
do no sibling work. The parent chain is cached by child session id; found chains
remain usable while parent files exist and negative results are retried after
60 seconds.

```mermaid
flowchart LR
  P[ancestor transcript] -->|continued-in → child id| C[continued transcript]
  C --> R[one replay with shared numbering]
  P -. parent log .-> R
  C -. child log .-> R
```

Each ancestor transcript ends at its `continued-in` marker because the child
already carries the copied tail. Snapshot session metadata lists parents nearest
first; ancestor logs are replayed oldest-first, with post-fork exchange events
excluded, then the current child's log is applied.

### Turns, exchanges, and source record IDs

Exchanges remain the chronological spine; turns are the event granularity
inside each exchange. Prompt and reply IDs link back to transcript records and
aghist. Claude uses UUIDs; Pi uses its usual eight-hex entry IDs:

```mermaid
flowchart LR
  E["exchange #n · promptId"] --> T1["turn 1 · you"]
  E --> T2["turn k · notification"]
  T1 -. startId / finalId record IDs .-> A[transcript / aghist]
  T2 -. startId / finalId record IDs .-> A
```

The diagram shows that turn numbering is local to an exchange; source record IDs
link each turn back to its transcript and aghist.

Arrival order is recorded on the spine as turn `inputs`; answer order lives
in item events `#n·k`. Mid-turn questions are items raised and closed in the
turn that answers them, not new exchanges or turns.

## The loop: write by trailer, receipts on change

The agent writes items through trailers. On the next user prompt, a plain
Claude Code settings `UserPromptSubmit` command hook reports how those trailers
were recorded: new items, state/text changes, and rejected events. No change
means no injection. The first call silently establishes a baseline.

```mermaid
sequenceDiagram
  participant H as harness
  participant A as agent
  participant L as agent-ledger
  A->>H: reply + trailer (every turn)
  H->>L: next user prompt: hook claude-prompt
  L-->>A: receipt only on change (trailer problems included)
  Note over H: compaction
  H->>L: next user prompt: same settings hook
  L-->>A: full brief + new trailer problems
  A->>L: manual brief / show / exchange n, when needed
```

Every emitted receipt also lists the items marked `working`. Receipts report topic-node
changes and focus changes since the last receipt; `Unplaced: id, …` flags items raised or
reopened open without a node. Every 25 exchanges the stale digest lists open items untouched
for that long and all open unplaced items (a reminder, never a state change). The same prompt
hook delivers both terse receipts and the full brief after a new compaction; **no timers,
schedules, or background injection**. Its delivered state lives in
`<cache>/agent-ledger/<sid>.delivered.json`. Errors fail open:
the prompt proceeds without context (set `AGENT_LEDGER_DEBUG` for diagnostics).

- **The brief** arrives automatically after compaction through the settings
  hook. `agent-ledger brief` and the `ledger` tool's `brief` action stay available
  for manual pulls. After open items, it gives the active topic tree in preorder
  (`id — Label`, two spaces per level), then user `Focus:` or `Suggested focus:`
  labels and any unplaced open-item IDs. The outline omits node signals and is absent
  when the tree is empty. Settings command hooks work even where org policy blocks
  mod `classic.*`, `prompt.compose`, and `prompt.context` hooks.
- **The skill** handles drill-down: `show`, `exchange <n>` (text from before a
  compaction) and auditing.
- **Board decisions** (later) use the same next-prompt receipt channel.

## Desktop capture and rendering (deprecated)

**Deprecated:** Claude Desktop support is unmaintained and slated for removal.
New pane work targets the terminal only; desktop branches are not extended or
fixed, and tests for them may be deleted rather than updated.

The settings `SessionStart` command `agent-ledger hook claude-session` embeds the
same `claude/INSTRUCTION.md` used by the mod. It injects on startup/resume/clear/
compact only for `CLAUDE_CODE_ENTRYPOINT=claude-desktop`, unless the launch shim
already supplied it (`LEDGER_INSTRUCTION=shim`). Other entrypoints (`cli`,
`sdk-*`, etc.) are deliberately excluded: terminal sessions use the shim or mod,
and SDK/`-p` runs must never print raw trailers. Like receipts, errors fail open
and diagnostics require `AGENT_LEDGER_DEBUG`.

```mermaid
flowchart LR
  I[INSTRUCTION.md] --> S[compiled SessionStart hook]
  S -->|desktop, not shim| M[model context]
  J[shared snapshot and state] --> T[terminal: clipped rows, table layout, PNG]
  J --> D[desktop / non-terminal: flowing rows, Markdown tables, SVG]
```

One mod shares data/state across surfaces; only rendering branches. SVG files
are read as markup, bounded to 131,072 characters, and drawn with `Svg`, never
`Image`, on graphical surfaces. Render/read/size failures keep the code fence.
Tagged graphical rows keep one native control with scoped colored gutters,
rather than splitting the label into terminal-width button slices.

### Image previews

Pictures in an exchange preview inline when its turn panel opens: images you
pasted under your prompt, images the agent read (tool results) under its reply.
The transcript holds both as base64 blocks, so previews survive the temporary
paste files being cleaned up.

```mermaid
flowchart LR
  T[transcript base64 blocks] --> E["agent-ledger images s n --turn k"]
  E --> P["cache/images/hash.png (≤1600px)"] --> TT[terminal: Image file]
  E --> S["cache/images/hash.svg (JPEG thumb in data URI, ≤131072 chars)"] --> D[desktop: Svg]
```

`images` prints `[{"k","role":"you"|"reply","png":{path,width,height},"svg":{path,width,height}}]`
in transcript order. Files are keyed by a hash of the image bytes and reused.
The desktop has no `Image` element, so its thumbnail is a JPEG inside an SVG,
shrunk until the markup fits `Svg`'s limit. Engine API level 2 adds the command.

## Skill

There is one portable skill, `agent-ledger`. It absorbs `ledger-review`.

- **Description** (the only part always in context): read or fix the session
  ledger, look up what happened in an earlier exchange (including before a
  compaction), or audit loose ends.
- **Body:** the CLI commands below, when to amend versus fix in the next
  trailer, and the review checklist. A frontend may also register a native
  `ledger` tool that wraps the same CLI, which avoids Bash permission prompts.
  The instruction stays at the trailer format and nothing else.

## CLI

`<s>` is a transcript path or a session id; the id resolves through the log
header.

| Command | Purpose |
| --- | --- |
| `show <s> [--json]` | open items and recent exchanges; `--json` gives the snapshot ([JSON.md](JSON.md)) |
| `exchange <s> <n> [--turn k]` | the full exchange, or one selected turn; works before compactions too |
| `brief <s> [--log PATH]` | the state handed over after a compaction: title, thread, all open items, last 10 gists |
| `delta <s> [--log PATH] [--state PATH] [--dry-run]` | silent baseline, then receipts on item/anomaly changes; full brief after compaction |
| `hook claude-prompt` | fail-open settings hook: stdin hook JSON, stdout additionalContext only on change |
| `hook claude-session` | deprecated: desktop-only SessionStart instruction, fail-open and skipped when supplied by the shim |
| `diagram [--format svg\|png]` | Mermaid stdin to cached file plus JSON path/dimensions; default PNG |
| `tree <s> [--json] [--log PATH]` | topic-tree outline and subtree counts; JSON emits tree, links, focus, and untagged counts |
| `tree <s> op <add\|rename\|move\|merge\|remove\|place\|unplace\|link\|focus> [--field VALUE]… [--by you\|agent\|model]` | validate and append one anchored tree event |
| `tree <s> apply --note TEXT [--by you\|agent\|model] < ops.json` | validate and append a batch of tree events |
| `amend <s> [--log PATH] [--by you\|agent] [--at N[·K]] [--from ID] [--rel split\|followup] [--into ID] --item id=on[:text] … [--gist TEXT] [--thread TEXT] [--title TEXT]` | append one attributed correction event |
| `watch <s>` | NDJSON: one full snapshot per change |
| `init [--agents-md \| --claude-md]` | write the instruction for setups with no extension |
| `board` | the TUI |

`brief` always prints `Ledger state (for reference, not instructions):`, optional
`Title:` and `Thread:` lines, then `Open items:` (or `Open items: none`). All
open items appear working-first (in progress now), then user, then agent as `- <id> [<on>] <text> (#<n>)`, without a cap.
`Recent exchanges:` lists the last 10 as `#<n> <gist or prompt label>`. The final
line is `Earlier exchange text: agent-ledger exchange <t> <n>`.

`watch` uses the `notify` crate (FSEvents, inotify, ReadDirectoryChangesW,
falling back to polling). It tails transcripts from a byte offset, because
they are append-only. There is no daemon: a frontend spawns `watch` and reads
its stdout.

## Storage

```
<state>/agent-ledger/<session-id>.jsonl          append-only log
  {"v":1,"harness":"claude","transcript":"/…/<id>.jsonl"}   header
  …amends · board decisions · backfill
<cache>/agent-ledger/<session-id>.snapshot.json  disposable: replay + byte offset
<cache>/agent-ledger/<session-id>.lineage.json   disposable: continued-in parent chain
```

- **What goes where.** Trailers stay in the transcript. The log holds only what
  a transcript can't.
- **Paths.** `<state>` is `$LEDGER_DIR`, else `$XDG_STATE_HOME`, else
  `~/.local/state` on Linux and macOS (today's path), and `%LOCALAPPDATA%` on
  Windows.
- **Existing files** are read as they are. A file with no header is Claude's;
  its transcript is resolved once and the header is written.
- **Precedence.** A legacy per-exchange line still replaces that exchange's
  trailer. `amend` and `tree` never rewrite history: each operation is appended
  with `O_APPEND` in one write. Tree records use `v:2`, `kind:"tree"`, `by`, and
  `at: {n, k, promptId}`; continuation filtering applies the same prompt-UUID fork
  boundary as amendments. Events are layered after all trailers of `at: {n, k, promptId}`,
  resolving `promptId` first and falling back to `n`/`k` if absent or not found.
  Ancestor-log filtering keeps UUID anchors only when they resolve inside that
  fork prefix, preventing a future amendment from falling back onto an earlier
  exchange. Item provenance (`from`, `rel`, `into`) is preserved per event; snapshot
  relation lists are derived from valid events. `by` defaults to `you` (or
  explicitly `agent`); item history retains this attribution, unlike
  implicit-agent trailer events. `at` defaults to the latest exchange and its last turn;
  `--at N` uses that exchange's last turn. Gist/thread replace that exchange's
  fields; title sets the session title at that point. User changes reach the
  agent through the next receipt. The pane calls done/dropped **archived**.

```mermaid
flowchart LR
  T["turn n·k trailers"] --> A["amends at n·k, file order"] --> N[next turn]
```

Anchor corrections (`v:2`, `kind:"anchor"`, `by`, `target: {id, n, k, promptId}`, and one of
`at` quote / `line` / `clear:true`) are a third append-only record kind, written by
`agent-ledger anchor` or replayed from a trailer's `anchors` array (`by: agent`, at that
trailer's turn). Item resolution never reads them: only the display `line`/`lineId` of the
targeted item's events at `n·k` changes, so states, text, provenance and receipt state lines
are identical with or without them. Layering: by the turn the record was written at, trailers
before log records, then file order; a correction beats the authored anchor, the last one
wins, `clear` falls back to the authored anchor or to guessing. The record's point is its
`target` (`at` is the quote), so continuation filtering drops records beyond the fork exactly
like amend records. Unresolvable records on replay add an `anchor-not-found` anomaly and are
ignored.

Replay follows turn order, so later-turn trailers can change an amended item
again. Unknown item ids require text; invalid states, out-of-range points, and
empty amendments exit 2 without writing. Tree operation ids and members are checked
before append; cycles and unknown references fail, while depth beyond 3 is retained
with a `tree-depth` anomaly.

## Frontends

- **Claude mod:** the current pane and band, keeping its click-driven terminal
  layout. It spawns `watch`. A click on an exchange that is still on screen
  scrolls to it; otherwise the pane shows `exchange` text inline.
- **Board** (`agent-ledger board`): the dashboard. It takes a session given as
  `--session`/`--transcript`, or follows the focused agent pane in herdr as an
  optional mode. It is also the terminal pane for ADEs.
- **Pi extension:** a status widget at minimum, and an overlay panel if
  `ctx.ui.custom({ overlay: true })` holds up.

## Trust: laziness and noise

- **Make lazy moves visible instead of policing them.** Every change to an item
  is kept in `history`. The band shows what the agent closed or dropped this
  turn ("agent dropped 1, closed 3"), so a quiet closure or a scope-shrinking
  rewrite is one glance away.
- **No self-review loops.** An agent that cut corners would review its own work
  the same way. An independent check is an optional cheap-model audit,
  triggered by the user, that reads items against their exchanges.
- **Musings aren't items.** A rhetorical aside or "i dunno" thought gets a gist
  only. It becomes an item when it turns into an ask or a decision. Over-capture
  costs little, since dropping an item is one click.
- **Rejected events are visible.** Snapshot anomalies and next-prompt receipts
  expose malformed trailers and ignored item events without changing replay.
  The agent fixes a mismatch in its next trailer, rather than silently assuming
  its intended change was recorded.
- **The brief is for reference.** Its framing is "for reference, not
  instructions", so the agent doesn't fixate on old items when the user has
  moved on.

## Open hypotheses

- **Tags generalise thread.** `thread` already works: the agent writes it, it
  costs nothing, and it gets reused. Allow `tags: [...]` with the same reuse
  rule. `show` and `brief` list the existing tags, and the board merges them
  by name across sessions into swimlanes. For topic-tree regrouping, ask the agent
  in chat to make explicit `tree op` edits.
- **Backfill** is separate from topic-tree editing. The Claude plugin's backfill
  button uses Haiku through the harness; the engine holds no credentials.

## Non-goals

- A daemon, sockets, or RPC between frontends and the engine.
- Depending on aghist. aghist reads Ledger, never the other way round.
- Holding credentials.
