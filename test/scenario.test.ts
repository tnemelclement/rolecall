import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCompose, localOnly } from '../src/compose.ts'
import { loadScenario, parseScenario, testerConfig, withoutSecrets } from '../src/scenario.ts'

const base = `
name: shop
target: { allowedOrigins: [http://shop:3000] }
testers:
  - id: client
    persona: ./p
    startUrl: http://shop:3000/
    credentials:
      PASSWORD: \${SHOP_PASSWORD}
    phases:
      - { id: order, mission: Buy, emits: [order.placed] }
  - id: merchant
    persona: ./p
    startUrl: http://shop:3000/admin
    phases:
      - { id: process, mission: Process, waitFor: [order.placed] }
`

type Compose = {
  services: Record<
    string,
    {
      networks: string[]
      environment?: Record<string, unknown>
      volumes?: string[]
      ports?: unknown[]
      cap_drop?: string[]
    }
  >
  networks: Record<string, { internal?: boolean }>
}

test('a scenario gets defaults and interpolated credentials', () => {
  const s = parseScenario(base, { SHOP_PASSWORD: 'test-only' })
  assert.equal(s.testers[0]?.credentials.PASSWORD, 'test-only')
  assert.equal(s.limits.maxTurns, 60)
  assert.equal(s.model, 'claude-sonnet-5-5')
})

test('interpolation happens after parsing: # and ": " stay inside the value', () => {
  const s = parseScenario(base, { SHOP_PASSWORD: 'a#b: c\nd' })
  assert.equal(s.testers[0]?.credentials.PASSWORD, 'a#b: c\nd')
})

test('a missing environment variable fails loudly', () => {
  assert.throws(() => parseScenario(base, {}), /SHOP_PASSWORD/)
})

test('waiting for an event nobody emits is refused', () => {
  const broken = base.replace('emits: [order.placed]', 'emits: [order.paid]')
  assert.throws(() => parseScenario(broken, { SHOP_PASSWORD: 'x' }), /no phase emits it/)
})

test('credential values never reach what is written to disk', () => {
  const s = parseScenario(base, { SHOP_PASSWORD: 'hunter2-secret' })
  assert.doesNotMatch(JSON.stringify(withoutSecrets(s)), /hunter2-secret/)
  const client = s.testers[0]
  assert.ok(client)
  const config = JSON.stringify(testerConfig(s, client))
  assert.doesNotMatch(config, /hunter2-secret/)
  assert.match(config, /PASSWORD/)
  // A tester's config holds no other tester.
  assert.doesNotMatch(config, /"id":"merchant"/)
})

test('published ports bind to 127.0.0.1 only', () => {
  assert.equal(localOnly('3000'), '127.0.0.1::3000')
  assert.equal(localOnly(3000), '127.0.0.1::3000')
  assert.equal(localOnly('8080:3000'), '127.0.0.1:8080:3000')
  assert.equal(localOnly('0.0.0.0:8080:3000'), '127.0.0.1:8080:3000')
  assert.deepEqual(localOnly({ target: 3000 }), { target: 3000, host_ip: '127.0.0.1' })
})

test('the demo compose isolates testers and keeps credentials out of them', () => {
  const s = loadScenario('examples/demo-shop/scenario.yaml')
  const compose = buildCompose(s, '/tmp/run', 'p', { credential: 'apiKey' }) as Compose
  const claire = compose.services['tester-claire']
  assert.equal(compose.networks.sandbox?.internal, true)
  assert.deepEqual(claire?.networks, ['sandbox'])
  // Real key: only in the orchestrator, passed through (null), never written.
  assert.equal(compose.services.orchestrator?.environment?.ANTHROPIC_API_KEY, null)
  assert.equal(claire?.environment?.ANTHROPIC_BASE_URL, 'http://orchestrator:4002')
  // Own output folder, persona read-only, memory writable; nothing else.
  assert.deepEqual(claire?.volumes, [
    '/tmp/run/claire:/run-out',
    `${s.testers[0]?.persona}:/persona:ro`,
    `${s.testers[0]?.persona}/memory:/persona/memory`,
  ])
  assert.deepEqual(claire?.cap_drop, ['ALL'])
  assert.deepEqual(compose.services.mailpit?.ports, ['127.0.0.1::8025'])
  assert.deepEqual(compose.services.shop?.ports, ['127.0.0.1::3000'])
  assert.match(String(claire?.environment?.TESTER_SECRETS), /^\$\{ROLECALL_SECRETS_CLAIRE/)
  // Bus token: the tester's own, from the environment; the same value stands in for the key.
  assert.equal(claire?.environment?.TESTER_TOKEN, `\${ROLECALL_TOKEN_CLAIRE}`)
  assert.equal(claire?.environment?.ANTHROPIC_API_KEY, `\${ROLECALL_TOKEN_CLAIRE}`)
  // Mailpit is locked; only the orchestrator gets its password and the tokens.
  assert.equal(compose.services.mailpit?.environment?.MP_UI_AUTH, `\${ROLECALL_MAILPIT_AUTH}`)
  assert.equal(
    compose.services.orchestrator?.environment?.ROLECALL_MAILPIT_AUTH,
    `\${ROLECALL_MAILPIT_AUTH}`,
  )
  assert.doesNotMatch(
    JSON.stringify(claire),
    /ROLECALL_MAILPIT_AUTH|ROLECALL_TOKENS|ROLECALL_ADMIN/,
  )
  assert.deepEqual(compose.services.orchestrator?.ports, ['127.0.0.1::4000'])
})

test('with a subscription token, testers get their bus token as a placeholder token, not a key', () => {
  const s = loadScenario('examples/demo-shop/scenario.yaml')
  const compose = buildCompose(s, '/tmp/run', 'p', { credential: 'oauthToken' }) as Compose
  const env = compose.services['tester-marc']?.environment ?? {}
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, `\${ROLECALL_TOKEN_MARC}`)
  assert.equal(compose.services.orchestrator?.environment?.CLAUDE_CODE_OAUTH_TOKEN, null)
})
