import { timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, join } from 'node:path'
import { handleDashboard, isDashboardPath } from '../dashboard/server.ts'
import { type ResolvedScenario, testerEmail } from '../scenario.ts'
import { Mailbox, smtpSend } from '../tester/mail.ts'
import { type Credential, startAuthRelay } from './auth-relay.ts'
import { Bus, type BusEvent, type WantedEvent } from './bus.ts'
import { devlogEvents, Live } from './live.ts'
import { type PhaseResult, type TesterResult, writeSummary } from './summary.ts'

/**
 * Orchestrator: the event bus over HTTP, phase gating, the run budget and the run summary.
 * It exits once every tester has reported `done` (or at the global deadline).
 *
 * Every route but /health needs `Authorization: Bearer <token>`: a tester's own token (it can
 * only speak for itself) or the CLI's admin token.
 *
 *   tester  GET  /start                                           long-poll: has the run started?
 *   tester  POST /events                 { name, key?, data }    emit one of its own events
 *   tester  GET  /events                                          list events
 *   tester  POST /wait                   { wanted, timeoutMs }   long-poll (25 s max per call)
 *   tester  GET  /mail?limit= | /mail/:id                        its own inbox (Mailpit is locked)
 *   tester  POST /mail/send              { to, subject, text }   mail another tester (SMTP)
 *   tester  POST /testers/:id/phase      { phase, state, ... }   progress; runs setup / teardown
 *   tester  POST /testers/:id/cost       { costUsd }             spend so far (run budget)
 *   tester  POST /testers/:id/done       TesterResult            tester finished
 *   tester  POST /testers/:id/feed       { kind, text }          dashboard: thought, action, note
 *   tester  POST /testers/:id/frame      { url, data }           dashboard: browser frame (JPEG)
 *   tester  POST /testers/:id/devlog     { console, network }    dashboard: browser logs (masked)
 *   admin   POST /testers/:id/exited                             container stopped
 *   admin   GET  /hooks/next | POST /hooks/:id                   the CLI runs setup / teardown /
 *                                                                 checkpoint
 *   admin   GET  /state                                           what a checkpoint keeps
 *
 * The dashboard (admin token only) is served on the same port: see src/dashboard/server.ts.
 * Port 4002 is the authenticating relay to the Anthropic API (see auth-relay.ts).
 */

/** Node's fetch gives up after 300 s without response headers: answer well before that. */
export const LONG_POLL_MS = 25_000
const MAX_BODY = 64 * 1024
/** A frame is a base64 JPEG of 960x600 at most; a devlog batch is 400 short entries at most. */
const MAX_FRAME_BODY = 1024 * 1024

const runDir = process.env.RUN_DIR ?? '/run-out'
const port = Number(process.env.PORT ?? 4000)
const scenario = JSON.parse(readFileSync(join(runDir, 'scenario.json'), 'utf8')) as ResolvedScenario

const emitters = new Map<string, string[]>()
for (const t of scenario.testers)
  for (const p of t.phases)
    for (const e of p.emits) emitters.set(e, [...(emitters.get(e) ?? []), t.id])

const bus = new Bus(emitters)
const startedAt = new Date()
/** Phases that passed, per tester: a checkpoint records them, a resume starts after them. */
const passed = new Map<string, PhaseResult[]>()

/**
 * Written by the CLI for `rolecall resume`, from the chosen checkpoint: the events already
 * emitted, the phases already passed and the mail already received.
 */
