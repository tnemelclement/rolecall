import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkpointBefore,
  firstFailure,
  installResume,
  listCheckpoints,
  phasePlan,
  planResume,
  type RunState,
  scenarioSecrets,
  writeCheckpoint,
} from '../src/checkpoint.ts'
import { handleDashboard, listRuns } from '../src/dashboard/server.ts'
import { parseScenario, withoutSecrets } from '../src/scenario.ts'
import { runSteps } from '../src/steps.ts'
import { isToolAllowed } from '../src/tester/policy.ts'
import { fakeSmtp } from './fake-smtp.ts'

const scenario = parseScenario(
  `
name: shop
target:
  allowedOrigins: [http://shop:3000]
  snapshot: [{ url: http://shop:3000/__test/snapshot, headers: { x-key: snap-header-secret } }]
  restore: [{ url: http://shop:3000/__test/restore }]
testers:
  - id: claire
    persona: ./p
    startUrl: http://shop:3000/
    credentials: { PASSWORD: hunter2-pass }
    phases:
      - { id: order, mission: Buy, emits: [order.placed] }
      - id: follow-up
        mission: Follow
        waitFor: [{ event: order.shipped, sameKeyAs: order.placed }]
        expect: [Shows Shipped]
  - id: marc
    persona: ./p
    startUrl: http://shop:3000/admin
    phases:
      - { id: process, mission: Process, waitFor: [order.placed], emits: [order.shipped] }
`,
  {},
)

const passed = {
  claire: [{ id: 'order', state: 'done' }],
  marc: [{ id: 'process', state: 'done' }],
}

/** A finished run with two checkpoints, as `rolecall run` leaves it. */
async function fakeRun() {
  const runsDir = mkdtempSync(join(tmpdir(), 'rolecall-runs-'))
  const runDir = join(runsDir, '2026-12-11T10-00-00')
  const persona = join(runsDir, 'persona')
  mkdirSync(join(persona, 'memory'), { recursive: true })
  writeFileSync(join(persona, 'memory', 'notes.md'), 'The shop is at /. Password hunter2-pass.')
  for (const id of ['claire', 'marc']) {
    mkdirSync(join(runDir, id, 'state'), { recursive: true })
    writeFileSync(
      join(runDir, id, 'state', 'state.json'),
      JSON.stringify({
        url: `http://shop:3000/${id}`,
        storageState: { cookies: [{ name: 'session', value: `cookie-${id}` }], origins: [] },
      }),
    )
    writeFileSync(join(runDir, id, 'state', 'summary.md'), `### Phase of ${id}\n\nDone.`)
  }
  writeFileSync(join(runDir, 'scenario.json'), JSON.stringify(withoutSecrets(scenario)))
  const testers = [
    { id: 'claire', persona },
    { id: 'marc', persona },
  ]
  const state = (p: Record<string, { id: string; state: string }[]>): RunState => ({
    events: [
      { name: 'order.placed', from: 'claire', key: '1001', data: { pw: 'hunter2-pass' }, at: 'x' },
    ],
    passed: p,
    spent: { claire: 0.4, marc: 0.3 },
    priorCostUsd: 0,
  })
  const mails = [
    {
      from: 'shop@x',
      to: ['claire@testers.local'],
      subject: 'Order',
      date: 'd',
      text: 'Your password: hunter2-pass',
    },
  ]
  // The app's snapshot: a URL step whose response is kept for the restore.
  const shop = createServer((req, res) =>
    res.end(`{"orders":[1001],"header":"${req.headers['x-key']}"}`),
  )
  await new Promise<void>((r) => shop.listen(0, r))
  const resolveUrl = (u: string) =>
    u.replace('shop:3000', `localhost:${(shop.address() as AddressInfo).port}`)
  const snapshot = (dir: string) =>
    runSteps(scenario.target.snapshot, {
      cwd: runsDir,
      env: {},
      resolveUrl,
      bodies: { save: (n, text) => writeFileSync(join(dir, `body-${n}`), text) },
    })
  const secrets = scenarioSecrets(scenario)
  const common = { runDir, testers, mails, secrets, snapshot }
  await writeCheckpoint({
    ...common,
    tester: 'claire',
    phase: 'order',
    state: state({ claire: passed.claire }),
  })
  await new Promise((r) => setTimeout(r, 5))
  await writeCheckpoint({ ...common, tester: 'marc', phase: 'process', state: state(passed) })
  shop.close()
  writeFileSync(
    join(runDir, 'run.json'),
    JSON.stringify({
      results: {
        claire: {
          phases: [
            { id: 'order', state: 'done' },
            { id: 'follow-up', state: 'done', verdict: 'failed' },
          ],
        },
        marc: { phases: [{ id: 'process', state: 'done' }] },
      },
      phases: [
        { tester: 'claire', phase: 'order', state: 'done', at: '2026-12-11T10:01:00Z' },
        { tester: 'marc', phase: 'process', state: 'done', at: '2026-12-11T10:02:00Z' },
        { tester: 'claire', phase: 'follow-up', state: 'done', at: '2026-12-11T10:03:00Z' },
      ],
    }),
  )
  return { runsDir, runDir }
}

