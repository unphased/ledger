.PHONY: all test fixtures install

all: test

fixtures:
	node --experimental-strip-types --no-warnings tests/gen-fixtures.mjs

install:
	cargo install --path . --locked

test:
	cargo test
	node --experimental-strip-types --no-warnings tests/transcript-filter.test.mjs
	claude plugin test claude
	claude plugin validate claude
	npx -y -p typescript@5.6 tsc -p claude/tsconfig.json
