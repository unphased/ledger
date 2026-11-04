# Claude Code session ledger

Design for the standalone engine and frontends: [docs/DESIGN.md](docs/DESIGN.md)
([trailer](docs/TRAILER.md), [JSON](docs/JSON.md)).

The `claude/` plugin keeps a compact, per-session ledger beside the transcript.
Each session has a `<session-id>.jsonl` file under `$LEDGER_DIR`, else
`$XDG_STATE_HOME/ledger/`, else `$HOME/.local/state/ledger/`. It contains legacy
per-exchange annotations (gist, thread, items, or title) and attributed v2 amend
events, one JSON object per line. Rust `amend` only appends; legacy per-prompt
annotations still take
precedence over that exchange's transcript trailers. V2 amendments are layered
at their exchange/turn after its trailers. The trailer
instruction is [`claude/INSTRUCTION.md`](claude/INSTRUCTION.md).

Claude profiles load the plugin by linking its `claude/` directory into
`<profile>/skills/ledger` and enabling `ledger@skills-dir`. The shared Claude
profile reconciler in `~/util/pi/claude/ensure-profile.sh` manages those links.

## Standalone CLI

Install the Rust replay engine and keep Cargo's bin directory (usually
`~/.cargo/bin`) on `PATH`; the Claude plugin discovers `agent-ledger` there.
Set `AGENT_LEDGER_BIN` to override the command when it is installed elsewhere.

```sh
make install
agent-ledger show path/to/session.jsonl --json
agent-ledger show path/to/session.jsonl
agent-ledger exchange path/to/session.jsonl 1
agent-ledger brief path/to/session.jsonl
agent-ledger amend path/to/session.jsonl --item rust-amend=dropped
```

Transcript commands accept `--log PATH`; otherwise they use the session-log directory
above and the transcript's file stem. `exchange` returns full, unclipped text.
`brief` always prints restored context: title/thread, all open items (user first),
and the last 10 exchanges. It is for compaction/resume, not per-turn injection.

### Append-only corrections

```sh
agent-ledger amend <transcript> [--log PATH] [--by you|agent] [--at N[·K]] \
  [--item id=on[:text]]… [--gist TEXT] [--thread TEXT] [--title TEXT]
```

