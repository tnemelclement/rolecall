import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { ResolvedScenario } from '../scenario.ts'
import { type Credential, startAuthRelay } from './auth-relay.ts'
import { Bus } from './bus.ts'
import { type TesterResult, writeSummary } from './summary.ts'

/**
 * Orchestrator: the event bus over HTTP, phase gating and the run summary.
 * It exits once every tester has reported `done` (or at the global deadline).
 *
 *   POST /events                 { name, from, data }        emit an event
 *   GET  /events                                            list events
 *   POST /wait                   { names, timeoutMs }       long-poll (25 s max per call)
 *   POST /testers/:id/phase      { phase, state, note? }    phase progress (for the summary)
 *   POST /testers/:id/done       TesterResult               tester finished
 *   POST /testers/:id/exited                                container stopped (sent by the CLI)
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
    const testerRoute = url.pathname.match(/^\/testers\/([a-z0-9-]+)\/(phase|done|exited)$/)

    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true })
    if (req.method === 'GET' && url.pathname === '/events') return send(res, 200, bus.events)
    if (req.method === 'POST' && url.pathname === '/events') {
      const { name, from, data } = await body(req)
      if (typeof name !== 'string' || typeof from !== 'string')
        return send(res, 400, { error: 'name and from are required' })
      console.log(`[orchestrator] event ${name} from ${from}`)
      return send(res, 201, bus.emit(name, from, data ?? null))
    }
    if (req.method === 'POST' && url.pathname === '/wait') {
      const { names, timeoutMs } = await body(req)
      if (!Array.isArray(names)) return send(res, 400, { error: 'names must be an array' })
      const wait = Math.min(Number(timeoutMs ?? LONG_POLL_MS), LONG_POLL_MS)
      const result = await bus.wait(names.map(String), wait)
      return send(res, 200, result)
    }
    if (req.method === 'POST' && testerRoute) {
      const [, id = '', action] = testerRoute
      if (!scenario.testers.some((t) => t.id === id))
        return send(res, 404, { error: 'unknown tester' })
      if (action === 'exited') {
        // The container stopped: if it never reported, record it so nobody waits for it.
        if (!results.has(id))
          recordResult(id, {
            status: 'failed',
            costUsd: 0,
            turns: 0,
            durationMs: Date.now() - startedAt.getTime(),
            phases: [],
            error: 'container exited without a report',
          })
        return send(res, 200, { ok: true })
      }
      const payload = await body(req)
      if (action === 'phase') {
        const entry = {
          tester: id,
          ...(payload as { phase: string; state: string; note?: string }),
        }
        phaseLog.push({ ...entry, at: new Date().toISOString() })
        if (entry.state === 'done' || entry.state === 'skipped') {
          const phase = scenario.testers
            .find((t) => t.id === id)
            ?.phases.find((p) => p.id === entry.phase)
          bus.close(id, phase?.emits ?? [])
        }
        console.log(`[orchestrator] ${id}/${entry.phase}: ${entry.state}`)
        return send(res, 200, { ok: true })
      }
      send(res, 200, { ok: true })
      recordResult(id, payload as TesterResult)
      return
    }
    send(res, 404, { error: 'not found' })
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message })
    send(res, 500, { error: String(error) })
  }
})

server.listen(port, () => console.log(`[orchestrator] listening on ${port}`))
const credential: Credential = process.env.CLAUDE_CODE_OAUTH_TOKEN
  ? { kind: 'oauthToken', value: process.env.CLAUDE_CODE_OAUTH_TOKEN }
  : { kind: 'apiKey', value: process.env.ANTHROPIC_API_KEY ?? '' }
startAuthRelay(4002, credential)

// Global deadline: the slowest tester's cap plus a margin to write its report.
const maxMinutes = Math.max(
  ...scenario.testers.map((t) => t.limits.maxMinutes ?? scenario.limits.maxMinutes),
)
setTimeout(() => finishRun('global deadline reached'), (maxMinutes + 5) * 60_000).unref()
