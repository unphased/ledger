# Development

`make test` runs Rust tests, Claude plugin tests and validation, then the TypeScript typecheck. The latter checks use the Claude Code CLI and the generated type declarations under `claude/.claude-plugin/types/`; these declarations are ignored and are not committed. If they are missing, copy the generated `types/` directory from a checkout where Claude Code has created it:

```sh
cp -R /path/to/checkout/claude/.claude-plugin/types claude/.claude-plugin/
make test
```

CI runs `cargo fmt --check` and `cargo test --locked`; it cannot run the plugin suite or typecheck without the Claude CLI and its generated declarations.

The `land` target is the worktree integration path: `make land WT=/path/to/worktree` runs that worktree's tests, installs its binary, then fast-forward merges its branch into `master`. Keep the binary install before the merge because the Claude mod can reload as soon as its files change.