One attributed v2 JSON line is appended in one write; earlier log bytes are
unchanged. `--by` defaults to `you`, and `--at` to the latest exchange's last
turn (`--at N` uses exchange N's last turn). Repeat `--item` to change several
items together. States are `agent`, `user`, `done`, and `dropped`; the pane calls
`done`/`dropped` **archived**. New ids require text. Gist/thread replace the
selected exchange's fields; title sets the session title at that point. Supply
at least one item or metadata field. Invalid amendments exit 2 without writing.
The next `delta` receipt attributes user changes with `(by you)` or
`(archived by you)`.

### Desktop instruction (Claude Code)

Add this SessionStart command hook to `settings.json` (merge with existing hooks):

```json
{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"agent-ledger hook claude-session"}]}]}}
```

It supplies the bundled [`claude/INSTRUCTION.md`](claude/INSTRUCTION.md) on every
startup, resume, clear, and compact, even when org policy skips mod prompt hooks.
It runs only when `CLAUDE_CODE_ENTRYPOINT=claude-desktop` and
`LEDGER_INSTRUCTION` is not `shim`. Other entrypoints (`cli`, `sdk-*`, etc.) are
excluded on purpose: the terminal gets the instruction from the launch shim or
the mod, and SDK/`-p` runs must never print raw trailers. Errors fail open with
empty stdout; only `AGENT_LEDGER_DEBUG` enables stderr diagnostics.

### Change receipts (Claude Code)

Add this to Claude Code's `settings.json` (keep `agent-ledger` on PATH):

```json
{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"agent-ledger hook claude-prompt"}]}]}}
```

At the next prompt, the agent receives a terse receipt only when items or trailer
problems changed; after a new compaction it receives the full brief instead.
The first call silently establishes a baseline. This plain settings command hook
works independently of mod context hooks and never blocks a prompt on errors.
There are no timers. Set `AGENT_LEDGER_DEBUG` to log errors to stderr.

For manual inspection:

```sh
agent-ledger delta path/to/session.jsonl --state path/to/delivered.json --dry-run
```

Without `--state`, delivered state is cached at
`<cache>/agent-ledger/<sid>.delivered.json` (same cache root as diagrams below).
A missing or corrupt file establishes a fresh silent baseline. `--dry-run` never
writes state; `--log PATH` overrides the session log as with other transcript
commands. State is written atomically only after stdout is flushed; concurrent
writers take a nonblocking session lock (a busy hook quietly skips this prompt).
Ordinary errors produce no hook stdout. If output succeeds but the final rename
fails, delivery is at-least-once: the receipt can repeat on the next prompt.
Filesystem acknowledgment and stdout cannot be one atomic transaction.
Receipts describe recorded state, not instructions; fix mismatches in the next
trailer. `show --json` includes rejected-event `anomalies` when present.

## Claude plugin

The Claude mod loads the pane and band with `show --json`. `/ledger` opens the pane;
`/ledger reload` is the relief valve for a stuck or blank pane: it drops the pane's
held state and open panels, refetches the snapshot and reopens it. A pane that fails
to draw shows one line naming the error and `/ledger reload` instead of going blank.
`/ledger title` renames the session to the ledger's title.

It loads the pane and band with `show --json`. Clicking an exchange
toggles its full Markdown inline; `jump` scrolls to its transcript response when
available. If that message is no longer scrollable, Ledger locates `agent-history`
and tries the installed Herdr opener first, then a new window in frontmost Ghostty;
both paths select the exact turn UUID. Item rows open an inline inspector with
full-width prompt/reply panels; open and archived items offer `↙ prompt` to
insert their summary. The timeline has one line per exchange, including
single-exchange histories; the bold line is selected, and `jump` targets that
exchange. The `ledger`
tool also accepts `action: "exchange", n: 1`. Mermaid fences render inline when
`mmdc` is available; set `AGENT_LEDGER_MMDC` to override its path. Rendered
diagrams cache in `<cache>/agent-ledger/diagrams/`, where `<cache>` is
`$XDG_CACHE_HOME`, otherwise `~/.cache` (`%LOCALAPPDATA%` on Windows).
With the settings hook installed, `brief` restores ledger context after compaction. The band quietly
counts working, completed, or dropped item transitions this turn. Open rows use
`○` agent, `◐` working, and `↩` waiting on you. Expand an open item to archive
it with `✓ done` or `✗ drop`; these append user-attributed Rust amendments.
The `ledger` tool's `show` and `amend` actions also use the CLI (amends are
attributed to the agent).
On terminal, GFM tables in inline exchanges are laid out to the pane width and
Mermaid uses PNG images. Desktop and other non-terminal surfaces keep tables in
native Markdown, use SVG diagrams, and leave row labels unclipped. SVG markup
above the surface's 131,072-character limit falls back to its code fence, as do
render/read failures. `agent-ledger diagram --format svg|png` reads Mermaid from
stdin and prints JSON with `path`, `width`, and `height`; PNG remains the default.

If the binary is missing, fails, or returns an invalid snapshot, the pane shows
`agent-ledger unavailable: <reason> (make install)`; there is no fallback engine.

Run all Rust and plugin checks from this directory with:

```sh
make test
```

Fixture snapshots are Rust goldens. When an intentional Rust replay change
updates them, regenerate and review the complete diff before accepting it:

```sh
set -e
for dir in fixtures/*; do
  [ -f "$dir/transcript.jsonl" ] || continue
  cargo run --quiet -- show "$dir/transcript.jsonl" --json --log "$dir/log.jsonl" \
    | python3 -m json.tool > "$dir/expected.json"
done
git diff -- fixtures
```
