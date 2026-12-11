import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { buildCompose, IMAGE } from './compose.ts'
import { loadScenario } from './scenario.ts'

const USAGE = `Usage: ai-testers run <scenario.yaml> [--keep]

  --keep   leave the containers running after the run (docker compose down to stop them)`

const repoRoot = resolve(import.meta.dirname, '..')

function sh(cmd: string, args: string[], opts: { quiet?: boolean } = {}): string {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit' })
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status})`)
  return res.stdout ?? ''
}

async function run(file: string, keep: boolean): Promise<void> {
  const envFile = join(repoRoot, '.env')
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  // One credential only, so the CLI in the containers cannot pick the other one: the
  // subscription token when it is set (personal use), the API key otherwise.
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) delete process.env.ANTHROPIC_API_KEY
  else if (process.env.ANTHROPIC_API_KEY) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  else
    throw new Error('Set ANTHROPIC_API_KEY (or CLAUDE_CODE_OAUTH_TOKEN) in .env or the environment')
  console.log(`  Auth: ${process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'subscription token' : 'API key'}`)

  const scenario = loadScenario(file)
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
  const runDir = join(repoRoot, 'runs', stamp)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, 'scenario.json'), JSON.stringify(scenario, null, 2))

  const project = `ai-testers-${stamp.toLowerCase().replace(/[^a-z0-9]/g, '')}`
  const composeFile = join(runDir, 'compose.yaml')
  writeFileSync(composeFile, stringify(buildCompose(scenario, runDir, project)))
  const compose = (...args: string[]) => ['compose', '-f', composeFile, ...args]

  console.log(`▶ Run ${stamp}: ${scenario.name}, ${scenario.testers.length} testers`)
  sh('docker', ['build', '-q', '-t', IMAGE, repoRoot])
  sh('docker', compose('up', '-d', '--build', '--quiet-pull'))

  const port = (service: string, inner: number) =>
    sh('docker', compose('port', service, String(inner)), { quiet: true })
      .trim()
      .split(':')
      .pop()
  console.log(`  Mailpit:  http://localhost:${port('mailpit', 8025)}`)
  if (scenario.live)
    for (const t of scenario.testers)
      console.log(`  ${t.id} live: http://localhost:${port(`tester-${t.id}`, 6080)}/vnc.html`)

  const logs = spawn('docker', compose('logs', '-f', '--no-log-prefix', 'orchestrator'), {
    stdio: 'inherit',
  })
  const waited = spawnSync('docker', compose('wait', 'orchestrator'), { stdio: 'ignore' })
  logs.kill()
  if (waited.status !== 0) console.error('The orchestrator did not exit cleanly')

  if (keep) console.log(`Containers kept. Stop them with: docker ${compose('down').join(' ')}`)
  else sh('docker', compose('down', '-v', '--remove-orphans'), { quiet: true })

  const summary = join(runDir, 'summary.md')
  if (!existsSync(summary)) throw new Error(`No summary written; see ${runDir}`)
  console.log(`\n${readFileSync(summary, 'utf8').split('\n## Events')[0]}`)
  console.log(`Full results: ${runDir}`)
}

const [command, file, ...flags] = process.argv.slice(2)
if (command !== 'run' || !file) {
  console.log(USAGE)
  process.exit(command ? 1 : 0)
}
run(file, flags.includes('--keep')).catch((error: unknown) => {
  console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
