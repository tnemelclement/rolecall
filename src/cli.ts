#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { stringify } from 'yaml'
import {
  type Checkpoint,
  installResume,
  mailpitMessages,
  planResume,
  type RunState,
  scenarioSecrets,
  writeCheckpoint,
} from './checkpoint.ts'
import { appServices, buildCompose, IMAGE, secretsVar, tokenVar } from './compose.ts'
import { handleDashboard, isDashboardPath } from './dashboard/server.ts'
import { runFailed, type TesterResult } from './orchestrator/summary.ts'
import { loadScenario, type Step, testerConfig, withoutSecrets } from './scenario.ts'
import { runSteps, stepEnv, withLegacyNames } from './steps.ts'

const USAGE = `Usage: pnpm rolecall run <scenario.yaml> [options]
       pnpm rolecall resume <run> (--from <tester/phase> | --from-last-failure) [options]
       pnpm rolecall dashboard [--port <n>]

run options:
  --keep                  leave the containers running after the run (docker compose down to stop them)
  --dashboard-port <n>    serve the live dashboard on 127.0.0.1:<n> (default: a free port)
  --no-dashboard          do not stream the browsers to the dashboard
  --wait-for-start        start everything, open the dashboard, wait for a click on Start
                          (same as run.startPaused: true in the scenario)

resume: a new run that starts at a phase of a finished run (runs/<run>), from the checkpoint
saved before it: app data (target.restore), browser sessions, events, mail and passed phases.
  --from <tester/phase>   the phase to start at ("follow-up" alone when the name is unique)
  --from-last-failure     the first phase that failed in that run
  --only                  play that phase only, then stop (to check a fix)
  --scenario <file>       a different scenario file (default: the one the run used)
  --open                  open the new run's dashboard in the browser
  and the run options above.

dashboard: open the history of past runs (runs/) without starting a run.`

const repoRoot = resolve(import.meta.dirname, '..')

