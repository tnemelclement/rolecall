import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { type CanUseTool, query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { phasePlan } from '../checkpoint.ts'
import type { BusEvent, WantedEvent } from '../orchestrator/bus.ts'
import { type PhaseResult, phaseVerdict, type TesterResult } from '../orchestrator/summary.ts'
import { type Phase, type TesterConfig, testerEmail } from '../scenario.ts'
import { browserArgs, trustRunCa } from './browser.ts'
import { OrchestratorClient } from './bus-client.ts'
import { DevLog, errorLine } from './devlog.ts'
import { exportTimeline, type TimelineEntry } from './export.ts'
import { describeAction, type FeedEntry, feedText } from './feed.ts'
import { BLOCKED_BROWSER_TOOLS, isToolAllowed, secretsDotenv } from './policy.ts'
import { phasePrompt, reportPrompt, systemPrompt } from './prompt.ts'
import { type ExpectationResult, type Observation, testerTools } from './tools.ts'

/**
 * One tester: plays its phases in a single Agent SDK session (streaming input), waits for the
 * orchestrator to unlock each phase, then writes its report, screenshots and transcript.
 * Its container mounts only its own output folder (/run-out) and its persona (/persona,
 * read-only except memory/). It holds no real API credential: the orchestrator relays.
 */

const testerId = process.env.TESTER_ID ?? 'unknown'
const outDir = process.env.RUN_DIR ?? '/run-out'
const personaDir = process.env.PERSONA_DIR ?? '/persona'
const orchestrator = new OrchestratorClient(
  process.env.ORCHESTRATOR_URL ?? 'http://orchestrator:4000',
  process.env.TESTER_TOKEN ?? '',
)
const memoryDir = join(personaDir, 'memory')
const playwrightDir = join(outDir, 'playwright')
const shotsDir = join(outDir, 'screenshots')
const uploadsDir = join(outDir, 'uploads')
const transcriptFile = join(outDir, 'transcript.jsonl')
const secretsFile = '/tmp/rolecall-secrets.env'
const playwrightConfig = '/tmp/rolecall-playwright.json'
const framesDir = '/tmp/rolecall-frames'
/** devtools.ts writes the raw console and network here; devlog.ts masks it into the run folder. */
const devlogDir = '/tmp/rolecall-devlog'
const devlogRaw = join(devlogDir, 'raw.jsonl')
/** Browser state and summary for checkpoints (session cookies: 0600, hidden from the agent). */
const stateDir = join(outDir, 'state')
const resumeState = join(outDir, 'resume', 'storage-state.json')
const screencast = process.env.ROLECALL_SCREENCAST !== '0'

// run.startPaused: everything is up, nothing runs (or spends) until Start is clicked.
while (!(await orchestrator.call<{ started: boolean }>('/start')).started);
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
const phases: PhaseResult[] = []
const abort = new AbortController()
const stopped = () => status !== 'completed' || abort.signal.aborted
const emittedKeys = new Map<string, string>()
let current: { phase: Phase; results: ExpectationResult[] } | undefined
let interrupt: (() => Promise<unknown>) | undefined
/** Set by a duration or run-budget stop: no more model calls, the report is rebuilt locally. */
let noReport = false

/** Stops the agent at the end of its current model call, so its cost is still reported. */
function stop(as: TesterResult['status'], why: string): void {
  if (status !== 'completed') return
  status = as
  failure = why
  noReport = true
  interrupt?.().catch(() => {})
  // An interrupt waits for the call in progress; give it 30 s, then cut.
  setTimeout(() => abort.abort(), 30_000).unref()
}

/** Asks browser-state.ts (inside the MCP server) for the cookies, localStorage and URL. */
async function saveBrowserState(): Promise<void> {
  const file = join(stateDir, 'state.json')
  const asked = Date.now()
  writeFileSync(join(stateDir, 'request'), '')
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 200))
    if (existsSync(file) && statSync(file).mtimeMs >= asked - 1000) return
  }
  // No page open yet (or the MCP server is gone): the checkpoint has no browser for this tester.
  rmSync(join(stateDir, 'request'), { force: true })
}

