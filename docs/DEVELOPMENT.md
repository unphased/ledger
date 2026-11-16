# Development

`make test` runs Rust tests, Claude plugin tests and validation, then the TypeScript typecheck. The latter checks use the Claude Code CLI and the generated type declarations under `claude/.claude-plugin/types/`; these declarations are ignored and are not committed. If they are missing, copy the generated `types/` directory from a checkout where Claude Code has created it:

```sh
cp -R /path/to/checkout/claude/.claude-plugin/types claude/.claude-plugin/
make test
```

CI runs `cargo fmt --check` and `cargo test --locked`; it cannot run the plugin suite or typecheck without the Claude CLI and its generated declarations.

`scripts/land <worktree>` lands a job: it merges the job branch into `master` with `--no-ff` in a staging worktree (`<worktree dir>/.land`), runs `make test` on the merge, installs that binary, fast-forwards `master` to the merge commit, pushes, and removes the job worktree and branch. The binary goes first because the Claude mod reloads as soon as its files change. Back a job out with `git revert -m 1 <Land commit>`.

```mermaid
flowchart LR
  J[job-x worktree] -->|merge --no-ff| S[staging .land] --> T[make test] --> I[cargo install] --> M[master ff to merge] --> P[push, remove job]
```
