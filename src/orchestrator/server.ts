import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { ResolvedScenario } from '../scenario.ts'
import { Bus } from './bus.ts'
import { startEgressProxy } from './egress-proxy.ts'
import { type TesterResult, writeSummary } from './summary.ts'

/**
 * Orchestrator: the event bus over HTTP, phase gating and the run summary.
 * It exits once every tester has reported `done` (or at the global deadline).
 *
 *   POST /events                 { name, from, data }        emit an event
 *   GET  /events                                            list events
 *   POST /wait                   { names, timeoutMs }       long-poll until all names emitted
 *   POST /testers/:id/phase      { phase, state, note? }    phase progress (for the summary)
 *   POST /testers/:id/done       TesterResult               tester finished
 */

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

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  for await (const chunk of req) raw += chunk
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function finishRun(reason: string): void {
  writeSummary({ runDir, scenario, startedAt, results, events: bus.events, phaseLog, reason })
  console.log(`[orchestrator] run finished (${reason}), summary written`)
  process.exit(0)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://orchestrator')
    const testerRoute = url.pathname.match(/^\/testers\/([a-z0-9-]+)\/(phase|done)$/)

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
      const result = await bus.wait(names.map(String), Number(timeoutMs ?? 600_000))
      return send(res, 200, result)
    }
    if (req.method === 'POST' && testerRoute) {
      const [, id = '', action] = testerRoute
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
      results.set(id, payload as TesterResult)
      bus.finish(id)
      console.log(`[orchestrator] tester ${id} done: ${String(payload.status)}`)
      send(res, 200, { ok: true })
      if (scenario.testers.every((t) => results.has(t.id))) finishRun('all testers done')
      return
    }
    send(res, 404, { error: 'not found' })
  } catch (error) {
    send(res, 500, { error: String(error) })
  }
})

server.listen(port, () => console.log(`[orchestrator] listening on ${port}`))
startEgressProxy(Number(process.env.PROXY_PORT ?? 4001), [
  'api.anthropic.com',
  ...scenario.target.egressHosts,
])

// Global deadline: the slowest tester's cap plus a margin to write its report.
const maxMinutes = Math.max(
  ...scenario.testers.map((t) => t.limits.maxMinutes ?? scenario.limits.maxMinutes),
)
setTimeout(() => finishRun('global deadline reached'), (maxMinutes + 5) * 60_000).unref()