function sh(cmd: string, args: string[], opts: { quiet?: boolean } = {}): string {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit' })
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status})`)
  return res.stdout ?? ''
}

/** Async, so SIGINT is handled while we wait. Resolves with the exit code. */
function run(cmd: string, args: string[], stdio: 'inherit' | 'ignore' = 'ignore'): Promise<number> {
  return new Promise((done) => {
    spawn(cmd, args, { stdio }).on('exit', (code) => done(code ?? 1))
  })
}

type RunOptions = {
  keep: boolean
  dashboard: boolean
  dashboardPort?: number
  waitForStart?: boolean
  open?: boolean
  resume?: { run: string; from: string | 'last-failure'; only: boolean }
}

const runsDir = join(repoRoot, 'runs')
/** A run id (2026-12-11T10-00-00) or a path to its folder. */
const runFolder = (run: string) =>
  existsSync(join(runsDir, run)) ? join(runsDir, run) : resolve(run)

/** "# Claire, 42, customer" → "Claire, 42, customer": the dashboard's tile title. */
const personaTitle = (persona: string) =>
  readFileSync(join(persona, 'persona.md'), 'utf8')
    .match(/^#\s+(.+)$/m)?.[1]
    ?.trim()

async function main(file: string, opts: RunOptions): Promise<number> {
  const { keep } = opts
  const envFile = join(repoRoot, '.env')
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  // One credential, held by the orchestrator only. The API key is the supported mode; a
  // subscription token, when set, is for personal use and says so.
  const credential = process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'oauthToken' : 'apiKey'
  if (credential === 'apiKey' && !process.env.ANTHROPIC_API_KEY)
    throw new Error('Set ANTHROPIC_API_KEY in .env or the environment')
  if (credential === 'oauthToken')
    console.warn(
      '⚠ Using CLAUDE_CODE_OAUTH_TOKEN (Claude subscription): personal use only. Unset it to use ANTHROPIC_API_KEY.',
    )

  const scenario = loadScenario(file)
  if (opts.waitForStart) scenario.run.startPaused = true
  const secretValues = scenarioSecrets(scenario)
  let resume: { checkpoint: Checkpoint; tester: string; phase: string } | undefined
  if (opts.resume) {
    resume = planResume(runFolder(opts.resume.run), scenario, opts.resume.from)
    console.log(
      `↻ Resuming ${opts.resume.run} at ${resume.tester}/${resume.phase}${opts.resume.only ? ' (this phase only)' : ''}, from the checkpoint after ${resume.checkpoint.name}`,
    )
  }
  const app = scenario.target.compose ? appServices(scenario.target.compose) : {}
  const serviceNames = Object.keys(app)
  if (scenario.live)
    console.warn(
      '⚠ Live mode: testers join the egress network to publish noVNC; network isolation is off.',
    )
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
  const runDir = join(repoRoot, 'runs', stamp)
  mkdirSync(runDir, { recursive: true })
  // On disk: the scenario without credential values. Values go through the environment only.
  writeFileSync(join(runDir, 'scenario.json'), JSON.stringify(withoutSecrets(scenario), null, 2))
  writeFileSync(
    join(runDir, 'personas.json'),
    JSON.stringify(
      Object.fromEntries(scenario.testers.map((t) => [t.id, personaTitle(t.persona) ?? t.id])),
    ),
  )
  if (scenario.target.serveHttps.length) mkdirSync(join(runDir, 'tls'))
  const resumes =
    resume && opts.resume
      ? installResume({
          checkpoint: resume.checkpoint,
          fromRun: basename(runFolder(opts.resume.run)),
          newRunDir: runDir,
          testers: scenario.testers.map((t) => t.id),
          target: resume,
          only: opts.resume.only,
        })
      : {}
  for (const t of scenario.testers) {
    mkdirSync(join(runDir, t.id), { recursive: true })
    mkdirSync(join(t.persona, 'memory'), { recursive: true })
    const resumeInfo = resumes[t.id]
    writeFileSync(
      join(runDir, t.id, 'tester.json'),
      JSON.stringify(
        {
          ...testerConfig(scenario, t, serviceNames),
          ...(resumeInfo ? { resume: resumeInfo } : {}),
        },
        null,
        2,
      ),
    )
    process.env[secretsVar(t.id)] = JSON.stringify(t.credentials)
  }
  // Per-run random tokens, passed to the containers through the environment only.
  const secret = () => randomBytes(24).toString('base64url')
  const tokens = Object.fromEntries(scenario.testers.map((t) => [t.id, secret()]))
  for (const [id, token] of Object.entries(tokens)) process.env[tokenVar(id)] = token
  const adminToken = secret()
  const mailpitPassword = secret()
  process.env.ROLECALL_TOKENS = JSON.stringify(tokens)
  process.env.ROLECALL_ADMIN_TOKEN = adminToken
  process.env.ROLECALL_MAILPIT_AUTH = `rolecall:${mailpitPassword}`
  // Legacy name (ai-testers): app compose files may still read ${AIT_MAILPIT_AUTH}.
  process.env.AIT_MAILPIT_AUTH = process.env.ROLECALL_MAILPIT_AUTH

  const project = `rolecall-${stamp.toLowerCase().replace(/[^a-z0-9]/g, '')}`
  const composeFile = join(runDir, 'compose.yaml')
  // Containers run as the host user, so they can write the bind-mounted folders on Linux too.
  const user =
    process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined
  const composeDoc = buildCompose(scenario, runDir, project, {
    app,
    credential,
    user,
    dashboardPort: opts.dashboardPort,
    screencast: opts.dashboard,
  }) as {
    services: Record<string, unknown>
  }
  writeFileSync(composeFile, stringify(composeDoc))
  const compose = (...args: string[]) => ['compose', '-f', composeFile, ...args]
  const port = (service: string, inner: number) =>
    sh('docker', compose('port', service, String(inner)), { quiet: true }).trim()

  // Steps run on this machine. A URL on a compose service goes to its published port.
  const resolveUrl = (raw: string) => {
    const url = new URL(raw)
    if (!serviceNames.includes(url.hostname)) return raw
    const published = port(url.hostname, Number(url.port || 80))
    if (!published)
      throw new Error(`${url.hostname} does not publish port ${url.port || 80} (add it to ports:)`)
    url.host = published
    return url.toString()
  }
  const steps = (what: string, list: Step[], checkpointDir?: string) =>
    runSteps(list, {
      cwd: scenario.dir,
      env: stepEnv(
        process.env,
        withLegacyNames({
          ROLECALL_RUN_DIR: runDir,
          ROLECALL_COMPOSE_FILE: composeFile,
          ...(checkpointDir ? { ROLECALL_CHECKPOINT_DIR: checkpointDir } : {}),
        }),
      ),
      resolveUrl,
      // target.snapshot saves URL responses next to the dump, target.restore sends them back.
      ...(checkpointDir
        ? {
            bodies: {
              save: (n: number, text: string) =>
                writeFileSync(join(checkpointDir, `body-${n}`), text, { mode: 0o600 }),
              load: (n: number) => {
                const f = join(checkpointDir, `body-${n}`)
                return existsSync(f) ? readFileSync(f, 'utf8') : undefined
              },
            },
          }
        : {}),
    }).then((r) => {
      console.log(`  ${what}: ${r.ok ? 'ok' : `FAILED, ${r.error}`}`)
      return r
    })

  let cleaned = false
  const cleanup = () => {
    if (cleaned || keep) return
    cleaned = true
    console.log('Stopping containers…')
    const down = spawnSync('docker', compose('down', '-v', '--remove-orphans', '--rmi', 'local'), {
      stdio: 'ignore',
    })
    if (down.status !== 0)
      console.error(`Could not stop the containers. Run: docker ${compose('down', '-v').join(' ')}`)
  }
  const onSignal = () => {
    cleanup()
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    console.log(`▶ Run ${stamp}: ${scenario.name}, ${scenario.testers.length} testers`)
    sh('docker', ['build', '-q', '-t', IMAGE, repoRoot])
    // The app, Mailpit, the orchestrator and the proxy first; testers start after the run setup.
    const services = Object.keys(composeDoc.services).filter((s) => !s.startsWith('tester-'))
    sh('docker', compose('up', '-d', '--build', '--quiet-pull', '--wait', ...services))
    if (scenario.run.setup.length) {
      const setup = await steps('run setup', scenario.run.setup)
      if (!setup.ok) throw new Error('Run setup failed, no tester started')
    }
    if (resume) {
      const app = join(resume.checkpoint.dir, 'app')
      if (!scenario.target.restore.length)
        console.warn(
          "⚠ No target.restore in the scenario: the app's data is NOT restored, only the browsers, events and mail.",
        )
      else if (resume.checkpoint.app !== 'saved')
        console.warn(
          `⚠ The checkpoint has no app snapshot (${resume.checkpoint.app}): app data not restored.`,
        )
      else {
        const restored = await steps('target restore', scenario.target.restore, app)
        if (!restored.ok) throw new Error('target.restore failed, no tester started')
      }
    } else if (!scenario.target.snapshot.length)
      console.warn(
        "  No target.snapshot: checkpoints keep the browsers, events and mail, not the app's data.",
      )
    sh('docker', compose('up', '-d', '--no-recreate', '--quiet-pull'))

    console.log(
      `  Mailpit:  http://${port('mailpit', 8025)} (user ait, password ${mailpitPassword})`,
    )
    if (scenario.live)
      for (const t of scenario.testers)
        console.log(`  ${t.id} live: http://${port(`tester-${t.id}`, 6080)}/vnc.html`)
    const dashboardUrl = `http://${port('orchestrator', 4000)}/?token=${adminToken}`
    console.log(`  Dashboard: ${dashboardUrl}`)
    if (opts.open && !scenario.run.startPaused) openUrl(dashboardUrl)
    if (scenario.run.startPaused) {
      console.log(
        `  ⏸ Waiting for Start on the dashboard (${scenario.run.startTimeoutMinutes} min max, run.startTimeoutMinutes)`,
      )
      openUrl(dashboardUrl)
    }

    const logs = spawn('docker', compose('logs', '-f', '--no-log-prefix', 'orchestrator'), {
      stdio: 'inherit',
    })
    const bus = `http://${port('orchestrator', 4000)}`
    const mailpitUrl = `http://${port('mailpit', 8025)}`
    const checkpoint = async (tester: string, phase: string) => {
      const res = await admin('/state')
      if (!res.ok) throw new Error(`orchestrator /state: HTTP ${res.status}`)
      await writeCheckpoint({
        runDir,
        tester,
        phase,
        testers: scenario.testers,
        state: (await res.json()) as RunState,
        mails: await mailpitMessages(mailpitUrl, `rolecall:${mailpitPassword}`),
        secrets: secretValues,
        ...(scenario.target.snapshot.length
          ? { snapshot: (dir: string) => steps('target snapshot', scenario.target.snapshot, dir) }
          : {}),
      })
    }
    const admin = (path: string, payload?: unknown) =>
      fetch(`${bus}${path}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      })
    // A tester container that dies without reporting must not leave the others waiting.
    for (const t of scenario.testers)
      run('docker', compose('wait', `tester-${t.id}`)).then(() =>
        admin(`/testers/${t.id}/exited`, {}).catch(() => {}),
      )
    let running = true
    const orchestratorExit = run('docker', compose('wait', 'orchestrator')).finally(() => {
      running = false
    })
    // Phase setup and teardown: the orchestrator queues them, this loop runs them here.
    const hooks = (async () => {
      while (running) {
        const res = await admin('/hooks/next').catch(() => undefined)
        if (!res?.ok) {
          await new Promise((r) => setTimeout(r, 1000))
          continue
        }
        const { hook } = (await res.json()) as {
          hook: {
            id: number
            tester: string
            phase: string
            kind: 'setup' | 'teardown' | 'checkpoint'
          } | null
        }
        if (!hook) continue
        if (hook.kind === 'checkpoint') {
          const result = await checkpoint(hook.tester, hook.phase).then(
            () => ({ ok: true }),
            (error: unknown) => ({ ok: false, error: String(error) }),
          )
          console.log(
            `  checkpoint ${hook.tester}/${hook.phase}: ${result.ok ? 'saved' : `FAILED, ${'error' in result ? result.error : ''}`}`,
          )
          await admin(`/hooks/${hook.id}`, result).catch(() => {})
          continue
        }
        const phase = scenario.testers
          .find((t) => t.id === hook.tester)
          ?.phases.find((p) => p.id === hook.phase)
        const result = await steps(
          `${hook.tester}/${hook.phase} ${hook.kind}`,
          phase?.[hook.kind] ?? [],
        )
        await admin(`/hooks/${hook.id}`, result).catch(() => {})
      }
    })()
    const waited = await orchestratorExit
    await hooks
    logs.kill()
    if (waited !== 0) console.error('The orchestrator did not exit cleanly')
  } finally {
    if (scenario.run.teardown.length) await steps('run teardown', scenario.run.teardown)
    if (keep) console.log(`Containers kept. Stop them with: docker ${compose('down').join(' ')}`)
    cleanup()
  }

  const summary = join(runDir, 'summary.md')
  if (!existsSync(summary)) throw new Error(`No summary written; see ${runDir}`)
  console.log(`\n${readFileSync(summary, 'utf8').split('\n## Events')[0]}`)
  console.log(`Full results: ${runDir}`)
  // Non-zero when a tester failed or a phase missed its expected results, so CI can tell.
  const results = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) as {
    results: Record<string, TesterResult>
  }
  const all = Object.values(results.results)
  return runFailed(all) || all.length < scenario.testers.length ? 1 : 0
}

/** The default browser, best effort: the URL is printed anyway. */
function openUrl(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
  spawn(opener, [url], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref()
}

/** `resume`: the scenario file of the original run, unless --scenario says otherwise. */
async function resumeRun(run: string, opts: RunOptions & { scenario?: string }): Promise<number> {
  const dir = runFolder(run)
  const saved = join(dir, 'scenario.json')
  if (!existsSync(saved)) throw new Error(`No run ${run} (looked for ${saved})`)
  const file = opts.scenario ?? (JSON.parse(readFileSync(saved, 'utf8')) as { file: string }).file
  return main(file, opts)
}

/** The history of past runs, served on this machine (127.0.0.1) with a fresh token. */
function history(port: number): Promise<number> {
  const token = randomBytes(24).toString('base64url')
  const ctx = {
    token,
    runsDir,
    // The "Resume from here" button: a new run, in the background, that opens its dashboard.
    resume: (run: string, from: string, only: boolean) => {
      const log = join(runsDir, run, `resume-${Date.now()}.log`)
      const out = openSync(log, 'a', 0o600)
      spawn(
        process.execPath,
        [
          join(repoRoot, 'src/cli.ts'),
          'resume',
          run,
          '--from',
          from,
          ...(only ? ['--only'] : []),
          '--open',
        ],
        { cwd: repoRoot, stdio: ['ignore', out, out], detached: true },
      ).unref()
      return log
    },
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!isDashboardPath(url.pathname)) {
      res.writeHead(404).end()
      return
    }
    handleDashboard(req, res, url, ctx).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(error))
    })
  })
  return new Promise((done) => {
    server.on('error', (error) => {
      console.error(`✖ ${error.message}`)
      done(1)
    })
    server.listen(port, '127.0.0.1', () => {
      const { port: actual } = server.address() as AddressInfo
      console.log(`Dashboard (history): http://127.0.0.1:${actual}/?token=${token}`)
      console.log('Ctrl-C to stop.')
    })
  })
}

