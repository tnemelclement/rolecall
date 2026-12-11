import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { type CanUseTool, query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { BusEvent, WaitResult } from '../orchestrator/bus.ts'
import type { TesterResult } from '../orchestrator/summary.ts'
import { type ResolvedScenario, testerEmail, testerLimits } from '../scenario.ts'
import { exportSessionRecorder, type TimelineEntry } from './export.ts'
import { Mailbox } from './mail.ts'
import { phasePrompt, reportPrompt, systemPrompt } from './prompt.ts'
import { type Observation, testerTools } from './tools.ts'

/**
 * One tester: plays its phases in a single Agent SDK session (streaming input), waits for the
 * orchestrator to unlock each phase, then writes its report, screenshots and transcript.
 */

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback
  if (value === undefined) throw new Error(`Missing environment variable ${name}`)
  return value
}

const testerId = env('TESTER_ID')
const runDir = env('RUN_DIR', '/run-out')
const personaDir = env('PERSONA_DIR', '/persona')
const orchestratorUrl = env('ORCHESTRATOR_URL', 'http://orchestrator:4000')
const live = process.env.LIVE === '1'

const scenario = JSON.parse(readFileSync(join(runDir, 'scenario.json'), 'utf8')) as ResolvedScenario
const tester = scenario.testers.find((t) => t.id === testerId)
if (!tester) throw new Error(`Tester ${testerId} is not in the scenario`)
const limits = testerLimits(scenario, tester)
const outDir = join(runDir, testerId)
const playwrightDir = join(outDir, 'playwright')
const memoryDir = join(personaDir, 'memory')
const shotsDir = join(outDir, 'screenshots')
mkdirSync(playwrightDir, { recursive: true })
mkdirSync(shotsDir, { recursive: true })
mkdirSync(memoryDir, { recursive: true })

const startedAt = Date.now()
const elapsed = () => Date.now() - startedAt
const timeline: TimelineEntry[] = []
const observations: Observation[] = []
const transcriptFile = join(outDir, 'transcript.jsonl')

const mailbox = new Mailbox(env('MAILPIT_URL', 'http://mailpit:8025'), testerEmail(tester))
const peers = Object.fromEntries(
  scenario.testers.filter((t) => t.id !== testerId).map((t) => [t.id, testerEmail(t)]),
)
const listFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => !f.startsWith('.'))
        .map((f) => join(dir, f))
    : []
const memoryFile = join(memoryDir, 'notes.md')