/** What the tester did and learnt, phase by phase: put back in its prompt on a resume. */
const summaries: string[] = []
function writeSummary(phase: string, outcome: string, since: number): void {
  const notes = observations.filter((o) => o.at >= since).map((o) => `- ${o.kind}: ${o.text}`)
  summaries.push(
    `### Phase ${phase} (${outcome})\n\n${lastText.trim()}${notes.length ? `\n\nNoted:\n${notes.join('\n')}` : ''}`,
  )
  writeFileSync(join(stateDir, 'summary.md'), `${summaries.join('\n\n')}\n`, { mode: 0o600 })
}

const listFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => !f.startsWith('.'))
        .map((f) => join(dir, f))
    : []

type PhaseReply = { ok: boolean; error?: string; stop?: string }

/** Phase progress. The orchestrator runs the phase's setup or teardown before it answers. */
async function phaseState(payload: Record<string, unknown>): Promise<PhaseReply> {
  const reply = await orchestrator
    .call<PhaseReply>(`/testers/${testerId}/phase`, payload)
    .catch((error: unknown): PhaseReply => ({ ok: true, error: String(error) }))
  if (reply.stop) stop('capped', reply.stop)
  return reply
}

// --- Dashboard: the feed, the latest browser frame and the spend so far, best effort.
let secretValues: string[] = []
/** One-time codes the tester read in its mail: masked like credentials in the browser logs. */
const otps: string[] = []
const hostOf = (u: string | undefined) => (u ? (URL.parse(u)?.hostname ?? '') : '')
const devlog = new DevLog({
  outDir,
  startedAt,
  secrets: () => [...secretValues, ...otps],
  // The agent's own traffic (orchestrator, API relay) never goes through the browser; belt and braces.
  skipHosts: [hostOf(orchestrator.url), hostOf(process.env.ANTHROPIC_BASE_URL)].filter(Boolean),
})
/** Masks what the browser logged since the last call, then sends it to the dashboard. */
function relayDevlog(): void {
  try {
    devlog.pump(devlogRaw)
  } catch {}
  const batch = devlog.drain()
  if (batch.console.length || batch.network.length)
    orchestrator.call(`/testers/${testerId}/devlog`, batch).catch(() => {})
}
function feed(entry: FeedEntry): void {
  orchestrator
    .call(`/testers/${testerId}/feed`, {
      kind: entry.kind,
      text: feedText(entry.text, secretValues),
    })
    .catch(() => {})
}

/** Relays the frame screencast.ts wrote, when it changed. */
function relayFrames(): NodeJS.Timeout {
  const file = join(framesDir, 'frame.json')
  let last = 0
  let busy = false
  return setInterval(() => {
    if (busy || !existsSync(file)) return
    let frame: { url: string; data: string }
    try {
      const mtime = statSync(file).mtimeMs
      if (mtime === last) return
      last = mtime
      frame = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return
    }
    busy = true
    orchestrator
      .call(`/testers/${testerId}/frame`, { url: frame.url, data: frame.data })
      .catch(() => {})
      .finally(() => {
        busy = false
      })
  }, 300)
}

