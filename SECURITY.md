# Security

ai-testers points an AI agent at web pages and emails. Treat everything the agent reads as
untrusted: a page can contain instructions aimed at the agent (prompt injection). The
README's "Guardrails and threat model" section lists what limits the damage. This file lists
what is **not** covered yet.

## Known gaps

- **The orchestrator's HTTP API has no authentication.** Any container on the sandbox network
  can emit an event for another tester or mark a tester as done. It only accepts JSON
  (so a page cannot post to it with a plain form), and bodies are capped at 64 KB.
- **Mailpit's API has no access control.** The tester tools only read the tester's own inbox,
  but a compromised browser on the sandbox network could read every inbox.
- **The relay spends your credential for anyone on the sandbox network.** It only forwards the
  Messages API, but a compromised tester can still make model calls with it. The per-tester
  `maxBudgetUsd` caps the agent, not the relay.
- **Live mode** puts testers on a network with internet access (see the README).
- **`--keep`** leaves the orchestrator running with your credential in its environment.
- **The tester's own process environment** still contains its credential values (passed by
  docker compose). The agent has no tool that can read it (no shell, no file access outside
  the persona and output folders, no `file://`, no code execution in the browser), but a
  Chromium exploit would.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this
repository ("Security" tab, "Report a vulnerability").