const post = (path: string, payload: unknown) =>
  fetch(`${orchestratorUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })

const inside = (path: unknown, dir: string) =>
  typeof path === 'string' && (resolve(path) === dir || resolve(path).startsWith(`${dir}/`))

/** Browser and tester tools are free; files: read in the persona and run folders, write memory only. */
const canUseTool: CanUseTool = async (name, input) => {
  if (name.startsWith('mcp__playwright__') || name.startsWith('mcp__tester__'))
    return { behavior: 'allow', updatedInput: input }
  const path = input.file_path ?? input.path ?? personaDir
  if (['Read', 'Glob', 'Grep'].includes(name) && (inside(path, personaDir) || inside(path, outDir)))
    return { behavior: 'allow', updatedInput: input }
  if (['Write', 'Edit'].includes(name) && inside(path, memoryDir))
    return { behavior: 'allow', updatedInput: input }
  return { behavior: 'deny', message: `${name} is not allowed for testers here` }
}

// --- Conversation driving: the generator feeds one message per phase, the loop below answers.
let turnDone: (() => void) | undefined
const nextResult = () => new Promise<void>((r) => (turnDone = r))
let status: TesterResult['status'] = 'completed'
let failure: string | undefined
let turns = 0
let costUsd = 0
let lastText = ''
let reportFrom: number | undefined
const phases: TesterResult['phases'] = []
const abort = new AbortController()
const stopped = () => status !== 'completed' || abort.signal.aborted

const userMessage = (text: string): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: text },
  parent_tool_use_id: null,
})

async function* conversation(): AsyncGenerator<SDKUserMessage> {
  for (const phase of tester?.phases ?? []) {
    if (stopped()) {
      phases.push({ id: phase.id, state: 'skipped' })
      continue
    }
    let events: BusEvent[] = []
    if (phase.waitFor.length) {
      await post(`/testers/${testerId}/phase`, { phase: phase.id, state: 'waiting' })
      const remaining = limits.maxMinutes * 60_000 - elapsed()
      const res = await post('/wait', { names: phase.waitFor, timeoutMs: Math.max(remaining, 1) })
      const wait = (await res.json()) as WaitResult
      if (!wait.ok) {
        const note = `${wait.reason}: ${wait.missing.join(', ')}`
        phases.push({ id: phase.id, state: `skipped (${note})` })
        await post(`/testers/${testerId}/phase`, { phase: phase.id, state: 'skipped', note })
        continue
      }
      events = wait.events
    }
    await post(`/testers/${testerId}/phase`, { phase: phase.id, state: 'running' })
    timeline.push({ t: elapsed(), kind: 'marker', text: `Phase ${phase.id}` })
    yield userMessage(phasePrompt(phase, events))
    await nextResult()
    phases.push({ id: phase.id, state: stopped() ? status : 'done' })
    await post(`/testers/${testerId}/phase`, { phase: phase.id, state: 'done' })
  }
  if (abort.signal.aborted) return
  reportFrom = turns
  yield userMessage(reportPrompt(memoryDir, scenario.language))
  await nextResult()
}

async function main(): Promise<void> {
  const prompt = systemPrompt({
    scenario,
    tester: tester as NonNullable<typeof tester>,
    persona: readFileSync(join(personaDir, 'persona.md'), 'utf8'),
    memory: existsSync(memoryFile) ? readFileSync(memoryFile, 'utf8') : '',
    files: [...listFiles(join(personaDir, 'docs')), ...listFiles(join(personaDir, 'photos'))],
    email: mailbox.address,
    peers,
  })
  const deadline = setTimeout(() => {
    status = 'capped'
    failure = `duration cap of ${limits.maxMinutes} min reached`
    abort.abort()
  }, limits.maxMinutes * 60_000)

  // Same environment minus the proxy and the credentials: the browser has no use for either.
  const browserEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] =>
        e[1] !== undefined && !/^(https?_proxy|no_proxy|anthropic_|claude_code_oauth)/i.test(e[0]),
    ),
  )
  const playwrightArgs = [
    join(import.meta.dirname, '../../node_modules/@playwright/mcp/cli.js'),
    '--browser=chromium',
    '--no-sandbox',
    '--isolated',
    // Trace tools (browser_start_tracing / stop) and a session log in the output folder.
    '--caps=devtools',
    '--save-session',
    // The container only holds the persona and run folders; uploads come from /persona.
    '--allow-unrestricted-file-access',
    `--output-dir=${playwrightDir}`,
    `--allowed-origins=${scenario.target.allowedOrigins.join(';')}`,
    '--viewport-size=1280x800',
    ...(live ? [] : ['--headless']),
  ]
  const q = query({
    prompt: conversation(),
    options: {
      model: scenario.model,
      systemPrompt: prompt,
      // Relative screenshot filenames land straight in screenshots/.
      cwd: shotsDir,
      additionalDirectories: [personaDir],
      settingSources: [],
      tools: ['Read', 'Write', 'Edit', 'Glob'],
      canUseTool,
      maxBudgetUsd: limits.maxBudgetUsd,
      abortController: abort,
      mcpServers: {
        // The browser must not go through the egress proxy: it only talks to the sandbox.
        playwright: {
          command: 'node',
          args: playwrightArgs,
          env: browserEnv,
        },
        tester: testerTools({
          testerId,
          orchestratorUrl,
          mailbox,
          peers,
          observations,
          startedAt,
        }),
      },
    },
  })

  try {
    for await (const msg of q) {
      appendFileSync(transcriptFile, `${JSON.stringify({ t: elapsed(), ...msg })}\n`)
      if (msg.type === 'assistant') {
        turns++
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            lastText = block.text
            timeline.push({ t: elapsed(), kind: 'say', text: block.text })
          }
          if (block.type === 'tool_use')
            timeline.push({ t: elapsed(), kind: 'tool', tool: block.name, input: block.input })
        }
        // The report gets a few turns of its own, even after a cap.
        const cap = reportFrom === undefined ? limits.maxTurns : reportFrom + 8
        if (turns >= cap && (status === 'completed' || reportFrom !== undefined)) {
          if (status === 'completed') {
            status = 'capped'
            failure = `turn cap of ${limits.maxTurns} reached`
          }
          await q.interrupt()
        }
      }
      if (msg.type === 'result') {
        costUsd = msg.total_cost_usd
        if (msg.subtype === 'success' && !msg.is_error) lastText = msg.result || lastText
        else if (status === 'completed') {
          status = msg.subtype === 'error_max_budget_usd' ? 'capped' : 'failed'
          failure = msg.subtype === 'success' ? msg.result : msg.subtype
        }
        turnDone?.()
      }
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      status = 'failed'
      failure = String(error)
    }
  } finally {
    clearTimeout(deadline)
  }
  finish()
}

function finish(): void {
  const durationMs = elapsed()
  const report = lastText.includes('## Bugs')
    ? lastText
    : `## Run\n\nThe tester stopped before writing its report (${failure ?? 'unknown reason'}).\n\n## Bugs\n\n${
        observations
          .filter((o) => o.kind === 'bug')
          .map((o) => `- ${o.text}`)
          .join('\n') || 'None recorded.'
      }\n\n## UX frictions\n\n${
        observations
          .filter((o) => o.kind === 'ux')
          .map((o) => `- ${o.text}`)
          .join('\n') || 'None recorded.'
      }\n`
  const header = `# Test report: ${testerId}\n\n| Status | Turns | Cost | Duration |\n|---|---|---|---|\n| ${status}${failure ? ` (${failure})` : ''} | ${turns} | $${costUsd.toFixed(2)} | ${(durationMs / 60_000).toFixed(1)} min |\n`
  const log = observations.length
    ? `\n## Observation log\n\n${observations.map((o) => `- [${Math.round(o.at / 1000)}s] **${o.kind}**: ${o.text}`).join('\n')}\n`
    : ''
  writeFileSync(join(outDir, 'report.md'), `${header}\n${report.trim()}\n${log}`)

  // Screenshots out of the Playwright output folder, in shooting order.
  for (const file of listFiles(playwrightDir).filter((f) => /\.(png|jpe?g)$/i.test(f)))
    cpSync(file, join(shotsDir, file.split('/').pop() as string))

  exportSessionRecorder({
    outDir,
    testerId,
    startUrl: tester?.startUrl ?? '',
    startedAt,
    durationMs,
    timeline,
    observations,
  })

  const result: TesterResult = { status, costUsd, turns, durationMs, phases, error: failure }
  post(`/testers/${testerId}/done`, result)
    .catch((error) => console.error(`[${testerId}] could not reach the orchestrator`, error))
    .finally(() => process.exit(status === 'failed' ? 1 : 0))
}

main().catch((error) => {
  status = 'failed'
  failure = String(error)
  finish()
})