function reportCost(): void {
  // The orchestrator adds up all testers against the run budget.
  orchestrator
    .call<{ stop?: string }>(`/testers/${testerId}/cost`, { costUsd, turns })
    .then((r) => r.stop && stop('capped', r.stop))
    .catch(() => {})
}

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
  const plan = phasePlan(c.tester.phases, c.resume)
  let played = 0
  for (const phase of c.tester.phases) {
    if (plan.get(phase.id) === 'restored') {
      const before = c.resume?.passed.find((p) => p.id === phase.id)
      phases.push({ ...before, id: phase.id, state: 'restored' })
      continue
    }
    if (plan.get(phase.id) === 'skip') {
      phases.push({ id: phase.id, state: 'skipped (not replayed)' })
      await phaseState({ phase: phase.id, state: 'skipped', note: 'not replayed (--only)' })
      continue
    }
    if (stopped()) {
      phases.push({ id: phase.id, state: 'skipped' })
      continue
    }
    const skip = async (note: string) => {
      phases.push({ id: phase.id, state: `skipped (${note})` })
      await phaseState({ phase: phase.id, state: 'skipped', note })
    }
    let events: BusEvent[] = []
    if (phase.waitFor.length) {
      const wanted: WantedEvent[] = phase.waitFor.map((w) => ({
        name: w.event,
        key: w.sameKeyAs ? emittedKeys.get(w.sameKeyAs) : undefined,
      }))
      const unkeyed = phase.waitFor.find((w, i) => w.sameKeyAs && !wanted[i]?.key)
      if (unkeyed) {
        await skip(`never: you did not emit ${unkeyed.sameKeyAs}, so there is no key to match`)
        continue
      }
      await phaseState({ phase: phase.id, state: 'waiting' })
      const remaining = Math.max(c.limits.maxMinutes * 60_000 - elapsed(), 1)
      const wait = await orchestrator.wait(wanted, remaining)
      if (!wait.ok) {
        await skip(`${wait.reason}: ${wait.missing.join(', ')}`)
        continue
      }
      events = wait.events
    }
    const started = await phaseState({ phase: phase.id, state: 'starting' })
    if (!started.ok || stopped()) {
      await skip(started.ok ? (failure ?? status) : `setup failed: ${started.error}`)
      continue
    }
    await phaseState({ phase: phase.id, state: 'running' })
    timeline.push({ t: elapsed(), kind: 'marker', text: `Phase ${phase.id}` })
    current = { phase, results: [] }
    played++
    const since = elapsed()
    yield userMessage(phasePrompt(phase, events))
    await nextResult()
    const result: PhaseResult = {
      id: phase.id,
      state: stopped() ? status : 'done',
      ...phaseVerdict(phase.expect, current.results),
    }
    current = undefined
    phases.push(result)
    // A passed phase gets a checkpoint: the browser state first, the orchestrator does the rest.
    const checkpoint = result.state === 'done' && (result.verdict ?? 'passed') === 'passed'
    relayDevlog()
    writeSummary(phase.id, result.verdict ?? result.state, since)
    if (checkpoint) await saveBrowserState()
    const done = await phaseState({ ...result, phase: phase.id, state: 'done', checkpoint })
    if (!done.ok) result.state += ` (teardown failed: ${done.error})`
  }
  // Nothing played (a resume with nothing left for this tester): no report, no model call.
  if (abort.signal.aborted || noReport || !played) return
  reportFrom = turns
  yield userMessage(reportPrompt(memoryDir, c.language))
  await nextResult()
}

