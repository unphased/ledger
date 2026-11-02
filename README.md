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

Run all plugin checks from this directory with:

```sh
make test
```
