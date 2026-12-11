# ai-testers

AI testers for web apps. Each tester is a Docker container with a Claude agent, a real
Chromium browser and a mailbox. It plays a persona (who they are, how they browse) and follows
a mission. Several testers run side by side and coordinate: a customer places an order, the
merchant sees it and processes it in the back-office, the customer gets the shipping email.

At the end of a run you get, for each tester, a report written in the persona's voice (steps,
bugs, UX frictions, quotes), screenshots, a Playwright trace, and a summary of the whole run.

> Status: prototype. It works end to end on the demo shop. Expect rough edges.

## How it works

```mermaid
flowchart LR
  subgraph sandbox["sandbox network (internal: no internet)"]
    direction LR
    subgraph T1["tester-claire"]
      A1["Claude agent<br/>(Agent SDK)"] --> B1["Playwright MCP<br/>Chromium"]
    end
    subgraph T2["tester-marc"]
      A2["Claude agent"] --> B2["Playwright MCP<br/>Chromium"]
    end
    APP["app under test<br/>(e.g. demo shop)"]
    MP["Mailpit<br/>one address per tester"]
    O["orchestrator<br/>event bus + phases<br/>+ API relay (holds the key)"]
    B1 --> APP
    B2 --> APP
    APP -- SMTP --> MP
    A1 -- mail tools --> MP
    A2 -- mail tools --> MP
    A1 -- emit / wait --> O
    A2 -- emit / wait --> O
  end
  O -- "/v1/messages only" --> API["Anthropic API"]
  P["persona folder<br/>persona.md, memory/, docs/, photos/"] -.mounted.-> T1
  O -.writes.-> R["runs/&lt;date&gt;/summary.md"]
  T1 -.writes.-> R2["runs/&lt;date&gt;/claire/"]
```

- **Testers** run the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview)
  (TypeScript) with two MCP servers: [Playwright MCP](https://github.com/microsoft/playwright-mcp)
  for the browser, and an in-process `tester` server for the event bus, the mailbox and live
  observations. A tester plays all its phases in a single agent session, so it remembers what
  it did in the previous phase.
- **The orchestrator** is a small HTTP server. Testers emit events (`order.placed`) and wait for
  them; a phase with `waitFor` starts only once its events exist. If the tester that should emit
  an event finishes its phase without emitting it, waiters are released at once with an error
  instead of hanging. When every tester is done, it writes `summary.md`.
- **Mailpit** catches every email the app sends. Each tester has its own address
  (`<id>@testers.local`) and tools to list, read and wait for mail, with links and one-time codes
  already extracted. Testers can also email each other.
- **The persona folder** is mounted read-only into the container: `persona.md` (identity, role,
  character, browsing habits), `docs/` and `photos/` (files the tester can upload). Only
  `memory/` is writable: the agent writes its notes there at the end of each run and reads them
  at the start of the next one.

### Why the Agent SDK and not `claude -p`

Both run the same agent loop. The SDK wins here because the runner needs to:

- feed phases one by one into a live session, waiting for the orchestrator in between
  (streaming input), which `claude -p` can only approximate with `--resume` and re-reads;
- register the bus and mailbox tools in-process (`createSdkMcpServer`), with no extra server;
- enforce guardrails in code: a `canUseTool` callback (browser and tester tools only, file
  writes only in `memory/`), turn and duration caps, `maxBudgetUsd`;
- read the exact cost and turn count from the result messages for the reports.

## Quick start

Requirements: Docker, Node 24, pnpm 10, an Anthropic API key.

```sh
cp .env.example .env        # then set ANTHROPIC_API_KEY
pnpm install
pnpm test:demo              # or: make demo
```

**Authentication.** ai-testers uses an Anthropic API key (`ANTHROPIC_API_KEY`), billed per
token: this is the supported mode. For personal experiments only, you can instead put a
token from your own Claude subscription in `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`);
when it is set, it is used instead of the key. Do not use a subscription token for a team, a
client, CI or anything you distribute: use an API key.

The first run builds the tester image (Chromium included, about 2 minutes). The CLI prints the
Mailpit URL so you can read the emails while the testers work, streams the orchestrator's log,
then prints the summary. Results land in `runs/<date>/`:

```
runs/2026-12-11T15-30-00/
  summary.md                 the whole run: testers, events, bugs, UX frictions
  run.json                   the same, machine-readable
  claire/
    report.md                steps, bugs, UX frictions, persona quotes, observation log
    screenshots/             screenshots the tester took
    playwright/              Playwright output, including the trace (open with npx playwright show-trace)
    transcript.jsonl         every agent message, timestamped
    timeline/                session.json + transcript.json: actions, thoughts and screenshots on one timeline
    tester.json              what the tester container received (no credential values)
  marc/ ...
```

