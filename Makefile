.PHONY: all test

all: test

test:
	node --experimental-strip-types --no-warnings tests/transcript-filter.test.mjs
	claude plugin test claude
	claude plugin validate claude
	npx -y -p typescript@5.6 tsc -p claude/tsconfig.json
