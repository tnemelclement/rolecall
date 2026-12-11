import { timingSafeEqual } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { checkpointBefore, listCheckpoints } from '../checkpoint.ts'
import type { DashEvent, Live } from '../orchestrator/live.ts'

/**
 * The dashboard: one static page (index.html) and its JSON / SSE routes. Served by the
 * orchestrator during a run (live) and by `pnpm ai-testers dashboard` for the history. Every
 * route needs the admin token, as `?token=` (the page and EventSource) or a Bearer header.
 *
 *   GET  /?token=                         the page
 *   GET  /dash/stream                     live events (SSE)            live only
 *   GET  /dash/frame/:tester              latest browser frame (JPEG)  live only
 *   GET  /dash/mail/:tester/:id           one email of a tester        live only
 *   POST /dash/start                      start a paused run (Bearer)  live only
 *   POST /dash/stop                       stop the run (Bearer only)   live only
 *   GET  /dash/runs                       runs in runs/
 *   GET  /dash/runs/:run/events           a run's events, for the replay
 *   GET  /dash/runs/:run/file/<path>      a saved frame or screenshot of a run
 *   GET  /dash/runs/:run/checkpoints      its checkpoints, and the phases a resume can start at
 *   POST /dash/runs/:run/resume           { from, only } resume a finished run (Bearer)  history only
 */

export type DashboardContext = {
  token: string
  /** The runs/ folder (history). */
  runsDir: string
  /** Starts `ai-testers resume` in the background (history only); returns its log file. */
  resume?(run: string, from: string, only: boolean): string
  live?: {
    runId: string
    live: Live
    readMail(tester: string, id: string): Promise<unknown>
    /** Releases the testers of a run started with run.startPaused. */
    start?(): void
    stop(): void
  }
}

const page = readFileSync(join(import.meta.dirname, 'index.html'))

export const isDashboardPath = (path: string) => path === '/' || path.startsWith('/dash/')

const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

const json = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

const RUN_ID = /^[0-9T-]+$/

type RunResume = { target: string; only: boolean }
type RunJson = {
  scenario?: string
  startedAt?: string
  endedAt?: string
  reason?: string
  resumedFrom?: { run: string; checkpoint: string } & RunResume
  results?: Record<string, { costUsd?: number; status?: string; phases?: { verdict?: string }[] }>
  events?: { name: string; from: string; key?: string; at: string }[]
  phases?: { tester: string; phase: string; state: string; note?: string; at: string }[]
}

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

export function listRuns(runsDir: string, liveId?: string) {
  if (!existsSync(runsDir)) return []
  return readdirSync(runsDir)
    .filter((id) => RUN_ID.test(id) && existsSync(join(runsDir, id, 'scenario.json')))
    .sort()
    .reverse()
    .map((id) => {
      const run = readJson<RunJson>(join(runsDir, id, 'run.json'))
      const scenario = readJson<{ name: string }>(join(runsDir, id, 'scenario.json'))
      const results = Object.values(run?.results ?? {})
      // A resumed run says so in run.json, or before it ends in resume/resume.json.
      const resumeFile = readJson<{ from: { run: string; checkpoint: string } } & RunResume>(
        join(runsDir, id, 'resume', 'resume.json'),
      )
      return {
        id,
        scenario: scenario?.name ?? '?',
        live: id === liveId,
        finished: Boolean(run),
        reason: run?.reason,
        costUsd: results.reduce((s, r) => s + (r.costUsd ?? 0), 0),
        failed: results.some(
          (r) =>
            r.status === 'failed' || r.phases?.some((p) => p.verdict && p.verdict !== 'passed'),
        ),
        replay: existsSync(join(runsDir, id, 'live.jsonl')),
        resumedFrom:
          run?.resumedFrom ??
          (resumeFile && { ...resumeFile.from, target: resumeFile.target, only: resumeFile.only }),
        checkpoints: listCheckpoints(join(runsDir, id)).length,
      }
    })
}

/** A run's events: live.jsonl, or for older runs a minimal timeline rebuilt from run.json. */
export function runEvents(runDir: string): DashEvent[] {
  const file = join(runDir, 'live.jsonl')
  if (existsSync(file))
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as DashEvent]
        } catch {
          return []
        }
      })
  const run = readJson<RunJson>(join(runDir, 'run.json'))
  const scenario = readJson<Record<string, unknown>>(join(runDir, 'scenario.json'))
  if (!scenario) return []
  const t0 = Date.parse(run?.startedAt ?? '') || statSync(join(runDir, 'scenario.json')).mtimeMs
  const at = (iso: string) => Date.parse(iso) || t0
  const events: DashEvent[] = [
    { at: t0, type: 'run', scenario },
    ...(run?.phases ?? []).map((p) => ({ ...p, at: at(p.at), type: 'phase' })),
    ...(run?.events ?? []).map((e) => ({ at: at(e.at), type: 'bus', event: e })),
    ...Object.entries(run?.results ?? {}).map(([tester, result]) => ({
      at: at(run?.endedAt ?? ''),
      type: 'done',
      tester,
      result,
    })),
    ...(run ? [{ at: at(run.endedAt ?? ''), type: 'end', reason: run.reason }] : []),
  ]
  return events.sort((a, b) => a.at - b.at)
}

