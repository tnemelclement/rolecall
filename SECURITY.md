# Security

ai-testers points an AI agent at web pages and emails. Treat everything the agent reads as
untrusted: a page can contain instructions aimed at the agent (prompt injection). The
README's "Guardrails and threat model" section lists what limits the damage. This file lists
what is **not** covered yet.

## Known gaps

- **A tester's token is in its container's environment.** It is what the tester uses on the bus
  and as its placeholder API credential. The agent has no tool that reads its environment, and
  the browser process does not get it, but a Chromium exploit would: it could then act as that
  tester (emit its events, read its inbox) and make model calls until the run budget is spent.
  It cannot act as another tester, read Mailpit directly or run setup steps.
- **The run budget is checked between model turns.** Testers report their spend each time a
  turn ends; the relay refuses calls once the total reaches `run.maxBudgetUsd`. Turns in
  progress at that moment can overshoot it, each within its tester's own `maxBudgetUsd`.
- **The egress proxy trusts DNS.** It opens tunnels to the listed host names, wherever they
  resolve. List only hosts you trust; never a host whose content an attacker controls.
- **Setup and teardown steps run on your machine** with your environment (minus the API
  credential and the run's tokens). A scenario file is code: only run scenarios you trust.
- **The orchestrator's port is published on 127.0.0.1** (the CLI needs it for setup and
  teardown). Every route but `/health` needs a token; local processes can still reach it.
- **Checkpoints hold session cookies.** `runs/<run>/checkpoints/*/*/testers/*/storage-state.json`
  (and `runs/<run>/*/state/`, `runs/<run>/*/resume/`) log anyone who reads them in to the test
  app as that tester. They are `0600` in `0700` folders and never committed, but any process of
  your user can read them. The app's own dump (`app/`, written by `target.snapshot`) is not
  masked: it holds whatever the app stores.
- **The dashboard's resume button starts a run** (and spends) on your machine. Like the stop
  button it needs the token in a header, so a cross-site form cannot press it.
- **Live mode** puts testers on a network with internet access (see the README).
- **`--keep`** leaves the orchestrator running with your credential in its environment.
- **The tester's own process environment** still contains its credential values (passed by
  docker compose). The agent has no tool that can read it (no shell, no file access outside
  the persona and output folders, no `file://`, no code execution in the browser), but a
  Chromium exploit would.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this
repository ("Security" tab, "Report a vulnerability").
