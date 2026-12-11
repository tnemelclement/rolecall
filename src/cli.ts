import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { appServices, buildCompose, IMAGE, secretsVar, tokenVar } from './compose.ts'
import { runFailed, type TesterResult } from './orchestrator/summary.ts'
import { loadScenario, type Step, testerConfig, withoutSecrets } from './scenario.ts'
import { runSteps, stepEnv } from './steps.ts'

const USAGE = `Usage: pnpm ai-testers run <scenario.yaml> [--keep]

  --keep   leave the containers running after the run (docker compose down to stop them)`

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

async function main(file: string, keep: boolean): Promise<number> {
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
  for (const t of scenario.testers) {
    mkdirSync(join(runDir, t.id), { recursive: true })
    mkdirSync(join(t.persona, 'memory'), { recursive: true })
    writeFileSync(
      join(runDir, t.id, 'tester.json'),
      JSON.stringify(testerConfig(scenario, t, serviceNames), null, 2),
    )
    process.env[secretsVar(t.id)] = JSON.stringify(t.credentials)
  }
  // Per-run random tokens, passed to the containers through the environment only.
  const secret = () => randomBytes(24).toString('base64url')
  const tokens = Object.fromEntries(scenario.testers.map((t) => [t.id, secret()]))
  for (const [id, token] of Object.entries(tokens)) process.env[tokenVar(id)] = token
  const adminToken = secret()
  const mailpitPassword = secret()
  process.env.AIT_TOKENS = JSON.stringify(tokens)
  process.env.AIT_ADMIN_TOKEN = adminToken
  process.env.AIT_MAILPIT_AUTH = `ait:${mailpitPassword}`

  const project = `ai-testers-${stamp.toLowerCase().replace(/[^a-z0-9]/g, '')}`
  const composeFile = join(runDir, 'compose.yaml')
  // Containers run as the host user, so they can write the bind-mounted folders on Linux too.
  const user =
    process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined
  const composeDoc = buildCompose(scenario, runDir, project, { app, credential, user }) as {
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
  const steps = (what: string, list: Step[]) =>
    runSteps(list, {
      cwd: scenario.dir,
      env: stepEnv(process.env, { AIT_RUN_DIR: runDir, AIT_COMPOSE_FILE: composeFile }),
      resolveUrl,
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
    sh('docker', compose('up', '-d', '--no-recreate', '--quiet-pull'))

    console.log(
      `  Mailpit:  http://${port('mailpit', 8025)} (user ait, password ${mailpitPassword})`,
    )
    if (scenario.live)
      for (const t of scenario.testers)
        console.log(`  ${t.id} live: http://${port(`tester-${t.id}`, 6080)}/vnc.html`)

    const logs = spawn('docker', compose('logs', '-f', '--no-log-prefix', 'orchestrator'), {
      stdio: 'inherit',
    })
    const bus = `http://${port('orchestrator', 4000)}`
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
          hook: { id: number; tester: string; phase: string; kind: 'setup' | 'teardown' } | null
        }
        if (!hook) continue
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

const [command, file, ...flags] = process.argv.slice(2)
if (command !== 'run' || !file) {
  console.log(USAGE)
  process.exit(command ? 1 : 0)
}
main(file, flags.includes('--keep')).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  },
)
