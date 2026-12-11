import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseScenario, withoutSecrets } from '../src/scenario.ts'
import { fakeSmtp } from './fake-smtp.ts'

/** The real orchestrator process, against a fake Mailpit: auth, mail scoping, hooks, budget. */

const scenario = parseScenario(`
name: shop
target: { allowedOrigins: [http://shop:3000] }
run: { maxBudgetUsd: 5 }
testers:
  - id: a
    persona: ./p
    startUrl: http://shop:3000/
    phases:
      - id: order
        mission: Buy
        emits: [order.placed]
        setup: [{ command: ./reset.sh }]
  - id: b
    persona: ./p
    startUrl: http://shop:3000/admin
    phases:
      - { id: process, mission: Process, waitFor: [order.placed] }
`)

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo
      s.close(() => resolve(port))
    })
  })

test('the orchestrator authenticates every caller and keeps the run budget', async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), 'rolecall-'))
  writeFileSync(
    join(runDir, 'scenario.json'),
    JSON.stringify({ ...withoutSecrets(scenario), file: 'x', dir: 'x' }),
  )
  // Fake Mailpit: requires the password, holds one mail for a.
  const mailpitAuth: (string | undefined)[] = []
  const mailpit = createServer((req, res) => {
    mailpitAuth.push(req.headers.authorization)
    res.setHeader('content-type', 'application/json')
    const mail = {
      ID: 'm1',
      From: { Address: 'shop@x', Name: '' },
      To: [{ Address: 'a@testers.local', Name: '' }],
      Subject: 'Your code',
      Created: new Date().toISOString(),
      Date: new Date().toISOString(),
      Snippet: '',
      Text: 'Your code is 482913',
      HTML: '',
    }
    if (req.url?.startsWith('/api/v1/search')) {
      const mine = decodeURIComponent(req.url).includes('a@testers.local')
      return res.end(JSON.stringify({ messages: mine ? [mail] : [] }))
    }
    res.end(JSON.stringify(mail))
  }).listen(0)
  t.after(() => mailpit.close())
  const smtp = fakeSmtp()
  smtp.server.listen(0)
  t.after(() => smtp.server.close())

  const [port, relayPort] = [await freePort(), await freePort()]
  const tokens = { a: 'token-a', b: 'token-b' }
  const child = spawn('node', ['src/orchestrator/server.ts'], {
    env: {
      ...process.env,
      RUN_DIR: runDir,
      PORT: String(port),
      RELAY_PORT: String(relayPort),
      ROLECALL_TOKENS: JSON.stringify(tokens),
      RUNS_DIR: tmpdir(),
      ROLECALL_ADMIN_TOKEN: 'token-admin',
      ROLECALL_MAILPIT_AUTH: 'rolecall:pw',
      MAILPIT_URL: `http://localhost:${(mailpit.address() as AddressInfo).port}`,
      MAILPIT_SMTP_PORT: String((smtp.server.address() as AddressInfo).port),
      ANTHROPIC_API_KEY: 'real-key',
    },
    stdio: 'ignore',
  })
  const exited = new Promise((r) => child.on('exit', r))
  t.after(() => child.kill())

  const call = async (path: string, token?: string, payload?: unknown, base = port) => {
    const res = await fetch(`http://localhost:${base}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}`, 'x-api-key': token } : {}),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  for (let i = 0; i < 50; i++) {
    if (
      await fetch(`http://localhost:${port}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break
    await new Promise((r) => setTimeout(r, 100))
  }

  await t.test('no token, no access; a tester only speaks for itself', async () => {
    assert.equal((await call('/events')).status, 401)
    assert.equal((await call('/events', 'forged')).status, 401)
    assert.equal((await call('/events', 'token-a')).status, 200)
    assert.equal((await call('/events', 'token-b', { name: 'order.placed' })).status, 403)
    const emitted = await call('/events', 'token-a', { name: 'order.placed', from: 'b', key: '12' })
    assert.equal(emitted.status, 201)
    assert.equal(emitted.body.from, 'a')
    assert.equal(emitted.body.key, '12')
    const phase = { phase: 'process', state: 'running' }
    assert.equal((await call('/testers/b/phase', 'token-a', phase)).status, 403)
    assert.equal((await call('/testers/a/exited', 'token-a', {})).status, 403)
  })

  await t.test('the dashboard needs the admin token and relays browser frames', async () => {
    const get = (path: string, token?: string) =>
      fetch(`http://localhost:${port}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      })
    assert.equal((await get('/')).status, 401)
    assert.equal((await get('/?token=token-a')).status, 401)
    assert.equal((await get('/dash/runs', 'token-a')).status, 401)
    const page = await get('/?token=token-admin')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    assert.match(await page.text(), /control room/)

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])
    const frame = { url: 'http://shop:3000/cart?token=abc', data: jpeg.toString('base64') }
    assert.equal((await call('/testers/a/frame', 'token-b', frame)).status, 403)
    assert.equal((await call('/testers/a/frame', 'token-a', frame)).status, 200)
    assert.equal((await get('/dash/frame/a', 'token-a')).status, 401)
    const relayed = await get('/dash/frame/a?token=token-admin')
    assert.equal(relayed.headers.get('content-type'), 'image/jpeg')
    assert.deepEqual(Buffer.from(await relayed.arrayBuffer()), jpeg)

    assert.equal(
      (await call('/testers/a/feed', 'token-a', { kind: 'act', text: 'Click' })).status,
      200,
    )
    assert.equal((await call('/testers/a/feed', 'token-a', { kind: 'x', text: 'y' })).status, 400)
    // The replay keeps the saved frame and the feed.
    const saved = readFileSync(join(runDir, 'live.jsonl'), 'utf8').split('\n').filter(Boolean)
    const events = saved.map((l) => JSON.parse(l) as { type: string; file?: string })
    const file = events.find((e) => e.type === 'frame')?.file ?? ''
    assert.deepEqual(readFileSync(join(runDir, file)), jpeg)
    assert.ok(!saved.join('').includes('token=abc'))
    assert.ok(events.some((e) => e.type === 'feed'))
    // Stopping needs the header: a cross-site form post with ?token= is refused.
    assert.equal(
      (await fetch(`http://localhost:${port}/dash/stop?token=token-admin`, { method: 'POST' }))
        .status,
      404,
    )
  })

  await t.test(
    'mail goes through the orchestrator, with the password, own inbox only',
    async () => {
      const list = await fetch(`http://localhost:${port}/mail`, {
        headers: { authorization: 'Bearer token-a' },
      }).then((r) => r.json())
      assert.equal(list.length, 1)
      assert.equal(mailpitAuth[0], `Basic ${Buffer.from('rolecall:pw').toString('base64')}`)
      assert.equal((await call('/mail/m1', 'token-a')).body.otp, '482913')
      assert.equal((await call('/mail/m1', 'token-b')).status, 500)
      const sent = await call('/mail/send', 'token-a', {
        to: 'x@evil.test',
        subject: 's',
        text: 't',
      })
      assert.equal(sent.status, 403)
      // To another tester: delivered over SMTP, as the tester's own address.
      const ok = await call('/mail/send', 'token-a', {
        to: 'b@testers.local',
        subject: 'Hi',
        text: 'Yo',
      })
      assert.equal(ok.status, 200)
      assert.equal(smtp.received[0]?.commands[1], 'MAIL FROM:<a@testers.local>')
      assert.equal(smtp.received[0]?.commands[2], 'RCPT TO:<b@testers.local>')
    },
  )

  await t.test('phase setup is handed to the CLI through the hooks', async () => {
    const starting = call('/testers/a/phase', 'token-a', { phase: 'order', state: 'starting' })
    const { body } = await call('/hooks/next', 'token-admin')
    const hook = body.hook as { id: number; tester: string; phase: string; kind: string }
    assert.deepEqual({ ...hook, id: 0 }, { id: 0, tester: 'a', phase: 'order', kind: 'setup' })
    assert.equal((await call('/hooks/next', 'token-a')).status, 404)
    await call(`/hooks/${hook.id}`, 'token-admin', { ok: false, error: 'db reset failed' })
    assert.deepEqual((await starting).body, { ok: false, error: 'db reset failed' })
  })

  await t.test(
    'the relay refuses unknown tokens, then everyone once the budget is spent',
    async () => {
      const relay = (token: string) => call('/v1/messages', token, {}, relayPort)
      assert.match(
        String(((await relay('token-admin')).body.error as { message: string }).message),
        /unknown/,
      )
      assert.equal((await call('/testers/a/cost', 'token-a', { costUsd: 3 })).body.stop, undefined)
      const capped = await call('/testers/b/cost', 'token-b', { costUsd: 2.5 })
      assert.equal(capped.body.stop, 'run budget of $5 reached')
      const refused = await relay('token-a')
      assert.equal(refused.status, 403)
      assert.match(String((refused.body.error as { message: string }).message), /run budget/)
    },
  )

  await t.test('a tester that stops without a report keeps its last reported cost', async () => {
    await call('/testers/b/exited', 'token-admin', {})
    await call('/testers/a/done', 'token-a', {
      status: 'completed',
      costUsd: 3.2,
      turns: 9,
      durationMs: 1000,
      phases: [{ id: 'order', state: 'done' }],
    })
    await exited
    const run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
    assert.equal(run.results.b.costUsd, 2.5)
    assert.match(
      readFileSync(join(runDir, 'summary.md'), 'utf8'),
      /Total cost: \$5\.70 \(run budget \$5\)/,
    )
  })
})