test('a checkpoint keeps app, browsers, events, mail and cost, with no secret in clear', async () => {
  const { runDir } = await fakeRun()
  const dir = join(runDir, 'checkpoints', 'marc', 'process')
  const files = [
    'meta.json',
    'events.json',
    'mails.json',
    'app/body-0',
    'testers/claire/storage-state.json',
    'testers/claire/browser.json',
    'testers/claire/summary.md',
    'testers/claire/memory.md',
  ]
  for (const f of files) assert.ok(existsSync(join(dir, f)), f)
  // Session cookies and everything else: this user only, folders 0700.
  assert.equal(statSync(join(dir, 'testers/claire/storage-state.json')).mode & 0o777, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(readFileSync(join(runDir, 'checkpoints', '.gitignore'), 'utf8'), '*\n')
  const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
  assert.ok(!all.includes('hunter2-pass'), 'credential value written in clear')
  assert.match(all, /<secret>/)
  assert.match(
    readFileSync(join(dir, 'testers/claire/storage-state.json'), 'utf8'),
    /cookie-claire/,
  )
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'testers/marc/browser.json'), 'utf8')), {
    url: 'http://shop:3000/marc',
  })
  // The snapshot URL got its header; its response is the app's dump.
  assert.match(readFileSync(join(dir, 'app/body-0'), 'utf8'), /"orders":\[1001\]/)
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
  assert.equal(meta.app, 'saved')
  assert.equal(meta.cost.totalUsd, 0.7)
  assert.deepEqual(Object.keys(meta.passed), ['claire', 'marc'])
  assert.equal(JSON.parse(readFileSync(join(dir, 'events.json'), 'utf8'))[0].key, '1001')
  // The agent can never read its own session cookies.
  const dirs = { persona: '/persona', out: '/run-out', memory: '/persona/memory' }
  assert.equal(isToolAllowed('Read', { file_path: '/run-out/state/state.json' }, dirs), false)
  assert.equal(
    isToolAllowed('Read', { file_path: '/run-out/resume/storage-state.json' }, dirs),
    false,
  )
  assert.equal(isToolAllowed('Read', { file_path: '/run-out/report.md' }, dirs), true)
})

test('resume picks the last checkpoint before the phase, and --from-last-failure finds it', async () => {
  const { runDir } = await fakeRun()
  const list = listCheckpoints(runDir)
  assert.deepEqual(
    list.map((c) => c.name),
    ['claire/order', 'marc/process'],
  )
  assert.equal(checkpointBefore(list, 'claire', 'follow-up')?.name, 'marc/process')
  assert.equal(checkpointBefore(list, 'marc', 'process')?.name, 'claire/order')
  assert.equal(checkpointBefore(list, 'claire', 'order'), undefined)
  assert.equal(
    firstFailure(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))),
    'claire/follow-up',
  )
  const plan = planResume(runDir, scenario, 'last-failure')
  assert.deepEqual(
    [plan.tester, plan.phase, plan.checkpoint.name],
    ['claire', 'follow-up', 'marc/process'],
  )
  assert.equal(planResume(runDir, scenario, 'process').checkpoint.name, 'claire/order')
  assert.throws(() => planResume(runDir, scenario, 'claire/order'), /No checkpoint before/)
  assert.throws(() => planResume(runDir, scenario, 'nope'), /No phase "nope"/)
})

