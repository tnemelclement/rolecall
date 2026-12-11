import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { test } from 'node:test'
import { buildCompose, egressAllowlist } from '../src/compose.ts'
import { allowedTunnel, startEgressProxy } from '../src/egress.ts'
import { phaseVerdict, runFailed } from '../src/orchestrator/summary.ts'
import {
  parseScenario,
  type ResolvedScenario,
  STRIPE_HOSTS,
  testerConfig,
  unreachablePhases,
  withoutSecrets,
} from '../src/scenario.ts'
import { runSteps, stepEnv, withLegacyNames } from '../src/steps.ts'

const scenario = (body: string, env: NodeJS.ProcessEnv = {}): ResolvedScenario => ({
  ...parseScenario(body, env),
  file: '/s/scenario.yaml',
  dir: '/s',
})

const staging = `
name: staging
target:
  allowedOrigins: [https://staging.example.com]
  egressHosts: [stripe, maps.example.net]
run:
  maxBudgetUsd: 10
  setup: [{ url: https://staging.example.com/__reset, headers: { Authorization: "\${RESET_TOKEN}" } }]
testers:
  - id: client
    persona: ./p
    startUrl: https://staging.example.com/
    phases:
      - id: order
        mission: Buy
        emits: [order.placed]
        expect: [An order number is shown]
        setup: [{ command: pnpm db:seed }]
      - id: follow-up
        mission: Follow
        waitFor: [{ event: order.shipped, sameKeyAs: order.placed }]
  - id: merchant
    persona: ./p
    startUrl: https://staging.example.com/admin
    phases:
      - { id: ship, mission: Ship, waitFor: [order.placed], emits: [order.shipped] }
`

test('an external https target and egress hosts go through the egress proxy', () => {
  const s = scenario(staging, { RESET_TOKEN: 'Bearer reset-secret' })
  assert.deepEqual(egressAllowlist(s, []), [
    'staging.example.com',
    ...STRIPE_HOSTS,
    'maps.example.net',
  ])
  const compose = buildCompose(s, '/tmp/run', 'p', { app: {} }) as {
    services: Record<string, { networks: string[]; environment?: Record<string, string> }>
  }
  assert.deepEqual(compose.services.egress?.networks, ['sandbox', 'egress'])
  assert.deepEqual(compose.services['tester-client']?.networks, ['sandbox'])
  const config = testerConfig(s, s.testers[0] as ResolvedScenario['testers'][number], [])
  assert.equal(config.proxy?.server, 'http://egress:3128')
  assert.ok(config.allowedOrigins.includes('https://js.stripe.com'))
  // The tester never sees setup steps; what goes to disk has no header value.
  assert.deepEqual(config.tester.phases[0]?.setup, [])
  assert.doesNotMatch(JSON.stringify(withoutSecrets(s)), /reset-secret/)
  assert.deepEqual(config.keyedEvents.sort(), ['order.placed', 'order.shipped'])
})

test('without external origins or egress hosts there is no proxy', () => {
  const s = scenario(`
name: local
target: { allowedOrigins: [http://shop:3000] }
testers: [{ id: a, persona: ./p, startUrl: http://shop:3000/, phases: [{ id: x, mission: m }] }]
`)
  const compose = buildCompose(s, '/tmp/run', 'p', { app: { shop: {} } }) as {
    services: Record<string, unknown>
  }
  assert.equal(compose.services.egress, undefined)
  assert.equal(testerConfig(s, s.testers[0] as never, ['shop']).proxy, undefined)
  // An origin that is not a compose service must be https.
  const http = scenario(
    staging.replace('https://staging.example.com]', 'http://staging.example.com]'),
    { RESET_TOKEN: 'x' },
  )
  assert.throws(() => buildCompose(http, '/tmp/run', 'p', { app: {} }), /must be https/)
})

test('the egress proxy only tunnels to allowed hosts on 443', async () => {
  assert.equal(allowedTunnel('js.stripe.com:443', ['js.stripe.com']), 'js.stripe.com')
  assert.equal(allowedTunnel('js.stripe.com:80', ['js.stripe.com']), undefined)
  assert.equal(allowedTunnel('evil.com:443', ['js.stripe.com']), undefined)
  assert.equal(allowedTunnel('JS.STRIPE.COM:443', ['js.stripe.com']), 'js.stripe.com')
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const p = (s.address() as AddressInfo).port
      s.close(() => resolve(p))
    })
  })
  const proxy = startEgressProxy(port, ['js.stripe.com'])
  await new Promise((r) => setTimeout(r, 100))
  const reply = await new Promise<string>((resolve) => {
    const socket = connect(port, 'localhost', () =>
      socket.write('CONNECT evil.com:443 HTTP/1.1\r\nHost: evil.com:443\r\n\r\n'),
    )
    socket.on('data', (d) => {
      resolve(String(d))
      socket.destroy()
    })
  })
  proxy.close()
  assert.match(reply, /403/)
})