const FILE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  md: 'text/plain; charset=utf-8',
}

/** Handles a dashboard route. The caller only sends paths for which isDashboardPath is true. */
export async function handleDashboard(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: DashboardContext,
): Promise<void> {
  const header = req.headers.authorization?.replace(/^Bearer\s+/i, '')
  const presented = header ?? url.searchParams.get('token') ?? ''
  if (!ctx.token || !same(presented, ctx.token)) {
    res.writeHead(401, { 'content-type': 'text/plain' })
    res.end('Missing or wrong token: open the URL the CLI printed.')
    return
  }
  const path = url.pathname
  const live = ctx.live

  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      // Everything is inline or same-origin: agent text can never load or run anything.
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })
    res.end(page)
    return
  }
  if (req.method === 'GET' && path === '/dash/runs')
    return json(res, 200, { live: live?.runId ?? null, runs: listRuns(ctx.runsDir, live?.runId) })

  const resumeRoute = path.match(/^\/dash\/runs\/([^/]+)\/(checkpoints|resume)$/)
  if (resumeRoute) {
    const [, id = '', what] = resumeRoute
    const runDir = join(ctx.runsDir, id)
    if (!RUN_ID.test(id) || !existsSync(join(runDir, 'scenario.json')))
      return json(res, 404, { error: 'unknown run' })
    const scenario = readJson<{ testers: { id: string; phases: { id: string }[] }[] }>(
      join(runDir, 'scenario.json'),
    )
    const list = listCheckpoints(runDir)
    // Phases a resume can start at: a checkpoint exists before them.
    const resumable = (scenario?.testers ?? []).flatMap((t) =>
      t.phases.filter((p) => checkpointBefore(list, t.id, p.id)).map((p) => `${t.id}/${p.id}`),
    )
    if (req.method === 'GET' && what === 'checkpoints')
      return json(res, 200, {
        canResume: Boolean(ctx.resume) && existsSync(join(runDir, 'run.json')),
        resumable,
        checkpoints: list.map((c) => ({
          name: c.name,
          at: c.at,
          app: c.app,
          costUsd: c.cost.totalUsd,
        })),
      })
    // Bearer only (no cross-site form), a finished run, a phase that has a checkpoint.
    if (req.method === 'POST' && what === 'resume' && header && ctx.resume) {
      if (!existsSync(join(runDir, 'run.json')))
        return json(res, 409, { error: 'the run is not finished' })
      let body: { from?: unknown; only?: unknown } = {}
      try {
        let raw = ''
        for await (const chunk of req) raw += chunk
        body = JSON.parse(raw || '{}')
      } catch {
        return json(res, 400, { error: 'JSON body expected' })
      }
      const from = String(body.from ?? '')
      if (!resumable.includes(from)) return json(res, 400, { error: `cannot resume at ${from}` })
      return json(res, 202, { ok: true, log: ctx.resume(id, from, body.only === true) })
    }
    return json(res, 404, { error: 'not found' })
  }

  const runRoute = path.match(/^\/dash\/runs\/([^/]+)\/(events|file\/(.+))$/)
  if (req.method === 'GET' && runRoute) {
    const [, id = '', what, file = ''] = runRoute
    if (!RUN_ID.test(id)) return json(res, 404, { error: 'unknown run' })
    const runDir = join(ctx.runsDir, id)
    if (what === 'events') {
      if (!existsSync(runDir)) return json(res, 404, { error: 'unknown run' })
      return json(res, 200, runEvents(runDir))
    }
    const full = resolve(runDir, decodeURIComponent(file))
    const type = FILE_TYPES[full.split('.').pop()?.toLowerCase() ?? '']
    if (!type || !full.startsWith(`${runDir}/`) || !existsSync(full))
      return json(res, 404, { error: 'not found' })
    res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=3600' })
    res.end(readFileSync(full))
    return
  }

  if (!live) return json(res, 404, { error: 'no run in progress' })
  if (req.method === 'GET' && path === '/dash/stream') return live.live.subscribe(res)
  const frame = path.match(/^\/dash\/frame\/([a-z0-9-]+)$/)
  if (req.method === 'GET' && frame) {
    const jpeg = live.live.latestFrame(frame[1] ?? '')
    if (!jpeg) return json(res, 404, { error: 'no frame yet' })
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' })
    res.end(jpeg)
    return
  }
  const mail = path.match(/^\/dash\/mail\/([a-z0-9-]+)\/([^/]+)$/)
  if (req.method === 'GET' && mail)
    return json(res, 200, await live.readMail(mail[1] ?? '', decodeURIComponent(mail[2] ?? '')))
  // Bearer only: a cross-site form cannot set the header, so it cannot stop the run.
  if (req.method === 'POST' && path === '/dash/start' && header) {
    live.start?.()
    return json(res, 200, { ok: true })
  }
  if (req.method === 'POST' && path === '/dash/stop' && header) {
    json(res, 200, { ok: true })
    live.stop()
    return
  }
  json(res, 404, { error: 'not found' })
}
