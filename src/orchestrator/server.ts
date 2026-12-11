import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { type ResolvedScenario, testerEmail } from '../scenario.ts'
import { Mailbox } from '../tester/mail.ts'
import { type Credential, startAuthRelay } from './auth-relay.ts'
import { Bus, type WantedEvent } from './bus.ts'
import { type TesterResult, writeSummary } from './summary.ts'

/**
 * Orchestrator: the event bus over HTTP, phase gating, the run budget and the run summary.
 * It exits once every tester has reported `done` (or at the global deadline).
 *
 * Every route but /health needs `Authorization: Bearer <token>`: a tester's own token (it can
 * only speak for itself) or the CLI's admin token.
 *
 *   tester  POST /events                 { name, key?, data }    emit one of its own events
 *   tester  GET  /events                                          list events
 *   tester  POST /wait                   { wanted, timeoutMs }   long-poll (25 s max per call)
 *   tester  GET  /mail?limit= | /mail/:id                        its own inbox (Mailpit is locked)
 *   tester  POST /mail/send              { to, subject, text }   mail another tester
 *   tester  POST /testers/:id/phase      { phase, state, ... }   progress; runs setup / teardown
 *   tester  POST /testers/:id/cost       { costUsd }             spend so far (run budget)
 *   tester  POST /testers/:id/done       TesterResult            tester finished
 *   admin   POST /testers/:id/exited                             container stopped
 *   admin   GET  /hooks/next | POST /hooks/:id                   the CLI runs setup / teardown
 *
 * Port 4002 is the authenticating relay to the Anthropic API (see auth-relay.ts).
 */

/** Node's fetch gives up after 300 s without response headers: answer well before that. */
export const LONG_POLL_MS = 25_000
const MAX_BODY = 64 * 1024

const runDir = process.env.RUN_DIR ?? '/run-out'
const port = Number(process.env.PORT ?? 4000)
const scenario = JSON.parse(readFileSync(join(runDir, 'scenario.json'), 'utf8')) as ResolvedScenario

const emitters = new Map<string, string[]>()
for (const t of scenario.testers)
  for (const p of t.phases)
    for (const e of p.emits) emitters.set(e, [...(emitters.get(e) ?? []), t.id])

const bus = new Bus(emitters)
const startedAt = new Date()
const results = new Map<string, TesterResult>()
/** Latest spend reported by each tester (results override it once they arrive). */
const spent = new Map<string, number>()
const mailpitUrl = process.env.MAILPIT_URL ?? 'http://mailpit:8025'
const mailpitAuth = process.env.AIT_MAILPIT_AUTH ?? ''

const tokens = Object.entries(JSON.parse(process.env.AIT_TOKENS || '{}') as Record<string, string>)
const adminToken = process.env.AIT_ADMIN_TOKEN ?? ''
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
type Hook = { id: number; tester: string; phase: string; kind: 'setup' | 'teardown' }
const hookQueue: Hook[] = []
const hookPollers: ((hook: Hook) => void)[] = []
const hookResults = new Map<number, (r: { ok: boolean; error?: string }) => void>()
let hookIds = 0
/** Below Node fetch's 300 s header timeout on the tester side. */
const HOOK_TIMEOUT_MS = 280_000

function runHook(
  tester: string,
  phase: string,
  kind: Hook['kind'],
): Promise<{ ok: boolean; error?: string }> {
  const hook = { id: ++hookIds, tester, phase, kind }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      hookResults.delete(hook.id)
      resolve({ ok: false, error: `${kind} did not finish in time (is the CLI running?)` })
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
const phaseLog: { tester: string; phase: string; state: string; note?: string; at: string }[] = []

/** JSON only (a cross-origin `text/plain` form post from a page is refused), 64 KB max. */
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw new HttpError(415, 'content-type must be application/json')
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > MAX_BODY) throw new HttpError(413, 'body too large')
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
  console.log(`[orchestrator] tester ${id} done: ${result.status}`)
  if (scenario.testers.every((t) => results.has(t.id))) finishRun('all testers done')
}

function finishRun(reason: string): void {
  writeSummary({ runDir, scenario, startedAt, results, events: bus.events, phaseLog, reason })
  console.log(`[orchestrator] run finished (${reason}), summary written`)
  process.exit(0)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://orchestrator')
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true })
    const caller = bearer(req)
    if (!caller) return send(res, 401, { error: 'missing or unknown token' })
    const admin = caller === 'admin'
    const me = scenario.testers.find((t) => t.id === caller)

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

    const testerRoute = url.pathname.match(/^\/testers\/([a-z0-9-]+)\/(phase|cost|done|exited)$/)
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
      const payload = await body(req)
      if (action === 'cost') {
        spent.set(id, Math.max(Number(payload.costUsd) || 0, spent.get(id) ?? 0))
        const stop = budgetStop()
        if (stop) console.log(`[orchestrator] ${stop} ($${totalSpent().toFixed(2)} spent)`)
        return send(res, 200, { ok: true, stop })
      }
      if (action === 'phase') return send(res, 200, await phaseProgress(id, payload))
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
      return send(res, 201, bus.emit(name, me.id, data ?? null, key ? String(key) : undefined))
    }
    const mailbox = new Mailbox(mailpitUrl, testerEmail(me), mailpitAuth)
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

// Global deadline: the slowest tester's cap plus a margin to write its report.
const maxMinutes = Math.max(
  ...scenario.testers.map((t) => t.limits.maxMinutes ?? scenario.limits.maxMinutes),
)
setTimeout(() => finishRun('global deadline reached'), (maxMinutes + 5) * 60_000).unref()