type ResumeFile = {
  from: { run: string; checkpoint: string }
  target: string
  only: boolean
  priorCostUsd: number
  passed: Record<string, PhaseResult[]>
  events: BusEvent[]
  mails: { from: string; to: string[]; subject: string; text: string }[]
}
const resume = (() => {
  const file = join(runDir, 'resume', 'resume.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as ResumeFile) : undefined
})()
const results = new Map<string, TesterResult>()
/** Latest spend reported by each tester (results override it once they arrive). */
const spent = new Map<string, number>()
const mailpitUrl = process.env.MAILPIT_URL ?? 'http://mailpit:8025'
const mailpitAuth = process.env.ROLECALL_MAILPIT_AUTH ?? ''
const mailpitSmtpPort = Number(process.env.MAILPIT_SMTP_PORT ?? 1025)
const mailboxOf = (t: ResolvedScenario['testers'][number]) =>
  new Mailbox(mailpitUrl, testerEmail(t), mailpitAuth, mailpitSmtpPort)

// --- Dashboard: live events for the page, also written to live.jsonl for the replay.
const live = new Live(runDir, startedAt.getTime())
const personas = (() => {
  const file = join(runDir, 'personas.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {}
})()
const resumedFrom = resume && {
  ...resume.from,
  target: resume.target,
  only: resume.only,
  priorCostUsd: resume.priorCostUsd,
}
live.push('run', {
  runId: process.env.ROLECALL_RUN_ID ?? basename(runDir),
  startedAt: startedAt.getTime(),
  ...(resumedFrom ? { resumedFrom } : {}),
  scenario: {
    name: scenario.name,
    description: scenario.description,
    model: scenario.model,
    maxBudgetUsd: scenario.run.maxBudgetUsd,
    testers: scenario.testers.map((t) => ({
      id: t.id,
      persona: personas[t.id] ?? t.id,
      email: testerEmail(t),
      maxBudgetUsd: t.limits.maxBudgetUsd ?? scenario.limits.maxBudgetUsd,
      phases: t.phases.map((p) => ({
        id: p.id,
        mission: p.mission,
        waitFor: p.waitFor,
        emits: p.emits,
        expect: p.expect,
      })),
    })),
  },
})
// Each tester's inbox, polled for the dashboard (Mailpit itself stays locked).
const seenMail = new Set<string>()
setInterval(() => {
  for (const t of scenario.testers)
    mailboxOf(t)
      .list(20)
      .then((list) => {
        for (const m of list.toReversed()) {
          if (seenMail.has(`${t.id}:${m.id}`)) continue
          seenMail.add(`${t.id}:${m.id}`)
          live.push('mail', {
            tester: t.id,
            id: m.id,
            from: m.from,
            subject: m.subject,
            date: m.date,
          })
        }
      })
      .catch(() => {})
}, 4000).unref()

// --- Resume: put back the events, the passed phases and the mail before anyone starts.
const restored: Promise<void> = (async () => {
  if (!resume) return
  bus.restore(resume.events)
  for (const event of resume.events) live.push('bus', { event, replayed: true })
  for (const [tester, list] of Object.entries(resume.passed)) {
    passed.set(tester, list)
    const t = scenario.testers.find((x) => x.id === tester)
    for (const p of list) {
      bus.close(tester, t?.phases.find((x) => x.id === p.id)?.emits ?? [])
      live.push('phase', { tester, phase: p.id, state: 'restored', verdict: p.verdict })
    }
  }
  const smtp = { host: new URL(mailpitUrl).hostname, port: mailpitSmtpPort }
  for (const m of resume.mails)
    for (const to of m.to)
      for (let tries = 0; ; tries++)
        try {
          await smtpSend(smtp, { from: m.from, to, subject: m.subject, text: m.text })
          break
        } catch (error) {
          // Mailpit may still be starting.
          if (tries >= 30) {
            console.error(`[orchestrator] could not restore a mail to ${to}: ${error}`)
            break
          }
          await new Promise((r) => setTimeout(r, 1000))
        }
  console.log(
    `[orchestrator] resumed from ${resume.from.run} (${resume.from.checkpoint}): ${resume.events.length} events, ${resume.mails.length} mails`,
  )
})()

const tokens = Object.entries(
  JSON.parse(process.env.ROLECALL_TOKENS || '{}') as Record<string, string>,
)
const adminToken = process.env.ROLECALL_ADMIN_TOKEN ?? ''
const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** Tester id or "admin" for a bearer token; undefined for anything else. */
function whoIs(token: string): string | undefined {
  if (!token) return undefined
  if (adminToken && same(token, adminToken)) return 'admin'
  return tokens.find(([, t]) => t && same(token, t))?.[0]
}

const totalSpent = () =>
  scenario.testers.reduce((sum, t) => sum + (results.get(t.id)?.costUsd ?? spent.get(t.id) ?? 0), 0)

/** Why model calls must stop for everyone, or undefined. */
function budgetStop(): string | undefined {
  const cap = scenario.run.maxBudgetUsd
  return cap && totalSpent() >= cap ? `run budget of $${cap} reached` : undefined
}

// --- Hooks: phase setup and teardown run in the CLI, which long-polls for them.
type Hook = {
  id: number
  tester: string
  phase: string
  kind: 'setup' | 'teardown' | 'checkpoint'
}
const hookQueue: Hook[] = []
const hookPollers: ((hook: Hook) => void)[] = []
const hookResults = new Map<number, (r: { ok: boolean; error?: string }) => void>()
let hookIds = 0
/** run.setupTimeoutMinutes; the phase reply keeps the tester's fetch alive meanwhile. */
const HOOK_TIMEOUT_MS = scenario.run.setupTimeoutMinutes * 60_000

function runHook(
  tester: string,
  phase: string,
  kind: Hook['kind'],
): Promise<{ ok: boolean; error?: string }> {
  const hook = { id: ++hookIds, tester, phase, kind }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      hookResults.delete(hook.id)
      resolve({
        ok: false,
        error: `${kind} did not finish within ${scenario.run.setupTimeoutMinutes} min (run.setupTimeoutMinutes; is the CLI running?)`,
      })
    }, HOOK_TIMEOUT_MS)
    hookResults.set(hook.id, (r) => {
      clearTimeout(timer)
      resolve(r)
    })
    const poller = hookPollers.shift()
    if (poller) poller(hook)
    else hookQueue.push(hook)
  })
}

