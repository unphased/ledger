# ledger

Ledger is a local, per-session work tracker for coding-agent conversations. It records exchanges and threads, plus items such as tasks and questions, each with one current state. The agent updates it with compact inline markers in its replies (stripped from display); `agent-ledger` reads the transcript and supplies change receipts back to the agent. The Claude Code plugin shows the ledger in a pane beside the chat.

> **Claude Desktop is deprecated.** The pane, instruction and hooks target the Claude Code terminal. Desktop rendering branches and `hook claude-session` remain but are unmaintained and slated for removal; fixes land for the terminal only.

```mermaid
flowchart LR
  A[Agent] -->|inline markers| T[Session transcript]
  T --> L[agent-ledger]
  L -->|receipt on change| A
  L --> P[Ledger pane beside chat]
```

The agent writes state into the transcript; the CLI replays it for receipts and the plugin pane.

## Install

Install the CLI from crates.io, or from a checkout:

```sh
cargo install agent-ledger
# Or, from this repository:
make install
```

In Claude Code, add the marketplace and install its `ledger` plugin:

```text
/plugin marketplace add unphased/ledger
/plugin install ledger@ledger
```

The marketplace name is `ledger`. The plugin needs `agent-ledger` on `PATH`; it stays fail-open if the executable is unavailable.

## Claude Code settings

Merge these two command hooks into your Claude Code `settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [{
      "hooks": [{
        "type": "command",
        "command": "command -v agent-ledger >/dev/null 2>&1 && agent-ledger hook claude-prompt || true"
      }]
    }],
    "SessionStart": [{
      "hooks": [{
        "type": "command",
        "command": "command -v agent-ledger >/dev/null 2>&1 && agent-ledger hook claude-session || true"
      }]
    }]
  }
}
```

`UserPromptSubmit` delivers receipts only when recorded items or trailer problems change. `SessionStart` supplies the instruction on Claude Desktop (deprecated); errors and a missing binary do not block a prompt.

The plugin normally delivers [`claude/INSTRUCTION-v3.md`](claude/INSTRUCTION-v3.md) (inline markers; `AGENT_LEDGER_TRAILER=v2` picks the hidden-trailer [`INSTRUCTION.md`](claude/INSTRUCTION.md)) through its `prompt.compose` mod hook. If your organization's policy blocks mod prompt hooks, start Claude Code with:

```sh
claude --append-system-prompt-file claude/INSTRUCTION-v3.md
```

## CLI

| Command | Purpose |
| --- | --- |
| `agent-ledger instruction [--access tool\|cli]` | Print the trailer instruction |
| `agent-ledger show <transcript> [--json]` | Show the session ledger |
| `agent-ledger exchange <transcript> <n>` | Read an exchange's full text |
| `agent-ledger brief <transcript>` | Restore compact ledger context |
| `agent-ledger delta <transcript>` | Print changes since the last receipt |
| `agent-ledger amend <transcript> ...` | Append a correction or state change |
| `agent-ledger anchor <transcript> --item ID --event N[·K] (--at TEXT \| --line L \| --clear)` | Correct where an item event is anchored in the reply |
| `agent-ledger hook claude-prompt` | Deliver a prompt receipt |
| `agent-ledger hook claude-session` | Supply the Desktop session instruction (deprecated) |
| `agent-ledger tree <transcript> ...` | Inspect or edit the topic tree |
| `agent-ledger images <transcript> <n>` | List exchange image previews |
| `agent-ledger diagram` / `table` | Render Mermaid or lay out a Markdown table |

Run `agent-ledger --help` for command options. Transcript commands accept `--log PATH` to select the session log.

For other harnesses, append CLI guidance with `agent-ledger instruction --access cli >> AGENTS.md`.
`AGENT_LEDGER_ACCESS=tool|cli` overrides guidance (Claude defaults to `tool`, Pi to `cli`);
`instruction` defaults to `tool`, and its `--access` flag wins over the environment.

## Priority view

Select **◎ priority** in the pane to rank open items by their recorded activity and recency. The terminal plot shows effort vertically and recency horizontally (newer on the right); item colors indicate state. Select a ranked item to jump to it in the chronological view.

## Interaction lab

Select **∴ lab** for a developer test page that compares clickable-row styles: whole-row button, whole-row link, link chip and button chip. The page explains what to try, and its press log shows what received each click. It never changes the ledger.

## Recap

The pane ends with an optional `agent-history` recap: **Now**, **Progress**, and clickable **Surfaced** item IDs (⚑ means waiting). Chips reveal the ledger's own Open/Archived rows. `[run]` refreshes the recap, `[ask]` answers an inline question, and `[open]` selects this session in agent-history through Herdr or Ghostty.

```text
Claude turn.complete → background recap tick → refresh Recap
```

Auto recap is **on by default** after every completed Claude turn; `[auto: off]` disables it for this session. Only one recap operation runs at once, and ticks skip model calls when already current. The dot shows idle (●), running (◐), or failure (red ●); collapse and auto settings persist. A missing `agent-history` only shows a diagnostic and does not affect the ledger or block turns.

## Optional integrations

When a transcript reply is no longer scrollable, the pane's `jump` action can open the exact turn through `agent-history`. If installed, it tries the Herdr agent-history opener first, then opens a new Ghostty window when Ghostty is frontmost. These are optional; the pane still works without them.

## Documentation

- [Design](docs/DESIGN.md)
- [Trailer format](docs/TRAILER.md)
- [JSON format](docs/JSON.md)
- [Ontology](docs/ONTOLOGY.md)
- [Roadmap](docs/ROADMAP.md)
- [Development notes](docs/DEVELOPMENT.md)
