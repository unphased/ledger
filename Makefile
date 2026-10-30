.PHONY: all test

all: test

test:
	claude plugin test claude
	claude plugin validate claude
	npx -y -p typescript@5.6 tsc -p claude/tsconfig.json