test('a resume installs the checkpoint in the new run, linked to the old one', async () => {
  const { runsDir, runDir } = await fakeRun()
  const newRun = join(runsDir, '2026-12-11T11-00-00')
  mkdirSync(newRun)
  writeFileSync(join(newRun, 'scenario.json'), '{}')
  const plan = planResume(runDir, scenario, 'last-failure')
  const resumes = installResume({
    checkpoint: plan.checkpoint,
    fromRun: '2026-12-11T10-00-00',
    newRunDir: newRun,
    testers: ['claire', 'marc'],
    target: plan,
    only: false,
  })
  assert.deepEqual(
    resumes.claire?.passed.map((p) => p.id),
    ['order'],
  )
  assert.equal(resumes.claire?.url, 'http://shop:3000/claire')
  assert.match(resumes.claire?.summary ?? '', /Phase of claire/)
  assert.match(resumes.claire?.memory ?? '', /<secret>/)
  assert.equal(statSync(join(newRun, 'claire/resume/storage-state.json')).mode & 0o777, 0o600)
  const resume = JSON.parse(readFileSync(join(newRun, 'resume/resume.json'), 'utf8'))
  assert.deepEqual(resume.from, { run: '2026-12-11T10-00-00', checkpoint: 'marc/process' })
  assert.equal(resume.target, 'claire/follow-up')
  assert.equal(resume.priorCostUsd, 0.7)
  assert.equal(resume.events.length, 1)
  assert.equal(resume.mails.length, 1)
  // The history shows the new run as a resume of the old one.
  const runs = listRuns(runsDir)
  assert.equal(
    runs.find((r) => r.id === '2026-12-11T11-00-00')?.resumedFrom?.run,
    '2026-12-11T10-00-00',
  )
  assert.equal(runs.find((r) => r.id === '2026-12-11T10-00-00')?.checkpoints, 2)
})

test('--only replays one phase: passed phases are restored, the others are not played', () => {
  const phases = [{ id: 'order' }, { id: 'follow-up' }, { id: 'review' }]
  const passedOrder = [{ id: 'order', state: 'done' }]
  assert.deepEqual(
    [...phasePlan(phases, { passed: passedOrder, only: 'follow-up' })],
    [
      ['order', 'restored'],
      ['follow-up', 'play'],
      ['review', 'skip'],
    ],
  )
  // A tester that does not own the phase plays nothing (and so spends nothing).
  assert.ok(![...phasePlan(phases, { passed: passedOrder, only: '' }).values()].includes('play'))
  // A plain resume plays everything that had not passed.
  assert.deepEqual(
    [...phasePlan(phases, { passed: passedOrder }).values()],
    ['restored', 'play', 'play'],
  )
  assert.deepEqual([...phasePlan(phases, undefined).values()], ['play', 'play', 'play'])
})

test('target.restore sends back what target.snapshot got', async () => {
  const got: { body: string; url: string }[] = []
  const app = createServer(async (req: IncomingMessage, res) => {
    let body = ''
    for await (const c of req) body += c
    got.push({ body, url: req.url ?? '' })
    res.end(req.url === '/snap' ? '{"state":42}' : 'ok')
  })
  await new Promise<void>((r) => app.listen(0, r))
  const base = `http://localhost:${(app.address() as AddressInfo).port}`
  const saved = new Map<number, string>()
  const steps = (list: string) =>
    parseScenario(`
name: s
target: { allowedOrigins: [${base}], ${list} }
testers: [{ id: a, persona: p, startUrl: ${base}/, phases: [{ id: x, mission: m }] }]
`).target
  const t = steps(`snapshot: [{ url: ${base}/snap }], restore: [{ url: ${base}/restore }]`)
  assert.ok(
    (await runSteps(t.snapshot, { cwd: '.', env: {}, bodies: { save: (n, s) => saved.set(n, s) } }))
      .ok,
  )
  assert.ok(
    (await runSteps(t.restore, { cwd: '.', env: {}, bodies: { load: (n) => saved.get(n) } })).ok,
  )
  app.close()
  assert.deepEqual(got.at(-1), { body: '{"state":42}', url: '/restore' })
  // 0.3 scenarios need neither: the defaults are empty and withoutSecrets masks headers.
  assert.deepEqual(steps('').snapshot, [])
  assert.deepEqual(withoutSecrets(scenario).target.snapshot[0], {
    ...scenario.target.snapshot[0],
    headers: { 'x-key': '<secret>' },
  })
})

