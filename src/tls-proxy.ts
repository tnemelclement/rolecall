import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * TLS termination for target.serveHttps: the testers' Chromium sends `https://shop` here
 * (--host-resolver-rules), this proxy forwards it in http to `http://shop:3000`, unchanged
 * apart from `X-Forwarded-Proto: https`. The CA is made at start, signs one certificate for
 * every host, then its key is deleted: only `ca.pem` leaves this container, for the testers.
 *
 * Env: TLS_ROUTES = {"shop":"http://shop:3000"}, TLS_DIR = where to write ca.pem.
 */

/** Upstream origin for a Host header (`shop`, `shop:443`), or undefined. */
export function upstreamFor(
  host: string | undefined,
  routes: Record<string, string>,
): URL | undefined {
  const name = host?.replace(/:\d+$/, '').toLowerCase()
  const target = name ? routes[name] : undefined
  return target ? new URL(target) : undefined
}

/** A run CA and one certificate for `hosts`, with openssl; the CA key never outlives this call. */
export function makeCertificates(hosts: string[]): { ca: string; cert: string; key: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rolecall-tls-'))
  const file = (name: string) => join(dir, name)
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' })
  const ec = [
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-pkeyopt',
    'ec_param_enc:named_curve',
    '-nodes',
  ]
  try {
    openssl(
      'req',
      '-x509',
      ...ec,
      '-keyout',
      file('ca.key'),
      '-out',
      file('ca.pem'),
      '-sha256',
      '-days',
      '2',
      '-subj',
      '/CN=Rolecall run CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    )
    openssl(
      'req',
      ...ec,
      '-keyout',
      file('key.pem'),
      '-out',
      file('req.csr'),
      '-subj',
      '/CN=Rolecall',
    )
    writeFileSync(
      file('ext.cnf'),
      `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=${hosts.map((h) => `DNS:${h}`).join(',')}\n`,
    )
    openssl(
      'x509',
      '-req',
      '-in',
      file('req.csr'),
      '-CA',
      file('ca.pem'),
      '-CAkey',
      file('ca.key'),
      '-CAcreateserial',
      '-out',
      file('cert.pem'),
      '-sha256',
      '-days',
      '2',
      '-extfile',
      file('ext.cnf'),
    )
    const read = (name: string) => readFileSync(file(name), 'utf8')
    return { ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.env.TLS_ROUTES) {
  const routes = JSON.parse(process.env.TLS_ROUTES) as Record<string, string>
  const { ca, cert, key } = makeCertificates(Object.keys(routes))
  const server = createServer({ cert, key }, (req, res) => {
    const target = upstreamFor(req.headers.host, routes)
    if (!target) return res.writeHead(421).end('tls-proxy: unknown host')
    const upstream = request(
      {
        host: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, 'x-forwarded-proto': 'https' },
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end('tls-proxy: upstream unreachable')
    })
    req.pipe(upstream)
  })
  // WebSockets (and other upgrades): replay the request upstream, then pipe both ways.
  server.on('upgrade', (req, socket, head) => {
    const target = upstreamFor(req.headers.host, routes)
    if (!target) return socket.destroy()
    const up = connect(Number(target.port || 80), target.hostname, () => {
      const headers = Object.entries({ ...req.headers, 'x-forwarded-proto': 'https' })
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]))
        .join('\r\n')
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`)
      up.write(head)
      up.pipe(socket).pipe(up)
    })
    up.on('error', () => socket.destroy())
    socket.on('error', () => up.destroy())
  })
  server.listen(Number(process.env.PORT ?? 443), () => {
    // Written once listening: the testers' healthcheck waits for this file.
    writeFileSync(join(process.env.TLS_DIR ?? '/tls', 'ca.pem'), ca)
    console.log(`[tls-proxy] https for ${Object.keys(routes).join(', ')}`)
  })
}
