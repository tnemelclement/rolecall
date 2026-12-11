import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { redact } from './feed.ts'

/**
 * The browser's console and network, as captured by devtools.ts (raw, in the container's /tmp),
 * masked here before anything is written to the run folder or sent to the dashboard:
 *
 *   console.jsonl   console.*, uncaught exceptions, unhandled rejections, browser errors
 *   network.jsonl   one line per request: method, URL, status, type, duration, size, error
 *   network.har     the same requests as HAR 1.2, for the DevTools (written at the end)
 *
 * Masked: Authorization, Cookie, Set-Cookie and token-like headers; query parameters, JSON keys
 * and form fields that look like passwords, tokens or codes; and every known secret value (the
 * tester's credentials, the one-time codes it read), wherever it appears.
 */

export type ConsoleEntry = {
  at: number
  /** ms since the tester started. */
  t: number
  kind: 'console' | 'exception' | 'rejection' | 'browser'
  level: 'log' | 'info' | 'warn' | 'error'
  text: string
  page: string
  url?: string
  stack?: string
}

export type NetEntry = {
  at: number
  t: number
  startedAt: number
  method: string
  url: string
  status?: number
  statusText?: string
  type?: string
  mimeType?: string
  protocol?: string
  ms: number
  size: number
  error?: string
  failed: boolean
  requestHeaders: Record<string, string>
  responseHeaders?: Record<string, string>
  requestBody?: string
  responseBody?: string
}

export type DevEntry = ({ source: 'console' } & ConsoleEntry) | ({ source: 'network' } & NetEntry)

/** What the dashboard gets: short, no headers, no bodies. */
export type LeanConsole = Pick<ConsoleEntry, 'at' | 'kind' | 'level' | 'text' | 'page'> & {
  stack?: string
}
export type LeanNet = Pick<
  NetEntry,
  'at' | 'method' | 'url' | 'status' | 'type' | 'ms' | 'size' | 'error' | 'failed'
>

export const MASK = '<redacted>'
const SENSITIVE_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$|token|secret|session|csrf|xsrf|api-?key|auth/i
const SENSITIVE_KEY =
  /pass(word|wd|code)?$|^pwd$|secret|token|otp|^code$|_code$|auth|session|api[-_]?key|signature|^sig$|credential|cookie|^key$/i

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** A secret as it can appear in a URL, a form body or a JSON string. */
const variants = (secrets: string[]) =>
  [
    ...new Set(
      secrets
        .filter((s) => s.length >= 4)
        .flatMap((s) => [
          s,
          encodeURIComponent(s),
          encodeURIComponent(s).replaceAll('%20', '+'),
          JSON.stringify(s).slice(1, -1),
        ]),
    ),
  ].sort((a, b) => b.length - a.length)

/** Known secret values, then `password=…`, `"token": "…"` and bearer tokens in free text. */
export function maskText(text: string, secrets: string[]): string {
  return redact(text, variants(secrets))
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`)
    .replace(
      /\b(pass(?:word|wd)?|pwd|secret|token|otp|api[_-]?key|access_token|refresh_token|id_token)(["']?\s*[:=]\s*["']?)([^\s"'&,;}<]+)/gi,
      `$1$2${MASK}`,
    )
}

/** Masks `key=value` pairs whose key looks sensitive (query strings, fragments, form bodies). */
function maskPairs(pairs: string): string {
  return pairs
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=')
      if (eq < 0) return pair
      let key = pair.slice(0, eq)
      try {
        key = decodeURIComponent(key.replaceAll('+', ' '))
      } catch {}
      return SENSITIVE_KEY.test(key) ? `${pair.slice(0, eq)}=${MASK}` : pair
    })
    .join('&')
}

export function maskUrl(raw: string, secrets: string[]): string {
  let url = raw
  const parsed = URL.parse(raw)
  if (parsed) {
    const user = parsed.username ? `${parsed.username}${parsed.password ? `:${MASK}` : ''}@` : ''
    const base = `${parsed.protocol}//${user}${parsed.host}${parsed.pathname}`
    const query = parsed.search ? `?${maskPairs(parsed.search.slice(1))}` : ''
    const hash = parsed.hash.includes('=') ? `#${maskPairs(parsed.hash.slice(1))}` : parsed.hash
    url = `${base}${query}${hash}`
  }
  return maskText(url, secrets)
}