test('a resumed orchestrator replays events, passed phases and mail, then checkpoints', async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), 'rolecall-'))
  writeFileSync(
    join(runDir, 'scenario.json'),
    JSON.stringify({ ...withoutSecrets(scenario), file: 'x', dir: 'x' }),
  )
  mkdirSync(join(runDir, 'resume'))
  writeFileSync(
    join(runDir, 'resume', 'resume.json'),
    JSON.stringify({
      from: { run: 'old', checkpoint: 'marc/process' },
      target: 'claire/follow-up',
      only: false,
      priorCostUsd: 0.7,
      passed,
      events: [
        { name: 'order.placed', from: 'claire', key: '1001', data: {}, at: '2026-12-11T10:00:00Z' },
        { name: 'order.shipped', from: 'marc', key: '1001', data: {}, at: '2026-12-11T10:01:00Z' },
      ],
      mails: [
        {
          from: 'shop@x',
          to: ['claire@testers.local'],
          subject: 'Shipped',
          date: 'd',
          text: 'Track it',
        },
      ],
    }),
  )
  const smtp = fakeSmtp()
  await new Promise<void>((r) => smtp.server.listen(0, r))
  t.after(() => smtp.server.close())
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, () => {
      const p = (s.address() as AddressInfo).port
      s.close(() => r(p))
    })
  })
  const child = spawn('node', ['src/orchestrator/server.ts'], {
    env: {
      ...process.env,
      RUN_DIR: runDir,
      PORT: String(port),
      RELAY_PORT: '0',
      ROLECALL_TOKENS: JSON.stringify({ claire: 'token-c', marc: 'token-m' }),
      ROLECALL_ADMIN_TOKEN: 'token-admin',
      MAILPIT_URL: 'http://localhost:1',
      MAILPIT_SMTP_PORT: String((smtp.server.address() as AddressInfo).port),
      ANTHROPIC_API_KEY: 'k',
    },
    stdio: 'ignore',
  })
  t.after(() => child.kill())
  const call = async (path: string, token: string, payload?: unknown) => {
    for (let i = 0; ; i++)
      try {
        const res = await fetch(`http://localhost:${port}${path}`, {
          method: payload === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        })
        return (await res.json()) as Record<string, unknown>
      } catch (error) {
        if (i > 50) throw error
        await new Promise((r) => setTimeout(r, 100))
      }
  }
  // Testers start once the mail is back in Mailpit.
  assert.deepEqual(await call('/start', 'token-c'), { started: true })
  assert.equal(smtp.received[0]?.commands[2], 'RCPT TO:<claire@testers.local>')
  // claire's follow-up gets its shipping notice at once, with the same key.
  const wait = await call('/wait', 'token-c', {
    wanted: [{ name: 'order.shipped', key: '1001' }],
    timeoutMs: 1000,
  })
  assert.equal(wait.ok, true)
  // follow-up passes: the CLI is asked for a checkpoint, and /state has every passed phase.
  const done = call('/testers/claire/phase', 'token-c', {
    phase: 'follow-up',
    state: 'done',
    verdict: 'passed',
    checkpoint: true,
  })
  const { hook } = (await call('/hooks/next', 'token-admin')) as {
    hook: { id: number; kind: string }
  }
  assert.equal(hook.kind, 'checkpoint')
  const state = (await call('/state', 'token-admin')) as unknown as RunState
  assert.deepEqual(
    state.passed.claire?.map((p) => p.id),
    ['order', 'follow-up'],
  )
  assert.equal(state.priorCostUsd, 0.7)
  assert.equal(state.events.length, 2)
  await call(`/hooks/${hook.id}`, 'token-admin', { ok: true })
  assert.equal((await done).ok, true)
  const live = readFileSync(join(runDir, 'live.jsonl'), 'utf8')
  assert.match(live, /"resumedFrom":\{"run":"old"/)
  assert.match(live, /"type":"checkpoint","tester":"claire","phase":"follow-up","ok":true/)
  assert.match(live, /"state":"restored"/)
})

test('the dashboard resumes a finished run from a phase that has a checkpoint', async () => {
  const { runsDir } = await fakeRun()
  const started: unknown[] = []
  const ctx = {
    token: 'tok',
    runsDir,
    resume: (run: string, from: string, only: boolean) => {
      started.push({ run, from, only })
      return 'log'
    },
  }
  const server = createServer((req, res) =>
    handleDashboard(req, res, new URL(req.url ?? '/', 'http://x'), ctx),
  )
  await new Promise<void>((r) => server.listen(0, r))
  const base = `http://localhost:${(server.address() as AddressInfo).port}/dash/runs/2026-12-11T10-00-00`
  const post = (body: unknown, auth = true) =>
    fetch(`${base}/resume${auth ? '' : '?token=tok'}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth ? { authorization: 'Bearer tok' } : {}),
      },
      body: JSON.stringify(body),
    })
  const info = await fetch(`${base}/checkpoints?token=tok`).then((r) => r.json())
  assert.equal(info.canResume, true)
  assert.deepEqual(info.resumable, ['claire/follow-up', 'marc/process'])
  assert.equal(info.checkpoints.length, 2)
  assert.equal((await post({ from: 'claire/order' })).status, 400)
  assert.equal((await post({ from: 'claire/follow-up' }, false)).status, 404)
  assert.equal((await post({ from: 'claire/follow-up', only: true })).status, 202)
  server.close()
  assert.deepEqual(started, [{ run: '2026-12-11T10-00-00', from: 'claire/follow-up', only: true }])
})
