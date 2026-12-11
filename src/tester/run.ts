import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { type CanUseTool, query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { BusEvent } from '../orchestrator/bus.ts'
import type { TesterResult } from '../orchestrator/summary.ts'
import { type TesterConfig, testerEmail } from '../scenario.ts'
import { waitForEvents } from './bus-client.ts'
import { exportTimeline, type TimelineEntry } from './export.ts'
import { Mailbox } from './mail.ts'
import { BLOCKED_BROWSER_TOOLS, isToolAllowed, secretsDotenv } from './policy.ts'
import { phasePrompt, reportPrompt, systemPrompt } from './prompt.ts'
import { type Observation, testerTools } from './tools.ts'

/**
 * One tester: plays its phases in a single Agent SDK session (streaming input), waits for the
 * orchestrator to unlock each phase, then writes its report, screenshots and transcript.
 * Its container mounts only its own output folder (/run-out) and its persona (/persona,
 * read-only except memory/). It holds no real API credential: the orchestrator relays.
 */

const testerId = process.env.TESTER_ID ?? 'unknown'
const outDir = process.env.RUN_DIR ?? '/run-out'
const personaDir = process.env.PERSONA_DIR ?? '/persona'
const orchestratorUrl = process.env.ORCHESTRATOR_URL ?? 'http://orchestrator:4000'
const memoryDir = join(personaDir, 'memory')
const playwrightDir = join(outDir, 'playwright')
const shotsDir = join(outDir, 'screenshots')
const uploadsDir = join(outDir, 'uploads')
const transcriptFile = join(outDir, 'transcript.jsonl')
const secretsFile = '/tmp/ai-testers-secrets.env'

const startedAt = Date.now()
const elapsed = () => Date.now() - startedAt
const timeline: TimelineEntry[] = []
const observations: Observation[] = []

let config: TesterConfig | undefined
let status: TesterResult['status'] = 'completed'
let failure: string | undefined
let turns = 0
let costUsd = 0
let lastText = ''
let reportFrom: number | undefined
const phases: TesterResult['phases'] = []
const abort = new AbortController()
const stopped = () => status !== 'completed' || abort.signal.aborted

const listFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => !f.startsWith('.'))
        .map((f) => join(dir, f))
    : []