function nextHook(): Promise<Hook | null> {
  const queued = hookQueue.shift()
  if (queued) return Promise.resolve(queued)
  return new Promise((resolve) => {
    const poller = (hook: Hook) => {
      clearTimeout(timer)
      resolve(hook)
    }
    const timer = setTimeout(() => {
      hookPollers.splice(hookPollers.indexOf(poller), 1)
      resolve(null)
    }, LONG_POLL_MS)
    hookPollers.push(poller)
  })
}
// --- Start: with run.startPaused, testers wait until someone clicks Start on the dashboard.
let started = !scenario.run.startPaused
const startWaiters: (() => void)[] = []
function startRun(): void {
  if (started) return
  started = true
  clearTimeout(pauseTimer)
  live.push('started')
  console.log('[orchestrator] run started')
  for (const w of startWaiters.splice(0)) w()
  armDeadline()
}
async function waitForStart(): Promise<boolean> {
  await restored
  if (started) return true
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      startWaiters.splice(startWaiters.indexOf(done), 1)
      resolve(false)
    }, LONG_POLL_MS)
    const done = () => {
      clearTimeout(timer)
      resolve(true)
    }
    startWaiters.push(done)
  })
}
const pauseTimer = started
  ? undefined
  : setTimeout(
      () => finishRun(`nobody clicked Start within ${scenario.run.startTimeoutMinutes} min`),
      scenario.run.startTimeoutMinutes * 60_000,
    )
if (!started) {
  live.push('paused', { timeoutMinutes: scenario.run.startTimeoutMinutes })
  console.log('[orchestrator] waiting for Start on the dashboard')
}

const phaseLog: { tester: string; phase: string; state: string; note?: string; at: string }[] = []

