import { createServer, type IncomingHttpHeaders } from 'node:http'
import { request } from 'node:https'

/**
 * Authenticating relay to the Anthropic API. The real credential lives only in the orchestrator:
 * testers get ANTHROPIC_BASE_URL pointing here and a placeholder credential, so an agent that
 * reads its own environment (prompt injection, browser bug) finds nothing worth stealing.
 */

export type Credential = { kind: 'apiKey' | 'oauthToken'; value: string }

const UPSTREAM = 'api.anthropic.com'

/** Only the Messages API: the relay must not become a general-purpose key oracle. */
export function isRelayPath(path: string): boolean {
  return /^\/v1\/messages(\/count_tokens)?(\?.*)?$/.test(path)
}

/** The credential the tester sent: its bus token, standing in for the API key or OAuth token. */
export function presentedToken(headers: IncomingHttpHeaders): string {
  const key = headers['x-api-key']
  if (typeof key === 'string' && key) return key
  return headers.authorization?.replace(/^Bearer\s+/i, '') ?? ''
}

/** Swaps the placeholder credential for the real one and drops hop-by-hop headers. */
export function relayHeaders(
  headers: IncomingHttpHeaders,
  credential: Credential,
): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = { ...headers, host: UPSTREAM }
  for (const h of ['x-api-key', 'authorization', 'connection', 'proxy-authorization']) delete out[h]
  if (credential.kind === 'apiKey') out['x-api-key'] = credential.value
  else out.authorization = `Bearer ${credential.value}`
  return out
}

/**
 * @param refuse returns why a call must be refused (unknown token, run budget spent), or undefined
 */
export function startAuthRelay(
  port: number,
  credential: Credential,
  refuse: (token: string) => string | undefined,
): void {
  const server = createServer((req, res) => {
    const path = req.url ?? '/'
    const reason =
      req.method !== 'POST' || !isRelayPath(path)
        ? 'Only the Messages API is relayed'
        : refuse(presentedToken(req.headers))
    if (reason) {
      console.log(`[relay] refused ${req.method} ${path}: ${reason}`)
      // 403, not 429: the SDK retries a 429, and a spent budget will not come back.
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ type: 'error', error: { type: 'permission_error', message: reason } }),
      )
      return
    }
    const upstream = request(
      {
        host: UPSTREAM,
        port: 443,
        method: 'POST',
        path,
        headers: relayHeaders(req.headers, credential),
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502)
      res.end(String(error))
    })
    req.pipe(upstream)
  })
  server.listen(port, () =>
    console.log(`[relay] Anthropic API relay on ${port} (${credential.kind})`),
  )
}
