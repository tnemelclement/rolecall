import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseScenario, withoutSecrets } from '../src/scenario.ts'

/** run.startPaused: everything is up, the testers wait for a click on Start. */

const yaml = (run: string) => `
name: shop
target: { allowedOrigins: [http://shop:3000] }
${run}
testers:
  - id: a
    persona: ./p
    startUrl: http://shop:3000/
    phases: [{ id: order, mission: Buy, setup: [{ command: ./reset.sh }] }]
`

test('0.2 scenarios keep their behaviour: no pause, 5 min per setup', () => {
  const { run } = parseScenario(yaml(''))
  assert.deepEqual(
    { ...run },
    {
      setup: [],
      teardown: [],
      startPaused: false,
      startTimeoutMinutes: 30,
      setupTimeoutMinutes: 5,
    },
  )
  const set = parseScenario(
    yaml('run: { startPaused: true, startTimeoutMinutes: 10, setupTimeoutMinutes: 12 }'),
  ).run
  assert.equal(set.startPaused, true)
  assert.equal(set.startTimeoutMinutes, 10)
  assert.equal(set.setupTimeoutMinutes, 12)
})

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo
      s.close(() => resolve(port))
    })
  })

test('a paused run starts on the dashboard click; setup time is the scenario’s', async (t) => {
  const scenario = parseScenario(yaml('run: { startPaused: true, setupTimeoutMinutes: 0.01 }'))
  const runDir = mkdtempSync(join(tmpdir(), 'rolecall-'))
  writeFileSync(
    join(runDir, 'scenario.json'),
    JSON.stringify({ ...withoutSecrets(scenario), file: 'x', dir: 'x' }),
  )
  const port = await freePort()
  const child = spawn('node', ['src/orchestrator/server.ts'], {
    env: {
      ...process.env,
      RUN_DIR: runDir,
      PORT: String(port),
      RELAY_PORT: String(await freePort()),
      ROLECALL_TOKENS: JSON.stringify({ a: 'token-a' }),
      ROLECALL_ADMIN_TOKEN: 'token-admin',
      RUNS_DIR: tmpdir(),
      ANTHROPIC_API_KEY: 'k',
    },
    stdio: 'ignore',
  })
  t.after(() => child.kill())
  const call = async (path: string, token: string, payload?: unknown) => {
    const res = await fetch(`http://localhost:${port}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    const text = await res.text()
    return {
      status: res.status,
      body: (text.startsWith('{') ? JSON.parse(text) : {}) as Record<string, unknown>,
    }
  }
  for (let i = 0; i < 50; i++) {
    const up = await fetch(`http://localhost:${port}/health`).catch(() => undefined)
    if (up?.ok) break
    await new Promise((r) => setTimeout(r, 100))
  }

  const waiting = call('/start', 'token-a')
  await new Promise((r) => setTimeout(r, 300))
  // Only the admin (the dashboard) starts the run.
  assert.equal((await call('/dash/start', 'token-a', {})).status, 401)
  assert.equal((await call('/dash/start', 'token-admin', {})).status, 200)
  assert.deepEqual((await waiting).body, { started: true })
  assert.deepEqual((await call('/start', 'token-a')).body, { started: true })
  const events = readFileSync(join(runDir, 'live.jsonl'), 'utf8')
  assert.match(events, /"type":"paused"[\s\S]*"type":"started"/)

  // Nobody runs the hook: it times out after setupTimeoutMinutes, and says so.
  const starting = await call('/testers/a/phase', 'token-a', { phase: 'order', state: 'starting' })
  assert.equal(starting.body.ok, false)
  assert.match(String(starting.body.error), /within 0\.01 min \(run\.setupTimeoutMinutes/)
})
