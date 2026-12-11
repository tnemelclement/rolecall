import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Playwright MCP `--init-page` hook: the page's console and network over CDP (Runtime, Log,
 * Network), one raw JSON line per entry in $ROLECALL_DEVLOG_DIR/raw.jsonl. That file stays in
 * the container's /tmp: the tester process (devlog.ts) masks every line before it reaches the
 * run folder or the dashboard. It runs inside the MCP process, which holds no token.
 */

type Cdp = {
  on(event: string, fn: (params: never) => void): void
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}
type Page = { url(): string; context(): { newCDPSession(page: Page): Promise<Cdp> } }

type CallFrame = { functionName: string; url: string; lineNumber: number; columnNumber: number }
type StackTrace = { callFrames: CallFrame[] }
type RemoteObject = {
  type: string
  value?: unknown
  description?: string
  unserializableValue?: string
}
type Request = { url: string; method: string; headers: Record<string, string>; postData?: string }
type Response = {
  url: string
  status: number
  statusText: string
  headers: Record<string, string>
  mimeType: string
  protocol?: string
}

const MAX_TEXT = 4000

const frames = (s?: StackTrace) =>
  (s?.callFrames ?? [])
    .slice(0, 10)
    .map(
      (f) =>
        `at ${f.functionName || '<anonymous>'} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`,
    )
    .join('\n')

const show = (a: RemoteObject) =>
  a.type === 'string'
    ? String(a.value)
    : (a.unserializableValue ??
      a.description ??
      (a.value === undefined ? a.type : JSON.stringify(a.value)))

export default async ({ page }: { page: Page }): Promise<void> => {
  const dir = process.env.ROLECALL_DEVLOG_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'raw.jsonl')
  // 0: never keep bodies; n: keep the first n bytes of error responses (and their request body).
  const bodyBytes = Number(process.env.ROLECALL_ERROR_BODIES ?? 0)
  const write = (entry: Record<string, unknown>) => {
    try {
      appendFileSync(file, `${JSON.stringify({ at: Date.now(), page: page.url(), ...entry })}\n`)
    } catch {}
  }
  const cdp = await page.context().newCDPSession(page)

  cdp.on(
    'Runtime.consoleAPICalled',
    (e: { type: string; args: RemoteObject[]; stackTrace?: StackTrace }) => {
      const level = { log: 'log', info: 'info', warning: 'warn', error: 'error', assert: 'error' }[
        e.type
      ]
      if (!level) return
      write({
        kind: 'console',
        level,
        text: e.args.map(show).join(' ').slice(0, MAX_TEXT),
        url: e.stackTrace?.callFrames[0]?.url,
        stack: level === 'error' ? frames(e.stackTrace) : undefined,
      })
    },
  )
  cdp.on(
    'Runtime.exceptionThrown',
    (e: {
      exceptionDetails: {
        text: string
        url?: string
        exception?: RemoteObject
        stackTrace?: StackTrace
      }
    }) => {
      const d = e.exceptionDetails
      write({
        kind: /in promise/i.test(d.text) ? 'rejection' : 'exception',
        level: 'error',
        text: `${d.text} ${d.exception?.description?.split('\n')[0] ?? ''}`
          .trim()
          .slice(0, MAX_TEXT),
        url: d.url,
        stack:
          frames(d.stackTrace) || d.exception?.description?.split('\n').slice(1, 11).join('\n'),
      })
    },
  )
  // Browser-side messages (CSP, mixed content, deprecations); network ones duplicate Network.*.
  cdp.on(
    'Log.entryAdded',
    (e: { entry: { source: string; level: string; text: string; url?: string } }) => {
      if (e.entry.source === 'network' || !['error', 'warning'].includes(e.entry.level)) return
      write({
        kind: 'browser',
        level: e.entry.level === 'warning' ? 'warn' : 'error',
        text: e.entry.text.slice(0, MAX_TEXT),
        url: e.entry.url,
      })
    },
  )

  // --- Network: one line per request, written when it ends (finished, failed or redirected).
  type Pending = {
    request: Request
    type?: string
    start: number
    wallTime: number
    response?: Response
  }
  const pending = new Map<string, Pending>()
  const end = (id: string, p: Pending, extra: Record<string, unknown>, endTs: number) => {
    pending.delete(id)
    write({
      kind: 'network',
      startedAt: Math.round(p.wallTime * 1000),
      method: p.request.method,
      url: p.request.url,
      type: p.type,
      ms: Math.max(0, Math.round((endTs - p.start) * 1000)),
      requestHeaders: p.request.headers,
      ...(p.response
        ? {
            status: p.response.status,
            statusText: p.response.statusText,
            mimeType: p.response.mimeType,
            protocol: p.response.protocol,
            responseHeaders: p.response.headers,
          }
        : {}),
      ...extra,
    })
  }
  cdp.on(
    'Network.requestWillBeSent',
    (e: {
      requestId: string
      request: Request
      type?: string
      timestamp: number
      wallTime: number
      redirectResponse?: Response
    }) => {
      if (/^(data|blob):/.test(e.request.url)) return
      const before = pending.get(e.requestId)
      if (before && e.redirectResponse)
        end(e.requestId, { ...before, response: e.redirectResponse }, { size: 0 }, e.timestamp)
      pending.set(e.requestId, {
        request: e.request,
        type: e.type,
        start: e.timestamp,
        wallTime: e.wallTime,
      })
    },
  )
  cdp.on('Network.responseReceived', (e: { requestId: string; response: Response }) => {
    const p = pending.get(e.requestId)
    if (p) p.response = e.response
  })
  cdp.on(
    'Network.loadingFinished',
    async (e: { requestId: string; timestamp: number; encodedDataLength: number }) => {
      const p = pending.get(e.requestId)
      if (!p) return
      const extra: Record<string, unknown> = { size: Math.round(e.encodedDataLength) }
      if (bodyBytes > 0 && (p.response?.status ?? 0) >= 400) {
        pending.delete(e.requestId)
        const body = (await cdp
          .send('Network.getResponseBody', { requestId: e.requestId })
          .catch(() => undefined)) as { body: string; base64Encoded: boolean } | undefined
        if (body && !body.base64Encoded) extra.responseBody = body.body.slice(0, bodyBytes)
        if (p.request.postData) extra.requestBody = p.request.postData.slice(0, bodyBytes)
      }
      end(e.requestId, p, extra, e.timestamp)
    },
  )
  cdp.on(
    'Network.loadingFailed',
    (e: {
      requestId: string
      timestamp: number
      errorText: string
      canceled?: boolean
      blockedReason?: string
      corsErrorStatus?: { corsError: string }
    }) => {
      const p = pending.get(e.requestId)
      if (!p) return
      const error = [
        e.errorText,
        e.blockedReason && `blocked: ${e.blockedReason}`,
        e.corsErrorStatus && `CORS: ${e.corsErrorStatus.corsError}`,
      ]
        .filter(Boolean)
        .join(', ')
      end(e.requestId, p, { size: 0, error, canceled: e.canceled || undefined }, e.timestamp)
    },
  )
  await Promise.all([
    cdp.send('Runtime.enable'),
    cdp.send('Log.enable'),
    cdp.send('Network.enable'),
  ])
}
