import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'

/**
 * What the dashboard shows, as a stream of events. Every event is pushed to the open pages
 * (server-sent events) and appended to `live.jsonl` in the run folder, so a finished run can be
 * replayed from the same events. Browser frames stay in memory (the latest per tester) and one
 * every few seconds is saved to `<tester>/frames/` for the replay.
 */

export type DashEvent = { at: number; type: string; [key: string]: unknown }

/** Seconds between two frames saved to disk for the replay, per tester. */
const SAVE_EVERY_MS = 2000

export class Live {
  readonly events: DashEvent[] = []
  private readonly clients = new Set<ServerResponse>()
  private readonly frames = new Map<string, { jpeg: Buffer; seq: number }>()
  private readonly saved = new Map<string, number>()
  private readonly runDir: string
  private readonly startedAt: number

  constructor(runDir: string, startedAt: number) {
    this.runDir = runDir
    this.startedAt = startedAt
  }

  push(type: string, data: Record<string, unknown> = {}, persist = true): DashEvent {
    const event: DashEvent = { at: Date.now(), type, ...data }
    const line = JSON.stringify(event)
    if (persist) {
      this.events.push(event)
      try {
        appendFileSync(join(this.runDir, 'live.jsonl'), `${line}\n`)
      } catch {}
    }
    for (const res of this.clients) res.write(`data: ${line}\n\n`)
    return event
  }

  /** Sends what happened so far, then every new event, until the page closes. */
  subscribe(res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    for (const e of this.events) res.write(`data: ${JSON.stringify(e)}\n\n`)
    for (const [tester, f] of this.frames)
      res.write(
        `data: ${JSON.stringify({ at: Date.now(), type: 'frame', tester, seq: f.seq })}\n\n`,
      )
    this.clients.add(res)
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
    res.on('close', () => {
      clearInterval(ping)
      this.clients.delete(res)
    })
  }

  frame(tester: string, url: string, jpeg: Buffer): void {
    const seq = (this.frames.get(tester)?.seq ?? 0) + 1
    this.frames.set(tester, { jpeg, seq })
    const now = Date.now()
    let file: string | undefined
    if (now - (this.saved.get(tester) ?? 0) >= SAVE_EVERY_MS) {
      this.saved.set(tester, now)
      file = `${tester}/frames/${String(now - this.startedAt).padStart(8, '0')}.jpg`
      try {
        mkdirSync(join(this.runDir, tester, 'frames'), { recursive: true })
        writeFileSync(join(this.runDir, file), jpeg)
      } catch {
        file = undefined
      }
    }
    // Only the saved frames go to live.jsonl: the replay can show those.
    this.push('frame', { tester, url, seq, ...(file ? { file } : {}) }, Boolean(file))
  }

  latestFrame(tester: string): Buffer | undefined {
    return this.frames.get(tester)?.jpeg
  }

  close(): void {
    for (const res of this.clients) res.end()
  }
}

/**
 * Dashboard events from a tester's devlog batch (already masked by the tester): known fields
 * only, strings cut short, so the page and live.jsonl get nothing else.
 */
export function devlogEvents(tester: string, payload: Record<string, unknown>) {
  const str = (v: unknown, n: number) => (v === undefined ? undefined : String(v).slice(0, n))
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : undefined)
  const list = (v: unknown) =>
    Array.isArray(v) ? (v as Record<string, unknown>[]).slice(0, 200) : []
  return [
    ...list(payload.console).map((e) => ({
      type: 'console',
      tester,
      level: ['log', 'info', 'warn', 'error'].includes(String(e.level)) ? String(e.level) : 'log',
      kind: str(e.kind, 20),
      text: str(e.text, 600) ?? '',
      page: str(e.page, 300),
      stack: str(e.stack, 600),
    })),
    ...list(payload.network).map((e) => ({
      type: 'net',
      tester,
      method: str(e.method, 10),
      url: str(e.url, 400) ?? '',
      status: num(e.status),
      rtype: str(e.type, 20),
      ms: num(e.ms),
      size: num(e.size),
      error: str(e.error, 200),
      failed: e.failed === true,
    })),
  ]
}