export function maskHeaders(
  headers: Record<string, unknown> | undefined,
  secrets: string[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).map(([k, v]) => [
      k,
      SENSITIVE_HEADER.test(k) ? MASK : maskText(String(v), secrets),
    ]),
  )
}

const maskJson = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(maskJson)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v).map(([k, x]) => [k, SENSITIVE_KEY.test(k) ? MASK : maskJson(x)]),
        )
      : v

export function maskBody(body: string, secrets: string[]): string {
  let out = body
  try {
    out = JSON.stringify(maskJson(JSON.parse(body)))
  } catch {
    if (/^[^\s=&]+=[^\s]*$/.test(body.trim())) out = maskPairs(body.trim())
  }
  return maskText(out, secrets)
}

/** Chromium's error codes, in words. */
function explain(error: string): string {
  if (/NAME_NOT_RESOLVED|NAME_RESOLUTION/.test(error)) return `${error} (DNS)`
  if (/TUNNEL_CONNECTION_FAILED|PROXY/.test(error)) return `${error} (blocked by the egress proxy)`
  if (/BLOCKED_BY_CLIENT/.test(error)) return `${error} (blocked: origin not in allowedOrigins)`
  return error
}

export const isError = (e: DevEntry): boolean =>
  e.source === 'console' ? e.level === 'error' : e.failed

const mmss = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** One line for the agent, the bug report and report.md. */
export function errorLine(e: DevEntry): string {
  if (e.source === 'network')
    return `[${mmss(e.t)}] ${e.method} ${e.url} → ${e.error ? `failed: ${e.error}` : `${e.status} ${e.statusText ?? ''}`.trim()}${e.type ? ` (${e.type})` : ''}${e.responseBody ? `\n    body: ${clip(e.responseBody.replace(/\s+/g, ' '), 300)}` : ''}`
  const where = e.kind === 'console' ? `console.${e.level}` : e.kind
  const stack = e.stack?.split('\n').slice(0, 3).join(' | ')
  return `[${mmss(e.t)}] ${where} on ${e.page}: ${clip(e.text, 500)}${stack ? `\n    ${stack}` : ''}`
}

export class DevLog {
  private readonly outDir: string
  private readonly startedAt: number
  private readonly secrets: () => string[]
  private readonly skipHosts: string[]
  private readonly errors: DevEntry[] = []
  private queue: { console: LeanConsole[]; network: LeanNet[] } = { console: [], network: [] }
  private offset = 0

  constructor(opts: {
    outDir: string
    startedAt: number
    secrets: () => string[]
    skipHosts: string[]
  }) {
    this.outDir = opts.outDir
    this.startedAt = opts.startedAt
    this.secrets = opts.secrets
    this.skipHosts = opts.skipHosts
  }

