# Contributing to Rolecall

Thanks for your interest. Bug reports, scenario examples and small focused pull requests are
all welcome.

## Before you start

- **A bug or an idea?** Open an issue first (templates in the "Issues" tab), so we agree on
  the change before you write it. Small fixes (a typo, an obvious bug) can go straight to a
  pull request.
- **A security problem?** Do not open a public issue: see [SECURITY.md](SECURITY.md).

## Set up

Requirements: Node 24, pnpm 10. Docker only for a real run.

```sh
pnpm install
pnpm lint          # Biome
pnpm typecheck     # tsc, strict
pnpm test          # node:test, no Docker and no API key needed
```

`pnpm format` fixes formatting. CI runs the same three checks and builds the Docker images; it
needs no secret, so it runs on forks.

A real run (`pnpm test:demo`) needs an `ANTHROPIC_API_KEY` and costs about $0.30. You do not
need one for most changes: the tests cover the scenario format, the orchestrator, the
dashboard, the proxies and the guardrails without a model.

## Pull requests

- Keep a pull request to one change, with a test for new behaviour.
- No new runtime dependency without a reason in the pull request.
- Update the README when you change the scenario format, a CLI option or a guardrail. Scenario
  format changes must stay additive (an older scenario still loads): add a line to the
  "Format changes" table.
- Never commit real personal data, real credentials or captures of a real app: personas and
  screenshots use the demo shop or invented data.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org)
  (`feat: …`, `fix: …`, `docs: …`).

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
