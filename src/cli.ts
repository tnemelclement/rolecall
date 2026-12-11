import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { buildCompose, IMAGE, secretsVar } from './compose.ts'
import { loadScenario, testerConfig, withoutSecrets } from './scenario.ts'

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
      JSON.stringify(testerConfig(scenario, t), null, 2),
    )
    process.env[secretsVar(t.id)] = JSON.stringify(t.credentials)
  }

  const project = `ai-testers-${stamp.toLowerCase().replace(/[^a-z0-9]/g, '')}`
  const composeFile = join(runDir, 'compose.yaml')
  // Containers run as the host user, so they can write the bind-mounted folders on Linux too.
  const user =
    process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined
  writeFileSync(
    composeFile,
    stringify(buildCompose(scenario, runDir, project, { credential, user })),
  )
  const compose = (...args: string[]) => ['compose', '-f', composeFile, ...args]

  let cleaned = false
  const cleanup = () => {
    if (cleaned || keep) return
    cleaned = true
    console.log('Stopping containers…')
    spawnSync('docker', compose('down', '-v', '--remove-orphans'), { stdio: 'ignore' })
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
    sh('docker', compose('up', '-d', '--build', '--quiet-pull'))

    const port = (service: string, inner: number) =>
      sh('docker', compose('port', service, String(inner)), { quiet: true }).trim()
    console.log(`  Mailpit:  http://${port('mailpit', 8025)}`)
    if (scenario.live)
      for (const t of scenario.testers)
        console.log(`  ${t.id} live: http://${port(`tester-${t.id}`, 6080)}/vnc.html`)

    const logs = spawn('docker', compose('logs', '-f', '--no-log-prefix', 'orchestrator'), {
      stdio: 'inherit',
    })
    // A tester container that dies without reporting must not leave the others waiting.
    for (const t of scenario.testers)
      run('docker', compose('wait', `tester-${t.id}`)).then(() =>
        run(
          'docker',
          compose(
            'exec',
            '-T',
            'orchestrator',
            'node',
            '-e',
            `fetch('http://localhost:4000/testers/${t.id}/exited',{method:'POST'}).catch(()=>{})`,
          ),
        ),
      )
    const waited = await run('docker', compose('wait', 'orchestrator'))
    logs.kill()
    if (waited !== 0) console.error('The orchestrator did not exit cleanly')
  } finally {
    if (keep) console.log(`Containers kept. Stop them with: docker ${compose('down').join(' ')}`)
    cleanup()
  }

  const summary = join(runDir, 'summary.md')
  if (!existsSync(summary)) throw new Error(`No summary written; see ${runDir}`)
  console.log(`\n${readFileSync(summary, 'utf8').split('\n## Events')[0]}`)
  console.log(`Full results: ${runDir}`)
  // Non-zero when a tester failed, so CI can tell.
  const results = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) as {
    results: Record<string, { status: string }>
  }
  return Object.values(results.results).some((r) => r.status === 'failed') ? 1 : 0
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
