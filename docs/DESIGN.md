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

- The **engine** owns all the logic and all the content. It reads transcripts
  itself and never needs aghist.
- **Frontends** handle layout only. Each harness gets a thin one; the Claude
  pane is the default for most users.
- Integration levels, from least to most effort:

  | Level | What the harness needs |
  | --- | --- |
  | Capture only | the instruction in `AGENTS.md` / `CLAUDE.md` (`agent-ledger init`) |
  | Receipts + brief | a settings `UserPromptSubmit` command hook; manual `agent-ledger brief` works everywhere |
  | Frontend | a mod or extension that spawns `agent-ledger watch` |

### Turns, exchanges, and UUIDs

Exchanges remain the chronological spine; turns are the event granularity
inside each exchange. Prompt and reply UUIDs are the join keys to transcript
records and aghist:

```mermaid
flowchart LR
  E["exchange #n · promptId"] --> T1["turn 1 · you"]
  E --> T2["turn k · notification"]
  T1 -. startId / finalId UUIDs .-> A[transcript / aghist]
  T2 -. startId / finalId UUIDs .-> A
```

The diagram shows that turn numbering is local to an exchange; UUIDs link each
turn back to the source transcript and aghist.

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

The same prompt hook delivers both terse receipts and the full brief after a
new compaction; **no timers, schedules, or background injection**. Its delivered
state lives in `<cache>/agent-ledger/<sid>.delivered.json`. Errors fail open:
the prompt proceeds without context (set `AGENT_LEDGER_DEBUG` for diagnostics).

- **The brief** arrives automatically after compaction through the settings
  hook. `agent-ledger brief` and the `ledger` tool's `brief` action stay available
  for manual pulls. Settings command hooks work even where org policy blocks
  mod `classic.*`, `prompt.compose`, and `prompt.context` hooks.
- **The skill** handles drill-down: `show`, `exchange <n>` (text from before a
  compaction) and auditing.
- **Board decisions** (later) use the same next-prompt receipt channel.

## Desktop capture and rendering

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
| `hook claude-session` | desktop-only SessionStart instruction, fail-open and skipped when supplied by the shim |
| `diagram [--format svg\|png]` | Mermaid stdin to cached file plus JSON path/dimensions; default PNG |
| `amend <s> [--log PATH] [--by you\|agent] [--at N[·K]] --item id=on[:text] … [--gist TEXT] [--thread TEXT] [--title TEXT]` | append one attributed correction event |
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
  …amends · board decisions · parent links · backfill
<cache>/agent-ledger/<session-id>.snapshot.json  disposable: replay + byte offset
```

- **What goes where.** Trailers stay in the transcript. The log holds only what
  a transcript can't.
- **Paths.** `<state>` is `$LEDGER_DIR`, else `$XDG_STATE_HOME`, else
  `~/.local/state` on Linux and macOS (today's path), and `%LOCALAPPDATA%` on
  Windows.
- **Existing files** are read as they are. A file with no header is Claude's;
  its transcript is resolved once and the header is written.
- **Precedence.** A legacy per-exchange line still replaces that exchange's
  trailer. `amend` never rewrites it: one v2 event is appended with `O_APPEND`
  in a single write. Events are layered after all trailers of `at: {n, k}`,
  in file order at the same point. `by` defaults to `you` (or explicitly
  `agent`); item history retains this attribution, unlike implicit-agent
  trailer events. `at` defaults to the latest exchange and its last turn;
  `--at N` uses that exchange's last turn. Gist/thread replace that exchange's
  fields; title sets the session title at that point. User changes reach the
  agent through the next receipt. The pane calls done/dropped **archived**.

```mermaid
flowchart LR
  T["turn n·k trailers"] --> A["amends at n·k, file order"] --> N[next turn]
```

Replay follows turn order, so later-turn trailers can change an amended item
again. Unknown item ids require text; invalid states, out-of-range points, and
empty amendments exit 2 without writing.

## Frontends

- **Claude mod:** the current pane and band, keeping its click-driven terminal
  layout. It spawns `watch`. A click on an exchange that is still on screen
  scrolls to it; otherwise the pane shows `exchange` text inline.
- **Board** (`agent-ledger board`): the dashboard. It takes a session given as
  `--session`/`--transcript`, or follows the focused agent pane in herdr as an
  optional mode. It is also the terminal pane for ADEs.
- **Pi extension:** a status widget at minimum, and an overlay panel if
  `ctx.ui.custom({ overlay: true })` holds up.

## Stages

Each stage is a tracer: it runs end to end before the next starts.

```mermaid
flowchart LR
  S0[0 fixtures] --> S1[1 Rust show --json] --> S2[2 exchange · brief · amend · watch]
  S2 --> S3[3 Claude pane on watch<br/>shadow, then switch, drop jq]
  S3 --> S4[4 skill · init · brief hook]
  S4 --> S5[5 board] --> S6[6 Pi] --> S7[7 publish]
```

0. **Fixtures.** Language-neutral fixtures (`fixtures/<case>/transcript.jsonl`,
   an optional `log.jsonl`, and `expected.json`). The TS engine runs them.
   Every dogfood tweak to replay starts as a new fixture.
1. **Rust core** passes the same fixtures.
2. **The rest of the CLI:** `exchange`, `brief`, `amend` and `watch`.
3. **The Claude pane** runs on `watch`. At first it runs both engines and shows
   a toast when they disagree; then it switches over, and the TS replay and jq
   go.
4. **Skill and capture:** the skill, `init`, and the brief hook. This is the
   extensionless setup.
5. **The board.**
6. **The Pi frontend**, plus a Pi transcript reader.
7. **Publish:**
   - rename the repo;
   - MIT/Apache licence;
   - CI on macOS, Linux and Windows, plus release binaries;
   - README with a demo;
   - audit the history first.

## First version (dogfood cut)

Only what relieves the current pain: context from before a compaction, and the
brief. Everything else above is the target, not yet built.

| Built now | Deferred |
| --- | --- |
| fixtures generated from the TS engine; Rust passes them; parity script over real sessions | `watch`, notify, byte offsets, snapshot cache |
| `show [--json]`, `exchange`, `brief`, append-only `amend`, taking a transcript path only | session-id lookup, log header, `init` |
| the pane runs `show --json` each turn instead of jq + the TS replay, and falls back to the old path if the binary fails | shadow toasts (fixtures plus parity do that job) |
| a click on an exchange gone from the transcript shows `exchange` text inline | the board, Pi, the skill (the mod's `ledger` tool gains an `exchange` action meanwhile) |
| change receipts and automatic post-compaction brief through a settings command hook; `brief` also available for manual pulls | Windows CI, publishing |

The log stays at today's `<state>/ledger/<sid>.jsonl`, with no header.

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
  by name across sessions into swimlanes. AI does the grouping and manual
  edits stay possible; regrouping with an axis prompt is the power tool.
  Tested by dogfooding after stage 3.
- **Model calls** (backfill, regrouping) go through a configured command
  (`claude -p --model haiku`), so the engine never holds credentials. aghist
  can show them as their own agent type.

## Non-goals

- A daemon, sockets, or RPC between frontends and the engine.
- Depending on aghist. aghist reads Ledger, never the other way round.
- Holding credentials.
