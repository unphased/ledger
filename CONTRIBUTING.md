# Contributing

- Work in a dedicated Git worktree; keep the change focused and reviewable.
- Add or update a test first when practical, then make it pass.
- Run `make test` before submitting; see [development notes](docs/DEVELOPMENT.md) for local prerequisites.
- Regenerate fixture goldens only for intentional behavior changes, and review the complete diff.
- Avoid committing generated Claude type declarations or machine-specific data.
