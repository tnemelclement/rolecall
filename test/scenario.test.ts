import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCompose } from '../src/compose.ts'
import { loadScenario, parseScenario } from '../src/scenario.ts'

const base = `
name: shop
target: { allowedOrigins: [http://shop:3000] }
testers:
  - id: client
    persona: ./p
    startUrl: http://shop:3000/
    credentials: { password: \${SHOP_PASSWORD} }
    phases:
      - { id: order, mission: Buy, emits: [order.placed] }
  - id: merchant
    persona: ./p
    startUrl: http://shop:3000/admin
    phases:
      - { id: process, mission: Process, waitFor: [order.placed] }
`

test('a scenario gets defaults and interpolated credentials', () => {
  const s = parseScenario(base, { SHOP_PASSWORD: 'test-only' })
  assert.equal(s.testers[0]?.credentials.password, 'test-only')
  assert.equal(s.limits.maxTurns, 60)
  assert.equal(s.model, 'claude-sonnet-5-5')
})

test('a missing environment variable fails loudly', () => {
  assert.throws(() => parseScenario(base, {}), /SHOP_PASSWORD/)
})

test('waiting for an event nobody emits is refused', () => {
  const broken = base.replace('emits: [order.placed]', 'emits: [order.paid]')
  assert.throws(() => parseScenario(broken, { SHOP_PASSWORD: 'x' }), /no phase emits it/)
})

test('the demo scenario loads and its compose keeps testers off the internet', () => {
  const s = loadScenario('examples/demo-shop/scenario.yaml')
  const compose = buildCompose(s, '/tmp/run', 'p') as {
    services: Record<string, { networks: string[]; environment?: Record<string, unknown> }>
    networks: Record<string, { internal?: boolean }>
  }
  assert.equal(compose.networks.sandbox?.internal, true)
  assert.deepEqual(compose.services['tester-claire']?.networks, ['sandbox'])
  assert.ok(compose.services.shop?.networks.includes('sandbox'))
  // The API key is passed through from the shell, never written in the compose file.
  assert.equal(compose.services['tester-marc']?.environment?.ANTHROPIC_API_KEY, null)
})