const post = (path: string, payload: unknown) =>
  fetch(`${orchestratorUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })

const canUseTool: CanUseTool = async (name, input) =>
  isToolAllowed(name, input, { persona: personaDir, out: outDir, memory: memoryDir })
    ? { behavior: 'allow', updatedInput: input }
    : { behavior: 'deny', message: `${name} is not allowed for testers` }

// --- Conversation driving: the generator feeds one message per phase, the loop below answers.
let turnDone: (() => void) | undefined
const nextResult = () => new Promise<void>((r) => (turnDone = r))

const userMessage = (text: string): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: text },
  parent_tool_use_id: null,
})

async function* conversation(c: TesterConfig): AsyncGenerator<SDKUserMessage> {
  for (const phase of c.tester.phases) {
    if (stopped()) {
      phases.push({ id: phase.id, state: 'skipped' })
      continue
    }
    let events: BusEvent[] = []
    if (phase.waitFor.length) {
      await post(`/testers/${testerId}/phase`, { phase: phase.id, state: 'waiting' })
      const remaining = Math.max(c.limits.maxMinutes * 60_000 - elapsed(), 1)
      const wait = await waitForEvents(orchestratorUrl, phase.waitFor, remaining)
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
  yield userMessage(reportPrompt(memoryDir, c.language))
  await nextResult()
}

async function main(): Promise<void> {
  const c = JSON.parse(readFileSync(join(outDir, 'tester.json'), 'utf8')) as TesterConfig
  config = c
  mkdirSync(playwrightDir, { recursive: true })
  mkdirSync(shotsDir, { recursive: true })
  // Playwright MCP only uploads from its roots (the working folder): copy the persona's files
  // there instead of opening the whole file system to the browser.
  mkdirSync(uploadsDir, { recursive: true })
  for (const file of [
    ...listFiles(join(personaDir, 'docs')),
    ...listFiles(join(personaDir, 'photos')),
  ])
    cpSync(file, join(uploadsDir, file.split('/').pop() as string))
  // The notes are written by the agent: never commit them, wherever the persona folder lives.
  writeFileSync(join(memoryDir, '.gitignore'), '*\n')

  const secrets = JSON.parse(process.env.TESTER_SECRETS || '{}') as Record<string, string>
  writeFileSync(secretsFile, secretsDotenv(secrets), { mode: 0o600 })

  const mailbox = new Mailbox(
    process.env.MAILPIT_URL ?? 'http://mailpit:8025',
    testerEmail(c.tester),
  )
  const memoryFile = join(memoryDir, 'notes.md')
  const prompt = systemPrompt({
    config: c,
    persona: readFileSync(join(personaDir, 'persona.md'), 'utf8'),
    memory: existsSync(memoryFile) ? readFileSync(memoryFile, 'utf8') : '',
    files: listFiles(uploadsDir),
    email: mailbox.address,
    peers: c.peers,
  })
  const deadline = setTimeout(() => {
    status = 'capped'
    failure = `duration cap of ${c.limits.maxMinutes} min reached`
    abort.abort()
  }, c.limits.maxMinutes * 60_000)

  // The browser gets neither credentials nor secrets in its environment.
  const browserEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] =>
        e[1] !== undefined && !/^(anthropic_|claude_code_oauth|tester_secrets)/i.test(e[0]),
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
    `--secrets=${secretsFile}`,
    `--output-dir=${playwrightDir}`,
    `--allowed-origins=${c.allowedOrigins.join(';')}`,
    '--viewport-size=1280x800',
    ...(c.live ? [] : ['--headless']),
  ]
  const q = query({
    prompt: conversation(c),
    options: {
      model: c.model,
      systemPrompt: prompt,
      // The tester's own folder: Playwright's file root (uploads/) and screenshot destination.
      cwd: outDir,
      additionalDirectories: [personaDir],
      settingSources: [],
      tools: ['Read', 'Write', 'Edit', 'Glob'],
      disallowedTools: BLOCKED_BROWSER_TOOLS,
      canUseTool,
      maxBudgetUsd: c.limits.maxBudgetUsd,
      abortController: abort,
      mcpServers: {
        playwright: { command: 'node', args: playwrightArgs, env: browserEnv },
        tester: testerTools({
          testerId,
          orchestratorUrl,
          mailbox,
          peers: c.peers,
          emits: [...new Set(c.tester.phases.flatMap((p) => p.emits))],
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
        // The report gets a few turns of its own after a turn cap.
        const cap = reportFrom === undefined ? c.limits.maxTurns : reportFrom + 8
        if (turns >= cap && (status === 'completed' || reportFrom !== undefined)) {
          if (status === 'completed') {
            status = 'capped'
            failure = `turn cap of ${c.limits.maxTurns} reached`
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
  try {
    writeFileSync(join(outDir, 'report.md'), `${header}\n${report.trim()}\n${log}`)
    for (const file of [...listFiles(playwrightDir), ...listFiles(outDir)].filter((f) =>
      /\.(png|jpe?g)$/i.test(f),
    ))
      cpSync(file, join(shotsDir, file.split('/').pop() as string))
    exportTimeline({
      outDir,
      testerId,
      startUrl: config?.tester.startUrl ?? '',
      startedAt,
      durationMs,
      timeline,
      observations,
    })
  } catch (error) {
    console.error(`[${testerId}] could not write the outputs`, error)
  }
  const result: TesterResult = { status, costUsd, turns, durationMs, phases, error: failure }
  post(`/testers/${testerId}/done`, result)
    .catch((error) => console.error(`[${testerId}] could not reach the orchestrator`, error))
    .finally(() => process.exit(status === 'failed' ? 1 : 0))
}

main()
  .catch((error: unknown) => {
    status = 'failed'
    failure = String(error)
  })
  .finally(finish)