test('circular waits are refused when the scenario loads', () => {
  const cycle = `
name: cycle
target: { allowedOrigins: [http://shop:3000] }
testers:
  - id: a
    persona: ./p
    startUrl: http://shop:3000/
    phases: [{ id: one, mission: m, waitFor: [b.done], emits: [a.done] }]
  - id: b
    persona: ./p
    startUrl: http://shop:3000/
    phases:
      - { id: one, mission: m, waitFor: [a.done] }
      - { id: two, mission: m, emits: [b.done] }
`
  assert.throws(() => parseScenario(cycle), /can never start.*a\/one.*b\/one.*b\/two/)
  // The demo-like chain is fine.
  assert.deepEqual(unreachablePhases(parseScenario(staging, { RESET_TOKEN: 'x' })), [])
})

test('sameKeyAs must point at an event the tester emitted earlier', () => {
  const bad = staging.replace('sameKeyAs: order.placed', 'sameKeyAs: order.shipped')
  assert.throws(() => parseScenario(bad, { RESET_TOKEN: 'x' }), /sameKeyAs "order.shipped"/)
})

test('steps: commands and requests, first failure stops, secrets stay out', async () => {
  const env = stepEnv(
    { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 't', ROLECALL_TOKENS: 'x', AIT_TOKENS: 'x' },
    {},
  )
  assert.deepEqual(Object.keys(env), ['PATH'])
  // Scenarios written for ai-testers still get $AIT_RUN_DIR and friends.
  assert.deepEqual(withLegacyNames({ ROLECALL_RUN_DIR: '/r' }), {
    ROLECALL_RUN_DIR: '/r',
    AIT_RUN_DIR: '/r',
  })
  const cwd = process.cwd()
  assert.deepEqual(await runSteps([{ command: 'true', timeoutSeconds: 5 }], { cwd, env }), {
    ok: true,
  })
  const failed = await runSteps(
    [
      { command: 'echo nope >&2; exit 3', timeoutSeconds: 5 },
      { command: 'touch never-run', timeoutSeconds: 5 },
    ],
    { cwd, env },
  )
  assert.equal(failed.ok, false)
  assert.match(!failed.ok ? failed.error : '', /exited with 3: nope/)

  const calls: string[] = []
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`)
    if (calls.length === 1) throw new Error('ECONNREFUSED') // app still starting: retried
    return new Response('', { status: url.includes('broken') ? 500 : 200 })
  }) as typeof fetch
  const request = (url: string) => ({
    url,
    method: 'POST' as const,
    headers: {},
    timeoutSeconds: 5,
  })
  const ok = await runSteps([request('http://shop:3000/reset')], {
    cwd,
    env,
    fetchImpl: fakeFetch,
    resolveUrl: (u) => u.replace('shop:3000', '127.0.0.1:55000'),
  })
  assert.deepEqual(ok, { ok: true })
  assert.deepEqual(calls, [
    'POST http://127.0.0.1:55000/reset',
    'POST http://127.0.0.1:55000/reset',
  ])
  const broken = await runSteps([request('http://x/broken')], { cwd, env, fetchImpl: fakeFetch })
  assert.match(!broken.ok ? broken.error : '', /HTTP 500/)
})

test('expected results give a verdict per phase, and a missed one fails the run', () => {
  const expect = ['Order number shown', 'Email received']
  const met = (e: string, ok: boolean) => ({ expectation: e, met: ok, evidence: 'seen' })
  assert.equal(
    phaseVerdict(expect, [met('Order number shown', true), met('Email received', true)]).verdict,
    'passed',
  )
  assert.equal(
    phaseVerdict(expect, [met('Order number shown', true), met('Email received', false)]).verdict,
    'failed',
  )
  const partial = phaseVerdict(expect, [met('Order number shown', true)])
  assert.equal(partial.verdict, 'not judged')
  assert.equal(partial.expectations?.[1]?.evidence, 'not judged by the tester')
  assert.deepEqual(phaseVerdict([], []), {})
  const result = (verdict?: 'passed' | 'failed') => ({
    status: 'completed' as const,
    costUsd: 0,
    turns: 1,
    durationMs: 1,
    phases: [{ id: 'p', state: 'done', ...(verdict ? { verdict } : {}) }],
  })
  assert.equal(runFailed([result('passed'), result()]), false)
  assert.equal(runFailed([result('failed')]), true)
})

test('YAML merge keys work in scenarios', () => {
  const s = parseScenario(`
name: merge
target: { allowedOrigins: [http://app:3000] }
x-tester: &tester
  persona: ./p
  startUrl: http://app:3000/
testers:
  - <<: *tester
    id: a
    phases: [{ id: x, mission: m }]
`)
  assert.equal(s.testers[0]?.startUrl, 'http://app:3000/')
})

test('http origins can be treated as secure contexts', () => {
  const body = (secure: string) => `
name: secure
target: { allowedOrigins: [http://app:3000], secureOrigins: [${secure}] }
testers: [{ id: a, persona: ./p, startUrl: http://app:3000/, phases: [{ id: x, mission: m }] }]
`
  const s = scenario(body('http://app:3000'))
  assert.deepEqual(testerConfig(s, s.testers[0] as never, ['app']).secureOrigins, [
    'http://app:3000',
  ])
  assert.throws(() => parseScenario(body('http://other:3000')), /not in allowedOrigins/)
  assert.throws(() => parseScenario(body('https://app:3000')))
})