function usage(code: number): never {
  console.log(USAGE)
  process.exit(code)
}

const parsed = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        keep: { type: 'boolean', default: false },
        dashboard: { type: 'boolean', default: true },
        'dashboard-port': { type: 'string' },
        'wait-for-start': { type: 'boolean', default: false },
        port: { type: 'string' },
        from: { type: 'string' },
        'from-last-failure': { type: 'boolean', default: false },
        only: { type: 'boolean', default: false },
        scenario: { type: 'string' },
        open: { type: 'boolean', default: false },
      },
      allowNegative: true,
      // Unknown flags were always ignored: scripts that pass extra ones keep working.
      strict: false,
    })
  } catch (error) {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`)
    process.exit(1)
  }
})()
const [command, file] = parsed.positionals
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const portOption = (v: string | undefined) => {
  if (v === undefined) return undefined
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`✖ Invalid port: ${v}`)
    process.exit(1)
  }
  return n
}
const runOptions: RunOptions = {
  keep: parsed.values.keep === true,
  dashboard: parsed.values.dashboard !== false,
  dashboardPort: portOption(str(parsed.values['dashboard-port'])),
  waitForStart: parsed.values['wait-for-start'] === true,
  open: parsed.values.open === true,
}
const from = parsed.values['from-last-failure'] === true ? 'last-failure' : str(parsed.values.from)
const done =
  command === 'dashboard'
    ? history(portOption(str(parsed.values.port)) ?? 0)
    : command === 'run' && file
      ? main(file, runOptions)
      : command === 'resume' && file && from
        ? resumeRun(file, {
            ...runOptions,
            scenario: str(parsed.values.scenario),
            resume: { run: file, from, only: parsed.values.only === true },
          })
        : usage(command ? 1 : 0)
done.then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  },
)