Run your own scenario with `pnpm ai-testers run path/to/scenario.yaml`. `--keep` leaves the
containers running after the run (the CLI prints the `docker compose down` command to stop
them); the orchestrator container then still holds your API key. Ctrl-C stops and removes the
containers. The CLI exits with code 1 when a tester failed.

## Writing a scenario

A scenario is a YAML file. Paths are relative to it. `${VAR}` is replaced by the environment
variable (after the YAML is parsed, so any character is safe), so credentials stay out of the
file.

```yaml
name: demo-shop
language: English # language of reports and quotes
model: claude-sonnet-5-5

target:
  compose: ./compose.yaml # the app under test, as a compose file (optional)
  allowedOrigins: # the only origins the browsers may load
    - http://shop:3000

limits: # per tester; each tester can override them
  maxTurns: 45 # agent turns for the whole run
  maxMinutes: 15 # wall clock, waiting included
  maxBudgetUsd: 2 # enforced by the Agent SDK

live: false # true: watch each browser over noVNC (see Limits)

testers:
  - id: claire
    persona: ./personas/claire
    startUrl: http://shop:3000/
    email: claire@testers.local # optional, this is the default
    credentials: # optional, test accounts only, UPPER_SNAKE_CASE names
      SHOP_PASSWORD: ${SHOP_TEST_PASSWORD}
    phases:
      - id: order
        mission: Buy two mugs as a gift for your sister.
        emits: [order.placed]
      - id: follow-up
        waitFor: [order.shipped]
        mission: Follow the shipping email and check the order status.

  - id: marc
    persona: ./personas/marc
    startUrl: http://shop:3000/admin
    phases:
      - id: process-order
        waitFor: [order.placed]
        mission: Process the new order, upload the invoice, mark it shipped.
        emits: [order.shipped]
```

Rules checked when the scenario loads: tester ids are unique, every `waitFor` event is emitted
by some phase, every persona folder has a `persona.md`.

Missions say _what_ to achieve, not _how_: the point is to see how the persona finds their way.
Emitted events carry data (an order number, an email) that the waiting tester receives in its
phase prompt.

The app compose file is a normal compose file. Its services join the run's sandbox network,
so testers reach them by service name (`http://shop:3000`). Use a reset-able environment: a
fresh container, a seeded database, Stripe in test mode.

## Writing a persona

A folder per persona:

```
personas/claire/
  persona.md      who they are
  memory/         written by the agent, persists between runs (git-ignored)
  docs/           files they can upload (PDF, etc.)
  photos/         images they can upload
```

`persona.md` is free Markdown, injected at the top of the agent's instructions. What makes a
persona useful:

- **Who and why**: job, age, context, what they want today.
- **Character**: patient or rushed, careful or careless, confident with tech or not.
- **How they browse**: device, habits (reads everything, skims, goes back, tries odd values).
- **Voice**: how they talk, so the quotes in the report sound like them.
- **Facts they need**: an address, a company name. Never real personal data.

See `examples/demo-shop/personas/` for two complete personas.

## Guardrails and threat model

A tester's agent reads pages and emails it does not control, so assume it can be
prompt-injected: anything the agent can reach, an attacker who controls page content can
reach too. The design limits what that is. See [SECURITY.md](SECURITY.md) for what is not
covered.

- **The API credential never enters a tester container.** The orchestrator holds it and
  relays `/v1/messages` calls to the Anthropic API, adding the credential itself; testers get
  `ANTHROPIC_BASE_URL` pointing at the relay and a placeholder key. The real value is passed
  through from your shell by docker compose and never written in `runs/`.
- **Network.** Testers sit on an internal Docker network with no route out: their browsers
  reach the app and Mailpit only. Playwright MCP's `--allowed-origins` filters again in the
  browser (Playwright itself says it is not a security boundary; the network is). `file://`
  URLs are blocked. Published ports (Mailpit, the app, noVNC) bind to `127.0.0.1`.
- **Tools.** An explicit list of browser tools; `browser_evaluate` and
  `browser_run_code_unsafe` are refused. No shell, no web fetch, no web search. File reads are
  limited to the persona and the tester's own output folder, file writes to `memory/`.
- **Isolation between testers.** Each container mounts only its own output folder and its own
  persona (read-only except `memory/`), and receives only its own part of the scenario. The
  mailbox tools only read the tester's own address. Mailpit's HTTP API itself has no access
  control, so a compromised browser could still read other inboxes through it.