async function main(): Promise<void> {
  const c = JSON.parse(readFileSync(join(outDir, 'tester.json'), 'utf8')) as TesterConfig
  config = c
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (c.resume) {
    if (c.resume.summary) summaries.push(c.resume.summary.trim())
    // The keys this tester emitted before the checkpoint, for its sameKeyAs waits.
    for (const e of await orchestrator.call<BusEvent[]>('/events'))
      if (e.from === testerId && e.key) emittedKeys.set(e.name, e.key)
    if (![...phasePlan(c.tester.phases, c.resume).values()].includes('play')) {
      for await (const _ of conversation(c));
      return
    }
  }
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

  // serveHttps: trust the run's CA (Chromium reads ~/.pki/nssdb on Linux).
  if (c.httpsHosts?.length)
    trustRunCa('/tls/ca.pem', join(process.env.HOME ?? '/tmp', '.pki/nssdb'))
  // Chromium flags have no Playwright MCP option of their own: they go in its config file.
  const chromiumArgs = browserArgs(c)
  if (chromiumArgs.length)
    writeFileSync(
      playwrightConfig,
      JSON.stringify({ browser: { launchOptions: { args: chromiumArgs } } }),
    )
  const secrets = JSON.parse(process.env.TESTER_SECRETS || '{}') as Record<string, string>
  secretValues = Object.values(secrets)
  writeFileSync(secretsFile, secretsDotenv(secrets), { mode: 0o600 })

  const inbox = orchestrator.mailbox(testerEmail(c.tester))
  const mailbox: typeof inbox = {
    ...inbox,
    read: async (id) => {
      const mail = await inbox.read(id)
      if (mail.otp) otps.push(mail.otp)
      return mail
    },
  }
  const memoryFile = join(memoryDir, 'notes.md')
  const prompt = systemPrompt({
    config: c,
    persona: readFileSync(join(personaDir, 'persona.md'), 'utf8'),
    // A resume gets the notes as they were at the checkpoint.
    memory: c.resume?.memory ?? (existsSync(memoryFile) ? readFileSync(memoryFile, 'utf8') : ''),
    files: listFiles(uploadsDir),
    email: mailbox.address,
    peers: c.peers,
  })

  // The browser gets neither credentials nor secrets in its environment.
  const browserEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] =>
        e[1] !== undefined &&
        !/^(anthropic_|claude_code_oauth|tester_secrets|tester_token)/i.test(e[0]),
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
    ...(chromiumArgs.length ? [`--config=${playwrightConfig}`] : []),
    // External origins and third-party hosts go through the egress proxy; app services do not.
    ...(c.proxy
      ? [`--proxy-server=${c.proxy.server}`, `--proxy-bypass=${c.proxy.bypass.join(',')}`]
      : []),
    ...(c.live ? [] : ['--headless']),
    // A resume: the cookies and localStorage of the checkpoint.
    ...(existsSync(resumeState) ? [`--storage-state=${resumeState}`] : []),
    // Last (it takes several paths): the checkpoints' browser state, and the dashboard's live
    // view (a CDP screencast, headless or not, inside the same filters).
    '--init-page',
    join(import.meta.dirname, 'browser-state.ts'),
    join(import.meta.dirname, 'devtools.ts'),
    ...(screencast ? [join(import.meta.dirname, 'screencast.ts')] : []),
  ]
  browserEnv.ROLECALL_STATE_DIR = stateDir
  browserEnv.ROLECALL_DEVLOG_DIR = devlogDir
  browserEnv.ROLECALL_ERROR_BODIES = String(c.capture?.errorBodies ? c.capture.maxBodyBytes : 0)
  if (screencast) browserEnv.ROLECALL_FRAMES_DIR = framesDir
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
          orchestrator,
          mailbox,
          peers: c.peers,
          emits: [...new Set(c.tester.phases.flatMap((p) => p.emits))],
          keyedEvents: c.keyedEvents,
          emittedKeys,
          expectations: () => current?.phase.expect ?? [],
          onExpectations: (results) => current?.results.push(...results),
          observations,
          onObservation: (o) =>
            feed({
              kind: o.kind,
              text: o.errors?.length
                ? `${o.text} (+${o.errors.length} browser error${o.errors.length > 1 ? 's' : ''} attached)`
                : o.text,
            }),
          browserErrors: (sinceMs) => {
            relayDevlog()
            return devlog.recentErrors(sinceMs).map(errorLine)
          },
          startedAt,
        }),
      },
    },
  })
  interrupt = () => q.interrupt()
  const frames = screencast ? relayFrames() : undefined
  const devlogTimer = setInterval(relayDevlog, 1000)
  // Spend between phases, for the dashboard and the run budget. shortcut: experimental SDK
  // call, guarded; without it the cost only moves at each phase end (result message).
  let lastUsage = 0
  const liveCost = () => {
    if (Date.now() - lastUsage < 10_000) return
    lastUsage = Date.now()
    q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
      .then((u) => {
        costUsd = Math.max(costUsd, u.session.total_cost_usd)
        reportCost()
      })
      .catch(() => {})
  }
  const deadline = setTimeout(
    () => stop('capped', `duration cap of ${c.limits.maxMinutes} min reached`),
    c.limits.maxMinutes * 60_000,
  )

  try {
    for await (const msg of q) {
      appendFileSync(transcriptFile, `${JSON.stringify({ t: elapsed(), ...msg })}\n`)
      if (msg.type === 'assistant') {
        turns++
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            lastText = block.text
            timeline.push({ t: elapsed(), kind: 'say', text: block.text })
            if (reportFrom === undefined) feed({ kind: 'say', text: block.text })
          }
          if (block.type === 'tool_use') {
            timeline.push({ t: elapsed(), kind: 'tool', tool: block.name, input: block.input })
            feed({
              kind: 'act',
              text: describeAction(block.name, (block.input ?? {}) as Record<string, unknown>),
            })
          }
        }
        liveCost()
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
        reportCost()
        if (msg.subtype === 'success' && !msg.is_error) lastText = msg.result || lastText
        else if (status === 'completed') {
          failure = msg.subtype === 'success' ? msg.result : msg.subtype
          // The relay refuses calls once the run budget is spent: that is a cap, not a crash.
          const capped = msg.subtype === 'error_max_budget_usd' || /run budget/.test(failure)
          status = capped ? 'capped' : 'failed'
          noReport ||= capped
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
    clearInterval(frames)
    clearInterval(devlogTimer)
  }
}

