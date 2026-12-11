import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { handleDashboard, listRuns, runEvents } from '../src/dashboard/server.ts'
import { describeAction, feedText } from '../src/tester/feed.ts'

test('the feed never shows a secret value', () => {
  assert.equal(
    feedText('I type hunter2-pass into the field', ['hunter2-pass']),
    'I type <secret> into the field',
  )
  assert.equal(
    feedText(
      describeAction('mcp__playwright__browser_type', {
        element: 'Password',
        text: 'hunter2-pass',
      }),
      ['hunter2-pass'],
    ),
    'Type into “Password”',
  )
  assert.equal(
    describeAction('mcp__tester__wait_for_email', { subjectContains: 'Confirm' }),
    'Wait for the email “Confirm”',
  )
  assert.equal(
    describeAction('mcp__playwright__browser_click', { target: 'f3e15' }),
    'Click an element',
  )
  assert.equal(
    feedText('Open http://shop:3000/orders/1?token=abc now', []),
    'Open http://shop:3000/orders/1 now',
  )
  assert.equal(feedText('x'.repeat(500), []).length, 280)
})

test('history: lists runs, replays old ones, serves only images and reports', async (t) => {
  const runs = mkdtempSync(join(tmpdir(), 'rolecall-runs-'))
  const id = '2026-12-11T10-00-00'
  mkdirSync(join(runs, id, 'claire', 'frames'), { recursive: true })
  writeFileSync(join(runs, id, 'scenario.json'), JSON.stringify({ name: 'demo-shop' }))
  writeFileSync(
    join(runs, id, 'run.json'),
    JSON.stringify({
      startedAt: '2026-12-11T10:00:00.000Z',
      endedAt: '2026-12-11T10:02:00.000Z',
      reason: 'all testers done',
      results: { claire: { status: 'completed', costUsd: 0.2, phases: [{ verdict: 'failed' }] } },
      events: [{ name: 'order.placed', from: 'claire', at: '2026-12-11T10:01:00.000Z' }],
      phases: [],
    }),
  )
  writeFileSync(join(runs, id, 'claire', 'frames', '1.jpg'), 'jpeg')
  writeFileSync(join(runs, 'secret.env'), 'X=1')
  const [run] = listRuns(runs)
  assert.deepEqual([run?.id, run?.failed, run?.costUsd, run?.replay], [id, true, 0.2, false])
  assert.deepEqual(
    runEvents(join(runs, id)).map((e) => e.type),
    ['run', 'bus', 'done', 'end'],
  )

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    handleDashboard(req, res, url, { token: 'admin', runsDir: runs })
  }).listen(0)
  t.after(() => server.close())
  const base = `http://localhost:${(server.address() as AddressInfo).port}`
  const status = (path: string) => fetch(`${base}${path}`).then((r) => r.status)
  assert.equal(await status(`/dash/runs/${id}/file/claire/frames/1.jpg?token=admin`), 200)
  assert.equal(await status(`/dash/runs/${id}/file/claire/frames/1.jpg?token=nope`), 401)
  assert.equal(await status(`/dash/runs/${id}/file/run.json?token=admin`), 404)
  assert.equal(await status(`/dash/runs/${id}/file/..%2Fsecret.env?token=admin`), 404)
  assert.equal(await status('/dash/stream?token=admin'), 404)
})
