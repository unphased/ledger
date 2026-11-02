# Claude Code session ledger

Design for the standalone engine and frontends: [docs/DESIGN.md](docs/DESIGN.md)
([trailer](docs/TRAILER.md), [JSON](docs/JSON.md)).

The `claude/` plugin keeps a compact, per-session ledger beside the transcript.
Each session has a `<session-id>.jsonl` file under `$LEDGER_DIR`, else
`$XDG_STATE_HOME/ledger/`, else `$HOME/.local/state/ledger/`. It contains one
JSON object per exchange, including its version, exchange number, prompt UUID,
and any recorded annotation (gist, thread, asks, updates, or title). The file is
append/update-oriented; the latest line for a prompt takes precedence. Transcript
trailers are the fallback when an exchange has no ledger line. The trailer
instruction is [`claude/INSTRUCTION.md`](claude/INSTRUCTION.md).

Claude profiles load the plugin by linking its `claude/` directory into
`<profile>/skills/ledger` and enabling `ledger@skills-dir`. The shared Claude
profile reconciler in `~/util/pi/claude/ensure-profile.sh` manages those links.

## Standalone CLI

Build/install the Rust replay engine (no jq needed at runtime):

```sh
make install
agent-ledger show path/to/session.jsonl --json
agent-ledger show path/to/session.jsonl
agent-ledger exchange path/to/session.jsonl 1
agent-ledger brief path/to/session.jsonl
```

Transcript commands accept `--log PATH`; otherwise they use the session-log directory
above and the transcript's file stem. `exchange` returns full, unclipped text.
`brief` always prints restored context: title/thread, all open items (user first),
and the last 10 exchanges. It is for compaction/resume, not per-turn injection.

## First version

`make install` installs `agent-ledger` into Cargo's bin directory; keep that
on PATH (normally `~/.cargo/bin`). Set `AGENT_LEDGER_BIN` to a binary path to
override the default `agent-ledger` command.

The Claude mod loads the pane and band with `show --json`. Clicking an exchange
toggles its full Markdown inline; `jump` scrolls to its transcript response when
available. Item rows scroll first, expanding inline if unavailable. The `ledger`
tool also accepts `action: "exchange", n: 1`. Mermaid fences render inline when
`mmdc` is available; set `AGENT_LEDGER_MMDC` to override its path. Rendered
images cache in `<cache>/agent-ledger/diagrams/`, where `<cache>` is
`$XDG_CACHE_HOME`, otherwise `~/.cache` (`%LOCALAPPDATA%` on Windows).
After compaction, `brief` restores ledger context automatically. The band quietly
counts items completed or dropped this turn.
GFM tables in inline exchanges are laid out to the pane width.

If the binary is missing, fails, or returns an invalid snapshot, the mod falls
back to its existing jq + TypeScript engine and labels the band `legacy engine`.
Archived exchange text and the compaction brief require a working binary.

`make fixtures` regenerates synthetic snapshots from the TS engine using jq,
including the plugin-local test bundle required by Claude's import sandbox.
To compare local transcripts without copying them:

```sh
node --experimental-strip-types scripts/parity.mjs path/to/session.jsonl
```

Run all Rust and plugin checks from this directory with:

```sh
make test
```
