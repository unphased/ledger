.PHONY: all test install

all: test

install:
	cargo install --path . --locked

test:
	cargo fmt --check
	cargo test
	claude plugin test claude
	claude plugin validate claude
	npx -y -p typescript@5.6 tsc -p claude/tsconfig.json
