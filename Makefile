.PHONY: all test install land

all: test

install:
	cargo install --path . --locked

test:
	cargo test
	claude plugin test claude
	claude plugin validate claude
	npx -y -p typescript@5.6 tsc -p claude/tsconfig.json

# Land a finished job worktree on master, binary first: the mod reloads itself as soon as
# its files change, the agent-ledger binary only on install, and a new engine is safe with
# the old mod (additive JSON) but not the reverse. Usage: make land WT=~/ledger-wt/<job>
land:
	@test -n "$(WT)" || { echo "usage: make land WT=<job worktree>"; exit 2; }
	$(MAKE) -C "$(WT)" test
	cargo install --path "$(WT)" --locked
	git merge --ff-only "$$(git -C "$(WT)" rev-parse --abbrev-ref HEAD)"
