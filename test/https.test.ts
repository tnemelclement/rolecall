import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { request } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildCompose, TLS_PROXY } from '../src/compose.ts'
import { parseScenario, type ResolvedScenario, testerConfig } from '../src/scenario.ts'
import { browserArgs } from '../src/tester/browser.ts'
import { upstreamFor } from '../src/tls-proxy.ts'

/** target.serveHttps: an http compose service, served in https by a TLS proxy with a run CA. */

const scenario = (target: string): ResolvedScenario => ({
  ...parseScenario(`
name: shop
target: ${target}
testers: [{ id: a, persona: ./p, startUrl: https://shop/, phases: [{ id: x, mission: m }] }]
`),
  file: '/s/scenario.yaml',
  dir: '/s',
})
const https = scenario('{ allowedOrigins: [https://shop], serveHttps: [http://shop:3000] }')

test('serveHttps adds a TLS proxy the testers depend on, and trust', () => {
  const compose = buildCompose(https, '/tmp/run', 'p', { app: { shop: {} } }) as {
    services: Record<string, Record<string, unknown>>
  }
  const proxy = compose.services[TLS_PROXY]
  assert.deepEqual(proxy?.environment, {
    TLS_ROUTES: JSON.stringify({ shop: 'http://shop:3000' }),
    TLS_DIR: '/tls',
  })
  assert.deepEqual(proxy?.networks, ['sandbox'])
  const tester = compose.services['tester-a'] as {
    volumes: string[]
    depends_on: Record<string, { condition: string }>
  }
  assert.ok(tester.volumes.includes('/tmp/run/tls:/tls:ro'))
  assert.equal(tester.depends_on[TLS_PROXY]?.condition, 'service_healthy')
  const config = testerConfig(https, https.testers[0] as never, ['shop'])
  assert.deepEqual(config.httpsHosts, ['shop'])
  assert.deepEqual(browserArgs(config), [`--host-resolver-rules=MAP shop ${TLS_PROXY}`])
})

test('serveHttps is checked: https origin allowed, host is a compose service', () => {
  assert.throws(
    () => scenario('{ allowedOrigins: [http://shop:3000], serveHttps: [http://shop:3000] }'),
    /served as https:\/\/shop, which must be in allowedOrigins/,
  )
  assert.throws(
    () => buildCompose(https, '/tmp/run', 'p', { app: { other: {} } }),
    /shop is not a service/,
  )
  // Without serveHttps: no proxy, no flag (0.2 scenarios are unchanged).
  const plain = scenario('{ allowedOrigins: [http://shop:3000] }')
  const compose = buildCompose(plain, '/tmp/run', 'p', { app: { shop: {} } }) as {
    services: Record<string, unknown>
  }
  assert.equal(compose.services[TLS_PROXY], undefined)
  assert.deepEqual(browserArgs(testerConfig(plain, plain.testers[0] as never, ['shop'])), [])
})

test('the proxy routes by Host, port or not, and nothing else', () => {
  const routes = { shop: 'http://shop:3000' }
  assert.equal(upstreamFor('shop', routes)?.origin, 'http://shop:3000')
  assert.equal(upstreamFor('SHOP:443', routes)?.origin, 'http://shop:3000')
  assert.equal(upstreamFor('evil.test', routes), undefined)
  assert.equal(upstreamFor(undefined, routes), undefined)
})

test('the proxy serves https with a run CA and forwards to the http app', async (t) => {
  let seen: IncomingHttpHeaders = {}
  const app = createServer((req, res) => {
    seen = req.headers
    res.setHeader('set-cookie', '__Host-session=1; Path=/; Secure; HttpOnly')
    res.end(`hello ${req.url}`)
  }).listen(0, '127.0.0.1')
  t.after(() => app.close())
  await new Promise((r) => app.once('listening', r))
  const tlsDir = mkdtempSync(join(tmpdir(), 'rolecall-tls-'))
  const port = 20000 + Math.floor(Math.random() * 20000)
  const proxy = spawn('node', ['src/tls-proxy.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      TLS_DIR: tlsDir,
      TLS_ROUTES: JSON.stringify({
        localhost: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
      }),
    },
    stdio: 'ignore',
  })
  t.after(() => proxy.kill())
  const caFile = join(tlsDir, 'ca.pem')
  for (let i = 0; i < 100 && !existsSync(caFile); i++) await new Promise((r) => setTimeout(r, 100))
  const ca = readFileSync(caFile)
  assert.match(String(ca), /BEGIN CERTIFICATE/)
  // Only the CA certificate leaves the proxy: no key next to it.
  assert.doesNotMatch(String(ca), /PRIVATE KEY/)
  const res = await new Promise<{ body: string; cookie?: string[] }>((resolve, reject) => {
    request({ host: 'localhost', port, path: '/orders', ca }, (r) => {
      let body = ''
      r.on('data', (c) => (body += c))
      r.on('end', () => resolve({ body, cookie: r.headers['set-cookie'] }))
    })
      .on('error', reject)
      .end()
  })
  assert.equal(res.body, 'hello /orders')
  assert.equal(seen['x-forwarded-proto'], 'https')
  assert.match(res.cookie?.[0] ?? '', /Secure/)
})