  /** Masks one raw entry from devtools.ts, appends it to its file and queues it. */
  ingest(raw: Record<string, unknown>): DevEntry | undefined {
    const secrets = this.secrets()
    const at = Number(raw.at) || Date.now()
    const t = at - this.startedAt
    const page = maskUrl(String(raw.page ?? ''), secrets)
    if (raw.kind === 'network') {
      const url = String(raw.url ?? '')
      // Never the agent's own traffic (it does not go through the browser, but just in case).
      if (this.skipHosts.includes(URL.parse(url)?.hostname ?? '')) return undefined
      const error = raw.error ? explain(String(raw.error)) : undefined
      const status = raw.status === undefined ? undefined : Number(raw.status)
      const aborted = raw.canceled === true || /ERR_ABORTED/.test(error ?? '')
      const entry: DevEntry = {
        source: 'network',
        at,
        t,
        startedAt: Number(raw.startedAt) || at,
        method: String(raw.method ?? 'GET'),
        url: maskUrl(url, secrets),
        ...(status !== undefined ? { status, statusText: String(raw.statusText ?? '') } : {}),
        ...(raw.type ? { type: String(raw.type).toLowerCase() } : {}),
        ...(raw.mimeType ? { mimeType: String(raw.mimeType) } : {}),
        ...(raw.protocol ? { protocol: String(raw.protocol) } : {}),
        ms: Number(raw.ms) || 0,
        size: Number(raw.size) || 0,
        ...(error ? { error } : {}),
        failed: !aborted && (Boolean(error) || (status ?? 0) >= 400),
        requestHeaders: maskHeaders(raw.requestHeaders as Record<string, unknown>, secrets),
        ...(raw.responseHeaders
          ? {
              responseHeaders: maskHeaders(raw.responseHeaders as Record<string, unknown>, secrets),
            }
          : {}),
        ...(typeof raw.requestBody === 'string'
          ? { requestBody: maskBody(raw.requestBody, secrets) }
          : {}),
        ...(typeof raw.responseBody === 'string'
          ? { responseBody: maskBody(raw.responseBody, secrets) }
          : {}),
      }
      const { source: _, ...line } = entry
      appendFileSync(join(this.outDir, 'network.jsonl'), `${JSON.stringify(line)}\n`)
      this.queue.network.push({
        at,
        method: entry.method,
        url: clip(entry.url, 400),
        status: entry.status,
        type: entry.type,
        ms: entry.ms,
        size: entry.size,
        error: entry.error,
        failed: entry.failed,
      })
      return this.keep(entry)
    }
    const level = ['log', 'info', 'warn', 'error'].includes(String(raw.level))
      ? (raw.level as ConsoleEntry['level'])
      : 'log'
    const kind = ['console', 'exception', 'rejection', 'browser'].includes(String(raw.kind))
      ? (raw.kind as ConsoleEntry['kind'])
      : 'console'
    const entry: DevEntry = {
      source: 'console',
      at,
      t,
      kind,
      level,
      text: maskText(String(raw.text ?? ''), secrets),
      page,
      ...(raw.url ? { url: maskUrl(String(raw.url), secrets) } : {}),
      ...(raw.stack ? { stack: maskText(String(raw.stack), secrets) } : {}),
    }
    const { source: _, ...line } = entry
    appendFileSync(join(this.outDir, 'console.jsonl'), `${JSON.stringify(line)}\n`)
    this.queue.console.push({
      at,
      kind,
      level,
      text: clip(entry.text, 600),
      page: clip(page, 300),
      ...(entry.stack ? { stack: clip(entry.stack.split('\n').slice(0, 3).join('\n'), 600) } : {}),
    })
    return this.keep(entry)
  }

  private keep(entry: DevEntry): DevEntry {
    if (isError(entry)) {
      this.errors.push(entry)
      if (this.errors.length > 500) this.errors.splice(0, 100)
    }
    return entry
  }

