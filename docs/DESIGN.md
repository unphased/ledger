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
  | Reminder | a plain prompt hook running `agent-ledger remind` |
  | Frontend | a mod or extension that spawns `agent-ledger watch` |

## The loop: the ledger is the agent's scratchpad

The agent writes items through trailers and reads them back through the
reminder. Without the read, item state lives only in the agent's context and
drifts. That shows up as ids forgotten after a compaction, and decisions the
user made on the board that never reach the agent.

```mermaid
sequenceDiagram
  participant U as user
  participant H as harness
  participant A as agent
  participant L as agent-ledger
  U->>H: prompt
  H->>L: remind
  L-->>H: open items (ids · on · text)
  H->>A: prompt + reminder
  A->>H: reply + trailer
  H->>L: (transcript append; watch picks it up)
  U->>L: board: drop / reassign item
```

- **The reminder** is injected with each user prompt, and only when items are
  open. It's one line per item, capped at 12 plus a count for the rest. That
  costs about 100–200 tokens per turn, and it is the only way board decisions
  reach the agent.
- **The skill** handles anything deeper: reading earlier exchanges (including
  ones before a compaction), amending, and auditing.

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
| `exchange <s> <n>` | the full prompt and final reply of exchange n, before compactions too |
| `remind <s>` | reminder text; empty when nothing is open |
| `amend <s> …` | append item or exchange corrections to the log |
| `watch <s>` | NDJSON: one full snapshot per change |
| `init [--agents-md \| --claude-md]` | write the instruction for setups with no extension |
| `board` | the TUI |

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
- **Precedence.** A legacy per-exchange line replaces that exchange's trailer,
  as it does today. New amend lines are layered over the replay in order.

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
  S0[0 fixtures] --> S1[1 Rust show --json] --> S2[2 exchange · remind · amend · watch]
  S2 --> S3[3 Claude pane on watch<br/>shadow, then switch, drop jq]
  S3 --> S4[4 skill · init · remind hook]
  S4 --> S5[5 board] --> S6[6 Pi] --> S7[7 publish]
```

0. **Fixtures.** Language-neutral fixtures (`fixtures/<case>/transcript.jsonl`,
   an optional `log.jsonl`, and `expected.json`). The TS engine runs them.
   Every dogfood tweak to replay starts as a new fixture.
1. **Rust core** passes the same fixtures.
2. **The rest of the CLI:** `exchange`, `remind`, `amend` and `watch`.
3. **The Claude pane** runs on `watch`. At first it runs both engines and shows
   a toast when they disagree; then it switches over, and the TS replay and jq
   go.
4. **Skill and capture:** the skill, `init`, and the remind hook. This is the
   extensionless setup.
5. **The board.**
6. **The Pi frontend**, plus a Pi transcript reader.
7. **Publish:**
   - rename the repo;
   - MIT/Apache licence;
   - CI on macOS, Linux and Windows, plus release binaries;
   - README with a demo;
   - audit the history first.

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
- **The reminder is for reference.** Its framing is "open items, for
  reference", not "do these". Otherwise the agent fixates on old items when
  the user has moved on.

## Open hypotheses

- **Tags generalise thread.** `thread` already works: the agent writes it, it
  costs nothing, and it gets reused. Allow `tags: [...]` with the same reuse
  rule. `show` and `remind` list the existing tags, and the board merges them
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