function finish(): void {
  const durationMs = elapsed()
  const report = lastText.includes('## Bugs')
    ? lastText
    : `## Run\n\n${phases.some((p) => !/^(restored|skipped)/.test(p.state)) ? `The tester stopped before writing its report (${failure ?? 'unknown reason'}).` : 'Nothing to play in this resumed run: its phases were restored from the checkpoint or not replayed.'}\n\n## Bugs\n\n${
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
  const expected = phases.filter((p) => p.expectations)
  const expectedSection = expected.length
    ? `\n## Expected results\n\n${expected
        .map(
          (p) =>
            `### ${p.id}: ${p.verdict}\n\n${p.expectations
              ?.map((e) => `- ${e.met ? '✅' : '❌'} ${e.expectation}: ${e.evidence}`)
              .join('\n')}`,
        )
        .join('\n\n')}\n`
    : ''
  const header = `# Test report: ${testerId}\n\n| Status | Turns | Cost | Duration |\n|---|---|---|---|\n| ${status}${failure ? ` (${failure})` : ''} | ${turns} | $${costUsd.toFixed(2)} | ${(durationMs / 60_000).toFixed(1)} min |\n`
  const log = observations.length
    ? `\n## Observation log\n\n${observations.map((o) => `- [${Math.round(o.at / 1000)}s] **${o.kind}**: ${o.text}${(o.errors ?? []).map((e) => `\n  - ${e.replace(/\n\s+/g, ' ')}`).join('')}`).join('\n')}\n`
    : ''
  let errors = ''
  try {
    relayDevlog()
    errors = `\n${devlog.finish(process.env.npm_package_version ?? 'dev')}`
  } catch (error) {
    console.error(`[${testerId}] could not write the browser logs`, error)
  }
  try {
    writeFileSync(
      join(outDir, 'report.md'),
      `${header}\n${report.trim()}\n${expectedSection}${errors}${log}`,
    )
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
  orchestrator
    .call(`/testers/${testerId}/done`, result)
    .catch((error) => console.error(`[${testerId}] could not reach the orchestrator`, error))
    .finally(() => process.exit(status === 'failed' ? 1 : 0))
}

main()
  .catch((error: unknown) => {
    status = 'failed'
    failure = String(error)
  })
  .finally(finish)