  /** Reads what devtools.ts appended to `rawFile` since the last call. */
  pump(rawFile: string): void {
    if (!existsSync(rawFile)) return
    const size = statSync(rawFile).size
    if (size <= this.offset) return
    const fd = openSync(rawFile, 'r')
    const buf = Buffer.alloc(size - this.offset)
    try {
      readSync(fd, buf, 0, buf.length, this.offset)
    } finally {
      closeSync(fd)
    }
    // Only whole lines: the hook may be writing the next one.
    const end = buf.lastIndexOf(10)
    if (end < 0) return
    this.offset += end + 1
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line) continue
      try {
        this.ingest(JSON.parse(line))
      } catch {}
    }
  }

  /** The entries queued for the dashboard since the last call, at most 200 of each. */
  drain(): { console: LeanConsole[]; network: LeanNet[] } {
    const out = { console: this.queue.console.slice(-200), network: this.queue.network.slice(-200) }
    this.queue = { console: [], network: [] }
    return out
  }

  /** Errors of the last `sinceMs` (all when unset), newest last. */
  recentErrors(sinceMs?: number, limit = 20): DevEntry[] {
    const from = sinceMs === undefined ? 0 : Date.now() - sinceMs
    return this.errors.filter((e) => e.at >= from).slice(-limit)
  }

  /** Ends the run: network.har from network.jsonl, and the report section. */
  finish(creator: string): string {
    const network = readJsonl<NetEntry>(join(this.outDir, 'network.jsonl'))
    if (network.length)
      writeFileSync(
        join(this.outDir, 'network.har'),
        JSON.stringify(toHar(network, creator), null, 1),
      )
    return errorsSection(
      readJsonl<ConsoleEntry>(join(this.outDir, 'console.jsonl')).map(
        (e) => ({ source: 'console', ...e }) as DevEntry,
      ),
      network.map((e) => ({ source: 'network', ...e }) as DevEntry),
    )
  }
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((l) => {
      try {
        return l ? [JSON.parse(l) as T] : []
      } catch {
        return []
      }
    })
}

/** The "Console & network errors" section of report.md. */
export function errorsSection(consoleEntries: DevEntry[], network: DevEntry[], max = 30): string {
  const c = consoleEntries.filter(isError)
  const n = network.filter(isError)
  const all = [...c, ...n].sort((a, b) => a.at - b.at)
  const head = `${c.length} console error${c.length === 1 ? '' : 's'}, ${n.length} failed request${n.length === 1 ? '' : 's'} (of ${network.length}). Full logs: console.jsonl, network.jsonl, network.har.`
  if (!all.length) return `## Console & network errors\n\nNone. ${head}\n`
  const lines = all.slice(0, max).map((e) => `- ${errorLine(e).replace(/\n {4}/g, '\n  ')}`)
  if (all.length > max) lines.push(`- … and ${all.length - max} more`)
  return `## Console & network errors\n\n${head}\n\n${lines.join('\n')}\n`
}

const harHeaders = (h: Record<string, string> = {}) =>
  Object.entries(h).map(([name, value]) => ({ name, value }))

/** HAR 1.2, enough for Chrome's and Firefox's "Import HAR". */
export function toHar(entries: NetEntry[], creator: string) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'rolecall', version: creator },
      pages: [],
      entries: entries.map((e) => {
        const url = URL.parse(e.url)
        return {
          startedDateTime: new Date(e.startedAt).toISOString(),
          time: e.ms,
          request: {
            method: e.method,
            url: e.url,
            httpVersion: e.protocol ?? 'HTTP/1.1',
            headers: harHeaders(e.requestHeaders),
            queryString: url ? [...url.searchParams].map(([name, value]) => ({ name, value })) : [],
            cookies: [],
            headersSize: -1,
            bodySize: e.requestBody?.length ?? 0,
            ...(e.requestBody !== undefined
              ? {
                  postData: {
                    mimeType:
                      e.requestHeaders['Content-Type'] ?? e.requestHeaders['content-type'] ?? '',
                    text: e.requestBody,
                  },
                }
              : {}),
          },
          response: {
            status: e.status ?? 0,
            statusText: e.error ?? e.statusText ?? '',
            httpVersion: e.protocol ?? 'HTTP/1.1',
            headers: harHeaders(e.responseHeaders),
            cookies: [],
            content: {
              size: e.size,
              mimeType: e.mimeType ?? '',
              ...(e.responseBody !== undefined ? { text: e.responseBody } : {}),
            },
            redirectURL: e.responseHeaders?.location ?? e.responseHeaders?.Location ?? '',
            headersSize: -1,
            bodySize: e.size,
            ...(e.error ? { _error: e.error } : {}),
          },
          cache: {},
          timings: { send: 0, wait: e.ms, receive: 0 },
          ...(e.type ? { _resourceType: e.type } : {}),
        }
      }),
    },
  }
}