/** JSON only (a cross-origin `text/plain` form post from a page is refused), 64 KB max. */
async function body(req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw new HttpError(415, 'content-type must be application/json')
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > max) throw new HttpError(413, 'body too large')
  }
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function bearer(req: IncomingMessage): string | undefined {
  return whoIs(req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '')
}

function recordResult(id: string, result: TesterResult): void {
  results.set(id, result)
  bus.finish(id)
  live.push('done', { tester: id, result })
  console.log(`[orchestrator] tester ${id} done: ${result.status}`)
  if (scenario.testers.every((t) => results.has(t.id))) finishRun('all testers done')
}

function finishRun(reason: string): void {
  live.push('end', { reason })
  live.close()
  writeSummary({
    runDir,
    scenario,
    startedAt,
    results,
    events: bus.events,
    phaseLog,
    reason,
    ...(resumedFrom ? { resumedFrom } : {}),
  })
  console.log(`[orchestrator] run finished (${reason}), summary written`)
  process.exit(0)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://orchestrator')
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true })
    if (isDashboardPath(url.pathname))
      return await handleDashboard(req, res, url, {
        token: adminToken,
        runsDir: process.env.RUNS_DIR ?? '/runs',
        live: {
          runId: process.env.ROLECALL_RUN_ID ?? basename(runDir),
          live,
          readMail: (tester, id) => {
            const t = scenario.testers.find((x) => x.id === tester)
            if (!t) throw new HttpError(404, 'unknown tester')
            return mailboxOf(t).read(id)
          },
          start: startRun,
          stop: () => {
            console.log('[orchestrator] stop requested from the dashboard')
            setTimeout(() => finishRun('stopped from the dashboard'), 200)
          },
        },
      })
    const caller = bearer(req)
    if (!caller) return send(res, 401, { error: 'missing or unknown token' })
    const admin = caller === 'admin'
    const me = scenario.testers.find((t) => t.id === caller)

    if (req.method === 'GET' && url.pathname === '/start')
      return send(res, 200, { started: await waitForStart() })
    if (req.method === 'GET' && url.pathname === '/events') return send(res, 200, bus.events)
    if (req.method === 'POST' && url.pathname === '/wait') {
      const { wanted, timeoutMs } = await body(req)
      if (!Array.isArray(wanted)) return send(res, 400, { error: 'wanted must be an array' })
      const wait = Math.min(Number(timeoutMs ?? LONG_POLL_MS), LONG_POLL_MS)
      const list = (wanted as WantedEvent[]).map((w) => ({
        name: String(w.name),
        ...(w.key ? { key: String(w.key) } : {}),
      }))
      return send(res, 200, await bus.wait(list, wait))
    }

    if (admin && url.pathname === '/state' && req.method === 'GET')
      return send(res, 200, {
        events: bus.events,
        passed: Object.fromEntries(passed),
        spent: Object.fromEntries(
          scenario.testers.map((t) => [t.id, results.get(t.id)?.costUsd ?? spent.get(t.id) ?? 0]),
        ),
        priorCostUsd: resume?.priorCostUsd ?? 0,
      })
    if (admin && url.pathname === '/hooks/next' && req.method === 'GET')
      return send(res, 200, { hook: await nextHook() })
    const hookRoute = url.pathname.match(/^\/hooks\/(\d+)$/)
    if (admin && hookRoute && req.method === 'POST') {
      const { ok, error } = await body(req)
      hookResults.get(Number(hookRoute[1]))?.({
        ok: ok === true,
        error: error ? String(error) : undefined,
      })
      hookResults.delete(Number(hookRoute[1]))
      return send(res, 200, { ok: true })
    }

    const testerRoute = url.pathname.match(
      /^\/testers\/([a-z0-9-]+)\/(phase|cost|done|exited|feed|frame|devlog)$/,
    )
    if (req.method === 'POST' && testerRoute) {
      const [, id = '', action] = testerRoute
      if (!scenario.testers.some((t) => t.id === id))
        return send(res, 404, { error: 'unknown tester' })
      // A tester only speaks for itself; only the CLI reports a stopped container.
      if (action === 'exited' ? !admin : caller !== id)
        return send(res, 403, { error: 'not yours' })
      if (action === 'exited') {
        // The container stopped: if it never reported, record it so nobody waits for it.
        if (!results.has(id))
          recordResult(id, {
            status: 'failed',
            costUsd: spent.get(id) ?? 0,
            turns: 0,
            durationMs: Date.now() - startedAt.getTime(),
            phases: [],
            error: 'container exited without a report',
          })
        return send(res, 200, { ok: true })
      }
      const payload = await body(
        req,
        action === 'frame' || action === 'devlog' ? MAX_FRAME_BODY : MAX_BODY,
      )
      if (action === 'devlog') {
        for (const { type, ...e } of devlogEvents(id, payload)) live.push(type, e)
        return send(res, 200, { ok: true })
      }
      if (action === 'frame') {
        // No query string or fragment: links from emails carry login and tracking tokens.
        const url = URL.parse(String(payload.url ?? ''))
        const shown = url ? `${url.origin}${url.pathname}` : ''
        live.frame(id, shown, Buffer.from(String(payload.data ?? ''), 'base64'))
        return send(res, 200, { ok: true })
      }
      if (action === 'feed') {
        const kind = String(payload.kind)
        if (!['say', 'act', 'bug', 'ux', 'feeling'].includes(kind))
          return send(res, 400, { error: 'unknown kind' })
        live.push('feed', { tester: id, kind, text: String(payload.text ?? '').slice(0, 2000) })
        return send(res, 200, { ok: true })
      }
      if (action === 'cost') {
        spent.set(id, Math.max(Number(payload.costUsd) || 0, spent.get(id) ?? 0))
        live.push('cost', {
          tester: id,
          costUsd: spent.get(id),
          turns: Number(payload.turns) || 0,
          total: totalSpent(),
        })
        const stop = budgetStop()
        if (stop) console.log(`[orchestrator] ${stop} ($${totalSpent().toFixed(2)} spent)`)
        return send(res, 200, { ok: true, stop })
      }
      if (action === 'phase') {
        // A setup can outlast Node fetch's 300 s header and body timeouts: send the headers
        // now and a space every 20 s (JSON ignores leading whitespace) until the reply.
        res.writeHead(200, { 'content-type': 'application/json' })
        res.flushHeaders()
        const keepAlive = setInterval(() => res.write(' '), 20_000)
        const reply = await phaseProgress(id, payload)
          .catch((error: unknown) => ({ ok: false, error: String(error) }))
          .finally(() => clearInterval(keepAlive))
        res.end(JSON.stringify(reply))
        return
      }
      send(res, 200, { ok: true })
      recordResult(id, payload as TesterResult)
      return
    }

    if (!me) return send(res, 404, { error: 'not found' })
    if (req.method === 'POST' && url.pathname === '/events') {
      const { name, key, data } = await body(req)
      if (typeof name !== 'string' || !me.phases.some((p) => p.emits.includes(name)))
        return send(res, 403, { error: `${String(name)} is not one of your events` })
      console.log(`[orchestrator] event ${name} from ${me.id}${key ? ` (key ${key})` : ''}`)
      const event = bus.emit(name, me.id, data ?? null, key ? String(key) : undefined)
      live.push('bus', { event })
      return send(res, 201, event)
    }
    const mailbox = mailboxOf(me)
    if (req.method === 'GET' && url.pathname === '/mail')
      return send(res, 200, await mailbox.list(Number(url.searchParams.get('limit') ?? 20)))
    if (req.method === 'POST' && url.pathname === '/mail/send') {
      const { to, subject, text } = await body(req)
      if (!scenario.testers.some((t) => t.id !== me.id && testerEmail(t) === to))
        return send(res, 403, { error: `${String(to)} is not another tester of this run` })
      await mailbox.send(String(to), String(subject ?? ''), String(text ?? ''))
      return send(res, 200, { ok: true })
    }
    const mailRoute = url.pathname.match(/^\/mail\/([^/]+)$/)
    if (req.method === 'GET' && mailRoute)
      return send(res, 200, await mailbox.read(decodeURIComponent(mailRoute[1] ?? '')))
    send(res, 404, { error: 'not found' })
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message })
    send(res, 500, { error: String(error) })
  }
})