- **Credentials.** The agent never sees credential values: it types their names and Playwright
  MCP fills in the values, which are masked in everything the agent reads back. Values reach
  the container through an environment variable, not a file in `runs/`. The memory prompt
  forbids writing secrets, and each `memory/` folder gets a `.gitignore`.
- **Memory is untrusted.** Notes are written by an agent that browsed untrusted pages; they are
  shown to the next run as data, not instructions. Review or delete `memory/` if in doubt.
- **Containers.** Testers run as your user id, with all capabilities dropped,
  `no-new-privileges`, 2 GB of memory and 512 processes at most. Chromium runs without its own
  sandbox; the container is the sandbox.
- **Caps per tester**: turns, minutes and dollars. After a turn cap, the tester gets a few
  more turns to write its report. After a duration or budget cap it stops at once and the report
  is rebuilt from its live observations. The orchestrator has a global deadline on top.

## Cost

The cost is the Agent SDK's estimate, read from its result messages and written in each report and in
`summary.md`. Most of it is input tokens: every browser step sends a page snapshot (and
screenshots) back to the model, mostly served from the prompt cache.

Measured on the demo scenario (2 testers, 3 phases, Claude Sonnet): see the
[measured run](#measured-run) below. Rough rule: the cost follows the number of browser steps each tester takes.
Set `maxBudgetUsd` to bound it.

### Measured run

A real run of `pnpm test:demo` (2026-12-11, Claude Sonnet 5.5, 2 testers, 3 phases). It ran on
a Claude subscription token, so the dollar amounts are the SDK's estimate of the same run with an
API key:

| Tester            | Phases           | Turns | Cost      | Duration |
| ----------------- | ---------------- | ----- | --------- | -------- |
| claire (customer) | order, follow-up | 31    | $0.12     | 1.0 min  |
| marc (merchant)   | process-order    | 31    | $0.12     | 0.8 min  |
| **Total**         |                  | 62    | **$0.24** | 1.0 min  |

Claire ordered two mugs and emitted `order.placed`. That unlocked Marc's phase: he logged in
with the code from his email, uploaded the invoice and shipped the order. Then he emitted
`order.shipped`, which unlocked Claire's follow-up phase. She found one of the two planted bugs:
the tracking link in the shipping email has no token.

| Claire follows the shipping email                      | Marc ships the order                                |
| ------------------------------------------------------ | --------------------------------------------------- |
| ![Access denied](docs/demo-run/claire-03-tracking.png) | ![Order shipped](docs/demo-run/marc-02-shipped.png) |

The same runs also show the limits. Nobody found the other planted bug (quantity 0 accepted).
In this run Claire reported the invoice as "a blank page": headless Chromium has no PDF viewer,
so that is a false positive. In an earlier run, Marc reported a missing "Saved." banner that
his own screenshot shows. Budget for longer scenarios accordingly: a few dollars per tester for
a 15-minute session.

## Limits

- **Not deterministic.** Two runs of the same scenario differ: the agent may take another
  path, miss a bug it found last time, or report a non-bug. Read reports as a human tester's
  notes, not as test results.
- **Run it against a test environment you can reset**: testers create orders, accounts and
  emails. Never point it at production.
- **It does not replace end-to-end tests.** E2E tests check that known paths work, fast and
  every time; AI testers explore and report how it feels. Use both.
- **Live mode** (`live: true`) publishes a noVNC port per tester (on 127.0.0.1, no password),
  which puts the tester on the egress network: the browser filter still applies but the network
  one does not. The CLI warns when it is on.
- Events can only be awaited if a phase declares them in `emits`. A cycle of waits (A waits
  for B, B waits for A) is not detected at load time; it ends at the time caps.
- The `timeline/` export maps agent actions to generic session events; it has no network
  log, console log or video.
- The target app must run in the compose file and be reachable over plain HTTP. Pages that
  load third-party scripts (Stripe, analytics) cannot reach them from the sandbox yet.

## Development

```sh
pnpm lint          # Biome
pnpm typecheck     # tsc, strict
pnpm test          # node:test, no Docker needed
```

Node 24 runs the TypeScript sources directly (type stripping), so there is no build step.
Layout:

```
src/cli.ts                    pnpm ai-testers run <scenario.yaml>
src/scenario.ts               scenario format (Zod) and loading
src/compose.ts                generates the run's compose file
src/orchestrator/             event bus, HTTP API, API relay, summary
src/tester/                   agent runner, prompts, tools, Mailpit client, exports
examples/demo-shop/           demo app, personas and scenario
```

## License

[MIT](LICENSE)
