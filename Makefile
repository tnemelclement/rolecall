.PHONY: demo check

# Runs the demo scenario end to end (needs Docker and ANTHROPIC_API_KEY in .env).
demo:
	pnpm install --frozen-lockfile
	pnpm test:demo

check:
	pnpm lint && pnpm typecheck && pnpm test