/** Phase progress; runs the phase's setup before it starts and its teardown after it ends. */
async function phaseProgress(
  id: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string; stop?: string }> {
  const state = String(payload.state)
  const phase = scenario.testers
    .find((t) => t.id === id)
    ?.phases.find((p) => p.id === payload.phase)
  const at = new Date().toISOString()
  live.push('phase', {
    tester: id,
    phase: String(payload.phase),
    state,
    verdict: payload.verdict,
    expectations: payload.expectations,
    note: payload.note,
  })
  phaseLog.push({
    tester: id,
    phase: String(payload.phase),
    state,
    note: payload.note as string | undefined,
    at,
  })
  console.log(
    `[orchestrator] ${id}/${String(payload.phase)}: ${state}${payload.verdict ? ` (${payload.verdict})` : ''}`,
  )
  let reply: { ok: boolean; error?: string } = { ok: true }
  if (state === 'done' || state === 'skipped') bus.close(id, phase?.emits ?? [])
  if (phase && state === 'starting' && phase.setup.length)
    reply = await runHook(id, phase.id, 'setup')
  if (phase && state === 'done' && phase.teardown.length)
    reply = await runHook(id, phase.id, 'teardown')
  if (!reply.ok) console.log(`[orchestrator] ${id}/${phase?.id}: ${reply.error}`)
  // A passed phase (the tester saved its browser first): checkpoint, after the teardown.
  if (phase && state === 'done' && reply.ok && payload.checkpoint === true) {
    passed.set(id, [
      ...(passed.get(id) ?? []),
      {
        id: phase.id,
        state: 'done',
        ...(payload.verdict ? { verdict: payload.verdict as PhaseResult['verdict'] } : {}),
        ...(Array.isArray(payload.expectations)
          ? { expectations: payload.expectations as PhaseResult['expectations'] }
          : {}),
      },
    ])
    const saved = await runHook(id, phase.id, 'checkpoint')
    live.push('checkpoint', { tester: id, phase: phase.id, ok: saved.ok, error: saved.error })
    // A checkpoint that failed costs a resume, not the run.
    if (!saved.ok) console.log(`[orchestrator] checkpoint ${id}/${phase.id}: ${saved.error}`)
  }
  return { ...reply, stop: budgetStop() }
}

server.listen(port, () => console.log(`[orchestrator] listening on ${port}`))
const credential: Credential = process.env.CLAUDE_CODE_OAUTH_TOKEN
  ? { kind: 'oauthToken', value: process.env.CLAUDE_CODE_OAUTH_TOKEN }
  : { kind: 'apiKey', value: process.env.ANTHROPIC_API_KEY ?? '' }
startAuthRelay(Number(process.env.RELAY_PORT ?? 4002), credential, (token) => {
  const who = whoIs(token)
  if (!who || who === 'admin') return 'unknown tester token'
  return budgetStop()
})

// Global deadline, from the start: the slowest tester's cap plus a margin to write its report.
function armDeadline(): void {
  const maxMinutes = Math.max(
    ...scenario.testers.map((t) => t.limits.maxMinutes ?? scenario.limits.maxMinutes),
  )
  setTimeout(() => finishRun('global deadline reached'), (maxMinutes + 5) * 60_000).unref()
}
if (started) armDeadline()
