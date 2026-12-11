# Rolecall

**Roll call for your web app's users: AI testers that each play a role (customer, merchant,
admin) and run a multi-user scenario together, in a real browser, with a real mailbox.**

![The Rolecall dashboard during a run: one live browser per tester, their phase, spend and state](docs/dashboard/1-mosaic.jpg)

Each tester is a Docker container with a Claude agent, a Chromium browser and an email
address. It plays a persona (who they are, how they browse) and follows a mission. Testers
coordinate through events: a customer places an order, the merchant sees it and ships it in
the back-office, the customer follows the shipping email. At the end you get, per tester, a
report in the persona's voice (steps, bugs, UX frictions, quotes), screenshots, a Playwright
trace, and a summary of the run.

> Status: early. It works end to end on the demo shop and on real apps; expect rough edges.

## Quick start

Requirements: Docker, Node 24, pnpm 10, an [Anthropic API key](https://console.anthropic.com).

```sh
git clone https://github.com/tnemelclement/rolecall.git && cd rolecall
pnpm install
ANTHROPIC_API_KEY=sk-ant-... pnpm test:demo
```

The first run builds the tester image (Chromium included, about 2 minutes). The demo costs
about $0.30 and takes about a minute: two testers (Claire, a customer; Marc, the merchant)
on a small shop with planted bugs. The CLI prints the [dashboard](#watching-a-run) URL and
the Mailpit URL with its per-run password, streams the orchestrator's log, then prints the
summary. The run fails on purpose: Claire finds the broken tracking link.

Put the key in `.env` (`cp .env.example .env`) to keep it out of your shell history. Use a
dedicated key with a spend limit: every run costs real dollars.

**Authentication.** Rolecall uses an Anthropic API key (`ANTHROPIC_API_KEY`), billed per
token. This is the default and supported mode. A token from your own Claude subscription
(`CLAUDE_CODE_OAUTH_TOKEN`, from `claude setup-token`) also works, **for your personal
experiments only**: when it is set, it is used instead of the key. Never use a subscription
token for a team, a client, CI or anything you distribute.

Results land in `runs/<date>/`:

```
runs/2026-12-11T15-30-00/
  summary.md                 the whole run: result, testers, expected results, events, bugs, UX frictions
  run.json                   the same, machine-readable
  live.jsonl                 the dashboard's events, for the replay
  claire/
    report.md                steps, bugs, UX frictions, persona quotes, observation log
    screenshots/             screenshots the tester took
    playwright/              Playwright output, including the trace (open with npx playwright show-trace)
    transcript.jsonl         every agent message, timestamped
    timeline/                session.json + transcript.json: actions, thoughts and screenshots on one timeline
    tester.json              what the tester container received (no credential values)
    frames/                  one browser frame every 2 s or so, for the replay
  marc/ ...
```

Run your own scenario with `pnpm rolecall run path/to/scenario.yaml` (see
[Writing a scenario](#writing-a-scenario)). `--keep` leaves the containers running after the
run (the CLI prints the `docker compose down` command to stop them); the orchestrator
container then still holds your API key. Ctrl-C stops and removes the containers.
`--wait-for-start` (or `run.startPaused: true`) starts everything, opens the dashboard and
waits for your click on **Start**: see [Starting on a click](#starting-on-a-click). The CLI
exits with code 1 when a tester failed, a tester did not finish, or a phase missed one of its
expected results.

## Features

- **Multi-role scenarios** in YAML: testers wait for each other's events (`order.placed`),
  correlated by key, so two customers each get their own order.
- **Personas** with memory: who they are, how they browse, files they can upload, notes kept
  between runs.
- **A real mailbox per tester** (Mailpit): sign-up links, one-time codes, shipping emails.
- **Expected results** per phase, judged by the tester with evidence: the run passes or fails.
- **A live dashboard**: every browser, every tester's feed, the run timeline, bugs, mail and
  spend; history and replay of past runs.
- **Console and network logs** of every browser, masked: live in the dashboard, saved per
  tester (JSONL and HAR), and attached to the bugs the testers report.
- **Checkpoints and resume**: fix the bug, replay only the phase that failed.
- **Real apps**: https via a per-run CA, external staging sites, Stripe test mode, setup and
  teardown hooks, database snapshots.
- **Guardrails**: the API key never enters a tester container, testers have no internet
  access, budgets per tester and per run. See [the threat model](#guardrails-and-threat-model).

See [Limits](#limits) before relying on it: AI testers are not deterministic and do not
replace end-to-end tests.

## Architecture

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
    MP["Mailpit (password)<br/>one address per tester"]
    O["orchestrator<br/>event bus + phases + mail<br/>+ API relay (holds the key)"]
    E["egress proxy<br/>https, listed hosts only"]
    B1 --> APP
    B2 --> APP
    B1 -. "external origins,<br/>Stripe" .-> E
    APP -- SMTP --> MP
    A1 -- "emit / wait / mail<br/>(own token)" --> O
    A2 -- "emit / wait / mail<br/>(own token)" --> O
    O --> MP
  end
  O -- "/v1/messages only" --> API["Anthropic API"]
  E --> EXT["staging site, js.stripe.com…"]
  CLI["CLI (your machine)<br/>setup / teardown"] -- admin token --> O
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
  instead of hanging. It also adds up the spend of all testers against the run budget, and asks
  the CLI to run each phase's setup and teardown. When every tester is done, it writes
  `summary.md`. Every call carries a token: each tester has its own and can only speak for itself.
- **Mailpit** catches every email the app sends. Each tester has its own address
  (`<id>@testers.local`) and tools to list, read and wait for mail, with links and one-time codes
  already extracted. Testers can also email each other: the orchestrator sends their mail over
  SMTP. Mailpit's web UI and HTTP API are password-protected: testers read their own inbox
  through the orchestrator. The app sends to `mailpit:1025` over SMTP, with no configuration (any
  user and password, or none, no TLS). Mailpit's HTTP send API (`/api/v1/send`) is locked by the
  password: an app under test should use SMTP.
- **The TLS proxy** (only with `target.serveHttps`) serves http services of the app in https,
  with a CA made for the run and trusted by the testers' Chromium.
- **The egress proxy** (only when the scenario needs it) lets the browsers reach an external
  https site (a staging server) and third-party hosts such as Stripe, and nothing else.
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

## Watching a run

Every run serves a dashboard, a control room for the run. The CLI prints its URL when the
testers start:

```
  Dashboard: http://127.0.0.1:49321/?token=…
```

Open it in your browser. It shows, live, with no reload:

- **one tile per tester**: its browser (a few frames per second), the persona's name and role,
  the phase in progress, the page's URL (without its query string) and its state: acting,
  waiting for an event, finished, capped or crashed. Click a tile to see it full screen next
  to the tester's feed;
- **each tester's feed**: what it thinks and does, one short line per action ("Click “Order”",
  "Wait for the email “confirmation”");
- **the run timeline**: phases with their verdict (passed, failed, not judged), the events
  emitted, what each waiting phase waits for and when it is unblocked;
- **bugs and UX frictions** as testers record them, and **the mail** each tester receives
  (click one to read it);
- **spend**: per tester and in total against `run.maxBudgetUsd`, turns and elapsed time;
- **Stop run**, which ends the run cleanly: summary written, teardown run, `docker compose
  down`. It asks for a second click.

| Live mosaic                            | Full screen and feed                             | Run timeline, bugs and mail                |
| -------------------------------------- | ------------------------------------------------ | ------------------------------------------ |
| ![Mosaic](docs/dashboard/1-mosaic.jpg) | ![Full screen](docs/dashboard/2-full-screen.jpg) | ![Timeline](docs/dashboard/3-timeline.jpg) |

**History.** The _History_ button lists the runs in `runs/`. Open a finished run to replay
it: its timeline, feeds, bugs and saved browser frames, with a scrubber and a play button.
Mail bodies are not kept, only their subjects. To browse the history without starting a run:

```sh
pnpm rolecall dashboard             # prints http://127.0.0.1:<port>/?token=…
pnpm rolecall dashboard --port 4747
```

**Options.** `--dashboard-port <n>` serves the run's dashboard on a fixed port (default: a
free port, so two runs never collide). `--no-dashboard` stops streaming the browsers; the rest
of the dashboard still works.

**How it works and what it guards.**

- The orchestrator serves the page, on the port the CLI already uses, published on
  `127.0.0.1` only. Every request needs the run's admin token (in the URL for the page and its
  event stream). Tester tokens are refused. Stopping needs the token in a header, so a page you
  visit cannot stop your run with a form.
- Browser frames come from a CDP screencast (`Page.startScreencast`), started by a Playwright
  MCP `--init-page` hook inside the tester. It works headless, without `live: true`, and
  changes nothing in the browser's or the network's filtering. The tester relays the latest
  frame to the orchestrator, which keeps it in memory and pushes the page an update.
- The feed is built from the agent's messages. It never shows a typed value (a login code, an
  email, a password), nor a URL's query string, and any credential value that slips through
  is replaced by `<secret>`, as in `scenario.json`. The agent itself only knows credential
  names (Playwright MCP fills in the values).
- Agent text is untrusted (it quotes the pages it reads): the page writes it as text only,
  under a strict Content-Security-Policy.
- noVNC (`live: true`) is still there if you want to take control of a browser; you do not
  need it to watch.

**Why a static page.** One HTML file (`src/dashboard/index.html`, plain JavaScript, no
framework), served as is, with server-sent events for updates. No build step and no new
dependency, like the rest of the repository: the image copies `src/` and the page is there.
A Vite front would add a toolchain and a build to keep in sync with the image for a single
screen.

### Console and network logs

Each tester's browser console and network traffic are captured over CDP (a second Playwright
MCP `--init-page` hook, next to the screencast), whatever the agent does:

- **console**: `console.log`, `info`, `warn` and `error`, uncaught exceptions and unhandled
  promise rejections with their stack, browser errors (CSP, mixed content), with the page URL
  and the time;
- **network**, one line per request: method, URL, status, resource type, duration, size and
  the error if it failed (DNS, CORS, refused by the egress proxy, origin not allowed). 4xx,
  5xx and network errors are marked as failed; a request the page cancelled is not.

Where it shows up:

- **Dashboard**: a _Console_ and a _Network_ panel, live and in the replay, filtered by tester
  and with an _errors only_ switch. A red badge on a tester's tile counts its console errors
  and failed requests; click it to see them.
- **Run folder**: `runs/<run>/<tester>/console.jsonl`, `network.jsonl` and `network.har`
  (import it in Chrome's or Firefox's DevTools, Network tab).
- **The agent**: the `get_browser_errors` tool lists the latest errors. When it records a bug,
  the errors of the 30 seconds before (not yet attached to an earlier bug) are attached to it (URL, status, message, stack excerpt),
  in its report's observation log. `report.md` and `summary.md` have a _Console & network
  errors_ section.
- **Checkpoints** keep the logs captured so far; a resumed run appends to them.

Bodies are not captured. To keep those of the failing responses (4xx, 5xx) and their request:

```yaml
capture:
  errorBodies: true # default false
  maxBodyBytes: 2048 # cut there (default 2048, max 65536)
```

![Console and network panels](docs/dashboard/4-console-network.jpg)

**Masking.** The hook writes raw entries to the container's `/tmp`; the tester process masks
them before they reach the run folder or the dashboard: `Authorization`, `Cookie`,
`Set-Cookie` and token-like headers; query parameters, fragments, JSON keys and form fields
that look like passwords, tokens, sessions or codes; `Bearer …`, `password=…` in free text;
and every known value: the tester's credentials and the one-time codes it read in its mail,
also URL- and JSON-encoded. The agent's own calls (orchestrator, API relay) never go through
the browser and are dropped if they ever did. `test/devlog.test.ts` checks that a known
secret appears in no file of a run and nowhere in the dashboard stream. Masking by key name
is a best effort: an app that puts a secret in a field named `data` is only covered when that
value is a scenario credential.

The demo shop plants a `console.error` and a 500 on its product page (`DEMO_BROWSER_ERRORS=0`
turns them off).

### Starting on a click

With `--wait-for-start` or `run.startPaused: true`, the CLI starts the app, Mailpit, the
orchestrator, `run.setup` and the tester containers, opens the dashboard in your default
browser and waits: the testers do nothing and spend nothing until you click **Start** in the
dashboard's header. Use the pause to open the app, Mailpit or noVNC (`live: true`) before the
agents move. Their `maxMinutes` and the run's deadline count from the click. Without a click within
`run.startTimeoutMinutes` (default 30), the run ends with nothing spent.

```yaml
run:
  startPaused: true # or: pnpm rolecall run scenario.yaml --wait-for-start
  startTimeoutMinutes: 30 # then the run ends, nothing spent
  setupTimeoutMinutes: 5 # per phase setup or teardown (default 5)
```

## Checkpoints and resume

A run that finds a bug at its fourth phase should not cost three phases again once the bug is
fixed. At the end of every **passed** phase, the CLI saves a checkpoint; `resume` starts a new
run right before a phase, from the checkpoint saved before it.

```bash
pnpm rolecall resume <run> --from-last-failure        # the first phase that failed, and on
pnpm rolecall resume <run> --from claire/follow-up    # any phase that has a checkpoint before it
pnpm rolecall resume <run> --from-last-failure --only # replay that phase alone, then stop
```

`<run>` is a folder name of `runs/` (`2026-12-11T18-25-21`). The resume uses the scenario file
of the original run, or `--scenario <file>` (a copy with the fix, another compose file...). It is
a new run, in its own folder, that says where it comes from: in `summary.md`, `run.json`, the
dashboard's banner and the history. Its cost is its own; the summary also gives what the
original run had spent up to the checkpoint. In the dashboard's history (`pnpm rolecall
dashboard`), a finished run shows its checkpoints (💾) in the timeline and two buttons on each
phase that has one before it: **Reprendre d'ici** (resume there) and **Rejouer seule** (that
phase only). They start the resume in the background and open its dashboard.

What a checkpoint holds (`runs/<run>/checkpoints/<tester>/<phase>/`), and what the resume does
with it:

| Saved                                                                                  | On resume                                                          |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| the app's data, by your `target.snapshot` hook (`app/`)                                | `target.restore` puts it back, after `run.setup`                   |
| each browser: cookies and localStorage (Playwright storage state), URL                 | the browser starts with them; the tester is told to reopen the URL |
| each tester's account of its phases (its own end-of-phase words, notes) and its memory | put back in its prompt, as data                                    |
| the bus events, with their keys; the phases that passed                                | replayed before anyone starts: `waitFor` and `sameKeyAs` work      |
| every mail in Mailpit (as text)                                                        | sent back to the same addresses before anyone starts               |
| the spend so far (`meta.json`)                                                         | shown as the original run's cost                                   |

A resumed tester skips its passed phases without a model call; a tester with nothing left to
play does not start its agent at all. With `--only`, every phase but the chosen one is skipped.

### Saving the app's state: `target.snapshot` and `target.restore`

Two lists of steps, like `setup` (a command or a URL, run by the CLI on your machine), with
`$ROLECALL_CHECKPOINT_DIR` set to the checkpoint's `app/` folder. A command writes its dump there and
reads it back; a URL step's response body is saved there, and the restore URL step of the same
rank sends it back as its body (when it has none of its own). Without them the CLI warns: the
resume restores the browsers, events and mail, but the app starts from `run.setup` only.

Postgres (a `db` service in the app's compose file), ready to copy:

```yaml
target:
  snapshot:
    - command: docker compose -f "$ROLECALL_COMPOSE_FILE" exec -T db pg_dump -U app -d app -Fc > "$ROLECALL_CHECKPOINT_DIR/db.dump"
  restore:
    - command: docker compose -f "$ROLECALL_COMPOSE_FILE" exec -T db pg_restore -U app -d app --clean --if-exists --no-owner < "$ROLECALL_CHECKPOINT_DIR/db.dump"
```

`CREATE DATABASE … TEMPLATE` is faster for a large database, but the copy lives inside the
database server: a resume starts new containers, so it only works with a server that outlives
the run (a shared test database), and the template must have no open connection:

```yaml
snapshot:
  - command: psql "$TEST_DB_ADMIN_URL" -c "DROP DATABASE IF EXISTS app_ckpt" -c "CREATE DATABASE app_ckpt TEMPLATE app"
restore:
  - command: psql "$TEST_DB_ADMIN_URL" -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app TEMPLATE app_ckpt"
```

(one template per checkpoint if you want to resume from several: name it after
`$(basename "$(dirname "$ROLECALL_CHECKPOINT_DIR")")`.)

SQLite (an `app` service with its database in `/data/app.db`; the image needs `sqlite3`):

```yaml
target:
  snapshot:
    - command: docker compose -f "$ROLECALL_COMPOSE_FILE" exec -T app sqlite3 /data/app.db ".backup /tmp/ckpt.db" && docker compose -f "$ROLECALL_COMPOSE_FILE" cp app:/tmp/ckpt.db "$ROLECALL_CHECKPOINT_DIR/app.db"
  restore:
    - command: docker compose -f "$ROLECALL_COMPOSE_FILE" cp "$ROLECALL_CHECKPOINT_DIR/app.db" app:/data/app.db && docker compose -f "$ROLECALL_COMPOSE_FILE" restart app
```

An app with its state in memory can expose test-only routes, as the demo shop does:

```yaml
target:
  snapshot:
    - url: http://shop:3000/__test/snapshot # returns the state as JSON
  restore:
    - url: http://shop:3000/__test/restore # receives that JSON
```

### Secrets in checkpoints

- Credential values and step header values are replaced by `<secret>` in every file of a
  checkpoint (the same masking as `scenario.json` and the dashboard's feed), mail and memory
  included. The app's own dump (`app/`) is whatever your hook writes: it is not masked.
- `storage-state.json` holds the browsers' **session cookies**: whoever has the file is logged
  in to the test app as that tester until the session expires. Checkpoint folders are `0700`
  and their files `0600`; `runs/` is in `.gitignore`, and each `checkpoints/` folder has its own
  `.gitignore`. The tester's agent cannot read its own state files (`state/`, `resume/`).
  Delete old runs you do not need (`rm -rf runs/<run>`).

### Try it on the demo

The demo shop fails on purpose at the last phase (the shipping email's tracking link has no
token). `FIX_TRACKING_LINK=1` fixes it: the link gets its token, and a link without one asks for
the order's email address, so the email already sent works too.

```bash
pnpm test:demo                                               # fails at claire/follow-up
DEMO_FIX_TRACKING_LINK=1 pnpm rolecall resume <run> --from-last-failure
```

See [the measured resume](#measured-resume) for what it costs.

## Writing a scenario

A scenario is a YAML file. Paths are relative to it. `${VAR}` is replaced by the environment
variable (after the YAML is parsed, so any character is safe), so credentials stay out of the
file. Inside a flow mapping (`{ ... }`), quote it: `{ Authorization: "${RESET_TOKEN}" }`.
YAML anchors and merge keys work (`x-tester: &tester ...` then `- <<: *tester`), in the
scenario and in the app compose file.

```yaml
name: demo-shop
language: English # language of reports and quotes
model: claude-sonnet-5-5

target:
  compose: ./compose.yaml # the app under test, as a compose file (optional)
  allowedOrigins: # the only origins the browsers may load
    - http://shop:3000 # a compose service: reached directly
    # - https://staging.example.com  # not a service: external, https only, via the egress proxy
  secureOrigins: [] # http origins to treat as https (secure context), e.g. [http://shop:3000]
  serveHttps: [] # http services served in https by a TLS proxy, e.g. [http://shop:3000] (see below)
  egressHosts: [] # third-party hosts the pages need, e.g. [stripe] (see below)

limits: # per tester; each tester can override them
  maxTurns: 45 # agent turns for the whole run
  maxMinutes: 15 # wall clock, waiting included
  maxBudgetUsd: 2 # enforced by the Agent SDK

run: # the whole run (optional)
  maxBudgetUsd: 3 # all testers together
  setup: # before any tester starts; a failure stops the run
    - url: http://shop:3000/__test/reset
  teardown: # after the run, even a failed one
    - command: ./scripts/clean-test-db.sh
  startPaused: false # true: wait for a click on Start in the dashboard
  startTimeoutMinutes: 30 # with startPaused: the run ends if nobody clicks Start in time
  setupTimeoutMinutes: 5 # time allowed for each phase setup or teardown

live: false # true: noVNC per tester, to take control of a browser (see Limits); not needed to watch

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
        expect: # plain-language expected results: the phase passes when all are met
          - The shop shows an order number after checkout
        setup: # before this phase; a failure skips the phase
          - command: pnpm --dir ../app run db:seed-catalogue
      - id: follow-up
        waitFor: [{ event: order.shipped, sameKeyAs: order.placed }] # only my order
        mission: Follow the shipping email and check the order status.

  - id: marc
    persona: ./personas/marc
    startUrl: http://shop:3000/admin
    phases:
      - id: process-order
        waitFor: [order.placed]
        mission: Process the new order, upload the invoice, mark it shipped.
        emits: [order.shipped]
        teardown: # after this phase
          - url: https://staging.example.com/__test/mails
            method: DELETE
            headers: { Authorization: "Bearer ${STAGING_RESET_TOKEN}" }
```

Rules checked when the scenario loads: tester ids are unique, every `waitFor` event is emitted
by some phase, a `sameKeyAs` event is emitted by the same tester in an earlier phase, every
persona folder has a `persona.md`, and **no phase is stuck**: a phase whose events can only come
from phases that themselves wait for it (A waits for B, B waits for A) is refused with the list
of stuck phases. At run time, a waiter is released at once when the tester that should emit its
event ends the phase without emitting it.

Missions say _what_ to achieve, not _how_: the point is to see how the persona finds their way.
Emitted events carry data (an order number, an email) that the waiting tester receives in its
phase prompt.

### Expected results

`expect` lists what must be true at the end of a phase, in plain words. The tester checks each
one and reports met or not met with its evidence (what the page or email showed, a screenshot).
The phase verdict is `passed` (all met), `failed` (one not met) or `not judged` (the tester did
not report on all of them). Verdicts and evidence appear in each `report.md` and in
`summary.md`; the run result is `FAILED` and the CLI exits with 1 as soon as one phase is not
`passed`. The tester is an AI: read a `failed` with its evidence before filing a bug.

### Correlated events

When several testers emit the same event (two customers each place an order), a waiting tester
should get _its_ event, not the latest one. Events carry a `key`, the id of what they are about
(an order number):

- `waitFor: [{ event: order.shipped, sameKeyAs: order.placed }]` waits for the `order.shipped`
  whose key is the key of the `order.placed` this tester emitted itself.
- The testers are told to set the key: emitting `order.placed` or `order.shipped` without a key
  is refused as soon as some phase correlates on them, and a tester that ships an order reuses
  the key of the `order.placed` it received.
- A plain `waitFor: [order.shipped]` still takes the latest occurrence, whatever its key.

### Setup and teardown

`run.setup`, `run.teardown` and each phase's `setup` and `teardown` are lists of steps. They run
**on your machine, in the CLI**, never in a tester container, and the testers never see them:

| Step                                                                                 | Succeeds when |
| ------------------------------------------------------------------------------------ | ------------- |
| `command: <shell>` (`timeoutSeconds`, default 120)                                   | exit code 0   |
| `url: <url>` (`method` default POST, `headers`, `body`, `timeoutSeconds` default 60) | HTTP 2xx      |

- Commands run with `sh -c` in the scenario's folder, with your environment minus the API
  credential and the run's tokens, plus `ROLECALL_RUN_DIR` and `ROLECALL_COMPOSE_FILE` (so a command can
  run `docker compose -f "$ROLECALL_COMPOSE_FILE" exec -T db psql …`).
- A `url` on a compose service (`http://shop:3000/...`) is sent to the port the service
  publishes on 127.0.0.1, so that service must list the port in `ports:`. Connection errors are
  retried until the timeout (the app may still be starting).
- Order: the app, Mailpit and the orchestrator start, then `run.setup`, then the testers. A phase
  `setup` runs when its `waitFor` events are there, just before the tester starts it; its
  `teardown` runs when the phase ends. `run.teardown` runs once the orchestrator is done.
- A failed `run.setup` stops the run before any tester starts. A failed phase `setup` skips the
  phase (and releases whoever waits for its events). Each phase's setup or teardown must finish
  within `run.setupTimeoutMinutes` (default 5), each step within its own `timeoutSeconds`.
- Header values are masked in `scenario.json`; use `${VAR}` for tokens.

Scenario files run commands on your machine: only run scenarios you trust.

### Secure contexts and https on plain http services

A compose service is served over plain http under its service name (`http://shop:3000`), which
the browser does not count as a secure context: `crypto.randomUUID`, service workers, the
clipboard API fail there, and cookies marked `Secure` (all `__Host-` and `__Secure-` cookies)
are refused. Two settings, for two cases:

- **`target.secureOrigins`**: the app only needs secure-context APIs (`crypto.randomUUID`,
  service workers, clipboard) and sets no `Secure` cookie. The browser treats the listed http
  origins as secure (Chromium's `--unsafely-treat-insecure-origin-as-secure`). Nothing else
  starts. Each origin must also be in `allowedOrigins`. Chromium still refuses `Secure` cookies
  on them, so a login that relies on such a cookie breaks.
- **`target.serveHttps`**: the app sets `Secure` cookies, uses HSTS, builds https links, or
  should simply run as in production. Each listed http service is served in https under its
  name, port 443: `http://shop:3000` becomes `https://shop`, which goes in `allowedOrigins` and
  `startUrl`. A small TLS proxy (`tls-proxy`) terminates TLS and forwards to the service in http
  with `X-Forwarded-Proto: https`, WebSockets included; the app is unchanged. Its CA is made at
  the start of each run, signs one certificate for the listed hosts, and only its certificate
  leaves the proxy: the testers' Chromium trusts it, nothing else does. Setup and teardown steps
  keep the http URL (`http://shop:3000/...`).

```yaml
target:
  compose: ./compose.yaml
  allowedOrigins: [https://shop, https://admin.shop.test]
  serveHttps: [http://shop:3000, http://admin.shop.test:8080]
```

When in doubt, use `serveHttps`: it is the production setup. `secureOrigins` is lighter (no
proxy, no certificate) and enough for an app without `Secure` cookies. An external https site
needs neither: it goes through the egress proxy (see below).

### External sites and third-party hosts (Stripe)

Testers have no internet access. Two settings open exact holes, both through the egress proxy
(the browsers' only route out: https tunnels to the listed hosts, nothing else):

- **An external target**: put its origin in `allowedOrigins` (`https://staging.example.com`). An
  origin that is not a service of the compose file is external; it must be https. `target.compose`
  is then optional.
- **Third-party hosts** the pages load: `egressHosts`, exact host names (no wildcards, they are
  also added to the browser's allowed origins). `stripe` is a preset for Stripe.js, Checkout and
  3-D Secure in test mode: `js.stripe.com`, `api.stripe.com`, `checkout.stripe.com`,
  `hooks.stripe.com`, `m.stripe.network`, `m.stripe.com`, `q.stripe.com`, `r.stripe.com`,
  `b.stripecdn.com`, `errors.stripe.com`. Add others if a run shows blocked requests (the proxy
  logs every refusal).

```yaml
target:
  allowedOrigins: [https://staging.example.com]
  egressHosts: [stripe]
```

Use Stripe test keys only (test cards such as `4242 4242 4242 4242` can go in a persona). Stripe
webhooks go from Stripe to your app, not through the testers: for an app in the compose file,
run `stripe listen --forward-to <service>:<port>/<path>` as a compose service of the app (app
services have internet access).

The app compose file is a normal compose file. Its services join the run's sandbox network,
so testers reach them by service name (`http://shop:3000`). Use a reset-able environment: a
fresh container, a seeded database, Stripe in test mode.

### Format changes

The format is versioned with this README. Every change so far is additive: older scenarios load
unchanged.

| Version | Change                                                                                       |
| ------- | -------------------------------------------------------------------------------------------- |
| 0.6     | `capture: { errorBodies, maxBodyBytes }` (console and network logs)                          |
| 0.4     | `target.snapshot`, `target.restore` (checkpoints and `resume`)                               |
| 0.3     | `target.serveHttps` (TLS proxy with a per-run CA)                                            |
| 0.3     | `run.startPaused`, `run.startTimeoutMinutes`, `run.setupTimeoutMinutes`                      |
| 0.2     | `target.egressHosts`; external https origins in `allowedOrigins` (`target.compose` optional) |
| 0.2     | `run: { maxBudgetUsd, setup, teardown }`                                                     |
| 0.2     | per phase: `expect`, `setup`, `teardown`                                                     |
| 0.2     | `waitFor` items may be `{ event, sameKeyAs }` (a plain event name still works)               |
| 0.2     | scenarios with circular waits are refused at load time                                       |
| 0.2     | `target.secureOrigins`; YAML merge keys (`<<: *anchor`)                                      |
| 0.1     | first version                                                                                |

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
  `ANTHROPIC_BASE_URL` pointing at the relay and their run token as a placeholder. The real value is passed
  through from your shell by docker compose and never written in `runs/`.
- **The orchestrator's API needs a token.** The CLI makes a random token per tester for each
  run and passes it through the environment. A tester can only emit its own declared events,
  report its own phases and cost, and read its own inbox; marking a container as stopped and
  running setup or teardown need the CLI's admin token. The same token is the tester's
  placeholder API credential: the relay refuses a call without a tester token, so the app under
  test or any other container cannot spend your credential.
- **Network.** Testers sit on an internal Docker network with no route out: their browsers
  reach the app, and the egress proxy when the scenario has external origins or `egressHosts`.
  The proxy only opens https tunnels to those exact hosts. Playwright MCP's `--allowed-origins`
  filters again in the browser (Playwright itself says it is not a security boundary; the
  network is). `file://` URLs are blocked. Published ports (Mailpit, the orchestrator, the app,
  noVNC) bind to `127.0.0.1`.
- **Tools.** An explicit list of browser tools; `browser_evaluate` and
  `browser_run_code_unsafe` are refused. No shell, no web fetch, no web search. File reads are
  limited to the persona and the tester's own output folder, file writes to `memory/`.
- **Isolation between testers.** Each container mounts only its own output folder and its own
  persona (read-only except `memory/`), and receives only its own part of the scenario (without
  setup or teardown steps). Mailpit's web UI and API need a per-run password that only the
  orchestrator and you have; a tester reads its own address through the orchestrator, and can
  only mail the other testers (the orchestrator sends it over SMTP, from the tester's address).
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
  more turns to write its report. After a duration or budget cap it stops at the end of its
  current model call (30 s at most) and the report is rebuilt from its live observations; its
  spend so far still counts in the total. The orchestrator has a global deadline on top.
- **Cap per run** (`run.maxBudgetUsd`): each tester reports its spend after every model turn
  that ends; once the total reaches the cap, the relay refuses every further model call and the
  testers stop as above. The total can overshoot by the turns in progress when the cap is hit,
  each bounded by its tester's own `maxBudgetUsd`.

## Cost

The cost is the Agent SDK's estimate, read from its result messages and written in each report and in
`summary.md`. Most of it is input tokens: every browser step sends a page snapshot (and
screenshots) back to the model, mostly served from the prompt cache.

Measured on the demo scenario (2 testers, 3 phases, Claude Sonnet): see the
[measured run](#measured-run) below. Rough rule: the cost follows the number of browser steps each tester takes.
Set `maxBudgetUsd` to bound it.

### Measured run

A real run of `pnpm test:demo` (2026-12-11, Claude Sonnet 5.5, 2 testers, 3 phases, run budget
$3). It ran on a Claude subscription token, so the dollar amounts are the SDK's estimate of the
same run with an API key:

| Tester            | Phases                               | Turns | Cost      | Duration |
| ----------------- | ------------------------------------ | ----- | --------- | -------- |
| claire (customer) | order: passed, follow-up: **failed** | 26    | $0.11     | 0.8 min  |
| marc (merchant)   | process-order: passed                | 26    | $0.10     | 0.7 min  |
| **Total**         |                                      | 52    | **$0.21** | 0.9 min  |

The run setup reset the shop through its published port. Claire ordered two mugs and emitted
`order.placed` with the key `1001`. That unlocked Marc's phase: he logged in with the code from
his email, uploaded the invoice and shipped the order, then emitted `order.shipped` with the
same key, which unlocked Claire's follow-up phase (she waits for the key of her own order). The
expected results caught one of the two planted bugs: "The tracking link opens the order and
shows Shipped" is not met, with the evidence "the email link /orders/1001 returned 403 Access
denied", so the run result is `FAILED` and the CLI exits with 1.

| Claire follows the shipping email                      | Marc ships the order                                |
| ------------------------------------------------------ | --------------------------------------------------- |
| ![Access denied](docs/demo-run/claire-03-tracking.png) | ![Order shipped](docs/demo-run/marc-02-shipped.png) |

The runs also show the limits. Nobody found the other planted bug (quantity 0 accepted).
In an earlier run Claire reported the invoice as "a blank page": headless Chromium has no PDF viewer,
so that is a false positive. In an earlier run, Marc reported a missing "Saved." banner that
his own screenshot shows. Budget for longer scenarios accordingly: a few dollars per tester for
a 15-minute session.

### Measured resume

The same demo, 2026-12-11, Claude Sonnet 5.5, subscription token (SDK estimates):

| Run                                                                       | Phases played                                      | Cost      | Duration | Result     |
| ------------------------------------------------------------------------- | -------------------------------------------------- | --------- | -------- | ---------- |
| `pnpm test:demo`                                                          | claire/order, marc/process-order, claire/follow-up | $0.24     | 1.0 min  | **FAILED** |
| `DEMO_FIX_TRACKING_LINK=1 pnpm rolecall resume <run> --from-last-failure` | claire/follow-up                                   | **$0.07** | 0.4 min  | passed     |

The full run failed at `claire/follow-up` (the tracking link gave 403) after checkpoints at the
end of `claire/order` and `marc/process-order`. The resume restored the shop's orders and
sessions, Claire's mailbox (with the shipping email of the first run) and the two events, then
played only the follow-up: the old link now asks for her email address and shows "Shipped".
Marc had nothing left to play and spent nothing.

## Limits

- **Not deterministic.** Two runs of the same scenario differ: the agent may take another
  path, miss a bug it found last time, or report a non-bug. Read reports as a human tester's
  notes, not as test results.
- **Run it against a test environment you can reset**: testers create orders, accounts and
  emails. Never point it at production.
- **It does not replace end-to-end tests.** E2E tests check that known paths work, fast and
  every time; AI testers explore and report how it feels. Use both.
- **Dashboard**: the spend shown between two phases relies on an experimental Agent SDK call;
  if it goes away, the figure only moves at the end of each phase. The screencast only sends a
  frame when the page changes, and the replay keeps one frame every 2 seconds at most (about
  50 KB each). The agent's own words are shown as they are: if it writes a code it read in an
  email, the feed shows it.
- **Live mode** (`live: true`) publishes a noVNC port per tester (on 127.0.0.1, no password),
  which puts the tester on the egress network: the browser filter still applies but the network
  one does not. The CLI warns when it is on.
- Events can only be awaited if a phase declares them in `emits`. Circular waits are refused at
  load time; a correlated wait whose event comes with another key still ends at the time caps.
- The `timeline/` export maps agent actions to generic session events; it has no network
  log, console log or video.
- An external target must be https. Its emails go wherever its SMTP server sends them, not to
  the run's Mailpit: the mail tools only see mail from apps in the compose file (or a staging
  site whose SMTP points to a Mailpit you run).
- Third-party hosts must be listed one by one (`egressHosts`); a page that loads an unlisted host
  (analytics, fonts) gets a blocked request, which the tester may report.
- Expected results are judged by the tester, not by code: same caveats as its bug reports.
- **Resume.** Without `target.snapshot` / `target.restore`, the app's data is not restored.
  Third-party services keep their own state and cannot be rolled back: a Stripe payment, a
  webhook already delivered, a sent SMS or an external API's records stay as they are after the
  checkpoint (use test mode and idempotent setup). Mail is restored as text (no HTML part, no
  attachment). A checkpoint is taken when a phase passes, while other testers may be in the
  middle of theirs: their browser state is the one at the end of their last phase, and the app
  may hold part of what they did since. Browser state is cookies and localStorage, not
  sessionStorage, IndexedDB or open tabs. A resumed tester knows its earlier phases from its own
  account of them, not from the full conversation.

## Renamed from ai-testers

Rolecall was called **ai-testers** up to 0.4. The scenario format did not change: a scenario
written for ai-testers runs as is. What changed:

| ai-testers                                                          | Rolecall                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| the `ai-testers` package script                                     | `pnpm rolecall run …` (or `node src/cli.ts run …`, unchanged)             |
| `$AIT_RUN_DIR`, `$AIT_COMPOSE_FILE`, `$AIT_CHECKPOINT_DIR` in steps | `$ROLECALL_RUN_DIR`, `$ROLECALL_COMPOSE_FILE`, `$ROLECALL_CHECKPOINT_DIR` |
| `${AIT_MAILPIT_AUTH}` in an app compose file                        | `${ROLECALL_MAILPIT_AUTH}`                                                |
| image `ai-testers:<hash>`, compose project `ai-testers-<date>`      | image `rolecall:<hash>`, compose project `rolecall-<date>`                |

- **Old names still work.** Setup, teardown, snapshot and restore steps get both the
  `ROLECALL_*` and the `AIT_*` variables, and `AIT_MAILPIT_AUTH` is still set for app compose
  files. Switch to the new names when you touch a scenario; the aliases may go in a later major
  version.
- **Runs and checkpoints** in `runs/` keep working: the dashboard's history lists them and
  `resume` starts from them.
- **Clean up** the old images once you no longer need them:
  `docker images 'ai-testers' -q | xargs docker image rm`.
- **Remote.** GitHub redirects the old repository URL; update yours with
  `git remote set-url origin https://github.com/tnemelclement/rolecall.git`.

## Development

```sh
pnpm lint          # Biome
pnpm typecheck     # tsc, strict
pnpm test          # node:test, no Docker needed
```

Script names: `pnpm <name>` runs pnpm's own command when one has that name, whatever the
`scripts` of `package.json` say in some forms: `pnpm --filter <pkg> clean` removes `node_modules`
instead of running a `clean` script. Never name a script after a pnpm command (`clean`, `purge`,
`install`, `update`, `remove`, `prune`, `deploy`, `setup`, `link`, `pack`, `publish`, `store`,
`env`, `doctor`, `audit`…; the full list is in `test/scripts.test.ts`, and `pnpm help`). Use a
prefix with a colon (`images:rm`, `e2e:run`, `db:reset`), and call scripts with
`pnpm run <name>` from other scripts, Makefiles and wrappers: `run` never falls back to a
built-in. A test checks this repo's scripts and the commands in this README.

See [CONTRIBUTING.md](CONTRIBUTING.md) to propose a change.

Node 24 runs the TypeScript sources directly (type stripping), so there is no build step.
Layout:

```
src/cli.ts                    pnpm rolecall run <scenario.yaml> | resume <run> | dashboard
src/scenario.ts               scenario format (Zod) and loading
src/compose.ts                generates the run's compose file
src/steps.ts                  setup and teardown steps (run by the CLI)
src/egress.ts                 egress proxy (https tunnels to listed hosts)
src/tls-proxy.ts              TLS proxy for target.serveHttps (per-run CA)
src/orchestrator/             event bus, HTTP API, API relay, summary, dashboard events
src/dashboard/                the dashboard page and its routes
src/tester/                   agent runner, prompts, tools, Mailpit client, exports
examples/demo-shop/           demo app, personas and scenario
```

## License

[MIT](LICENSE)
