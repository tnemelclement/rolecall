import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installResume, listCheckpoints, writeCheckpoint } from '../src/checkpoint.ts'
import { devlogEvents, Live } from '../src/orchestrator/live.ts'
import { renderSummary } from '../src/orchestrator/summary.ts'
import { parseScenario } from '../src/scenario.ts'
import {
  DevLog,
  errorLine,
  MASK,
  maskBody,
  maskHeaders,
  maskText,
  maskUrl,
  readJsonl,
} from '../src/tester/devlog.ts'
import { testerTools } from '../src/tester/tools.ts'

const PASSWORD = 'S3cr3t Passw0rd!'
const OTP = '482913'
const COOKIE = 'sess-abcdef123456'
const BEARER = 'eyJhbGciOiJIUzI1NiJ9.payload123.sig456'
const QUERY_TOKEN = 'qtok-998877aa'
const ALL_SECRETS = [
  PASSWORD,
  encodeURIComponent(PASSWORD),
  encodeURIComponent(PASSWORD).replaceAll('%20', '+'),
  OTP,
  COOKIE,
  BEARER,
  QUERY_TOKEN,
]

const tmp = () => mkdtempSync(join(tmpdir(), 'rolecall-devlog-'))

/** Raw lines as devtools.ts writes them, with the secrets everywhere a page can put them. */
function rawLines(at: number): Record<string, unknown>[] {
  return [
    {
      at,
      page: `http://shop:3000/login?next=/&token=${QUERY_TOKEN}`,
      kind: 'console',
      level: 'log',
      text: `debug: logging in with ${PASSWORD} and code ${OTP}`,
    },
    {
      at: at + 10,
      page: 'http://shop:3000/product/mug',
      kind: 'rejection',
      level: 'error',
      text: 'Uncaught (in promise) Error: recommendations: HTTP 500',
      stack: `at load (http://shop:3000/app.js?access_token=${QUERY_TOKEN}:1:2)`,
    },
    {
      at: at + 20,
      page: 'http://shop:3000/product/mug',
      kind: 'network',
      startedAt: at + 5,
      method: 'POST',
      url: `http://shop:3000/api/recommendations?product=mug&token=${QUERY_TOKEN}&otp=${OTP}`,
      type: 'Fetch',
      ms: 12,
      size: 64,
      status: 500,
      statusText: 'Internal Server Error',
      mimeType: 'application/json',
      requestHeaders: {
        Authorization: `Bearer ${BEARER}`,
        Cookie: `session=${COOKIE}`,
        'Content-Type': 'application/json',
        'X-Debug': `pw=${PASSWORD}`,
      },
      responseHeaders: {
        'Set-Cookie': `session=${COOKIE}; HttpOnly`,
        'content-type': 'application/json',
      },
      requestBody: JSON.stringify({ email: 'claire@testers.local', password: PASSWORD, otp: OTP }),
      responseBody: JSON.stringify({ error: 'recommendation engine unavailable', session: COOKIE }),
    },
    {
      at: at + 30,
      page: 'http://shop:3000/login',
      kind: 'network',
      startedAt: at + 25,
      method: 'POST',
      url: 'http://shop:3000/login',
      type: 'Document',
      ms: 8,
      size: 0,
      status: 303,
      statusText: 'See Other',
      requestHeaders: { 'Content-Type': 'application/x-www-form-urlencoded' },
      requestBody: `email=claire%40testers.local&password=${encodeURIComponent(PASSWORD).replaceAll('%20', '+')}`,
    },
    {
      at: at + 40,
      page: 'http://shop:3000/',
      kind: 'network',
      startedAt: at + 35,
      method: 'GET',
      url: 'https://cdn.example.com/lib.js',
      type: 'Script',
      ms: 3,
      size: 0,
      error: 'net::ERR_TUNNEL_CONNECTION_FAILED',
      requestHeaders: {},
    },
    {
      at: at + 50,
      page: 'http://shop:3000/',
      kind: 'network',
      startedAt: at + 45,
      method: 'GET',
      url: 'http://shop:3000/aborted',
      ms: 1,
      size: 0,
      error: 'net::ERR_ABORTED',
      canceled: true,
      requestHeaders: {},
    },
    // Never captured: the agent's own traffic.
    {
      at: at + 60,
      page: '',
      kind: 'network',
      startedAt: at + 55,
      method: 'POST',
      url: 'http://orchestrator:4002/v1/messages',
      ms: 1,
      size: 0,
      status: 200,
      requestHeaders: { 'x-api-key': BEARER },
    },
  ]
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? filesUnder(p) : [p]
  })
}

test('masking: headers, URLs, bodies and free text', () => {
  assert.deepEqual(
    maskHeaders(
      {
        Authorization: 'Bearer x',
        cookie: 'a=b',
        'Set-Cookie': 'a=b',
        'X-CSRF-Token': 't',
        Accept: '*/*',
      },
      [],
    ),
    { Authorization: MASK, cookie: MASK, 'Set-Cookie': MASK, 'X-CSRF-Token': MASK, Accept: '*/*' },
  )
  assert.equal(
    maskUrl('http://shop:3000/a?product=mug&token=abc&code=123456#access_token=xyz', []),
    `http://shop:3000/a?product=mug&token=${MASK}&code=${MASK}#access_token=${MASK}`,
  )
  assert.equal(
    maskUrl('http://shop:3000/reset/hunter22', ['hunter22']),
    'http://shop:3000/reset/<secret>',
  )
  assert.equal(
    maskBody('{"user":{"email":"a@b","password":"p","otp":"1"}}', []),
    `{"user":{"email":"a@b","password":"${MASK}","otp":"${MASK}"}}`,
  )
  assert.equal(maskBody('email=a&passwd=x', []), `email=a&passwd=${MASK}`)
  assert.equal(
    maskText('token: abc123 and Bearer abcdefghijkl', []),
    `token: ${MASK} and Bearer ${MASK}`,
  )
})

test('a known secret never reaches the run folder or the dashboard stream', async () => {
  const runDir = tmp()
  const outDir = join(runDir, 'claire')
  mkdirSync(outDir)
  const raw = join(tmp(), 'raw.jsonl')
  const startedAt = Date.now()
  const otps: string[] = []
  const log = new DevLog({
    outDir,
    startedAt,
    secrets: () => [PASSWORD, ...otps],
    skipHosts: ['orchestrator'],
  })
  // The dashboard: a page subscribed to the live stream, and live.jsonl for the replay.
  const live = new Live(runDir, startedAt)
  let stream = ''
  let closePage = () => {}
  live.subscribe({
    writeHead: () => {},
    write: (s: string) => {
      stream += s
      return true
    },
    on: (_: string, fn: () => void) => {
      closePage = fn
    },
  } as unknown as ServerResponse)

  otps.push(OTP) // read in a mail by the tester
  const lines = rawLines(startedAt)
  // Written in two goes, the second line cut in the middle: pump only takes whole lines.
  const text = lines.map((l) => JSON.stringify(l)).join('\n')
  const cut = text.indexOf('\n') + 20
  appendFileSync(raw, text.slice(0, cut))
  log.pump(raw)
  appendFileSync(raw, `${text.slice(cut)}\n`)
  log.pump(raw)
  for (const { type, ...e } of devlogEvents('claire', log.drain())) live.push(type, e)
  writeFileSync(join(outDir, 'report.md'), log.finish('test'))
  writeFileSync(
    join(runDir, 'summary.md'),
    renderSummary({
      scenario: parseScenario(
        'name: s\ntarget: { allowedOrigins: [http://shop:3000] }\ntesters: [{ id: claire, persona: p, startUrl: http://shop:3000/, phases: [{ id: a, mission: m }] }]',
      ) as never,
      startedAt: new Date(),
      endedAt: new Date(),
      results: new Map(),
      events: [],
      reports: new Map([['claire', readFileSync(join(outDir, 'report.md'), 'utf8')]]),
      reason: 'test',
    }),
  )

  const files = filesUnder(runDir)
  assert.ok(files.some((f) => f.endsWith('network.har')))
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    for (const secret of ALL_SECRETS)
      assert.ok(!content.includes(secret), `${secret} found in ${file.slice(runDir.length)}`)
  }
  closePage()
  for (const secret of ALL_SECRETS) assert.ok(!stream.includes(secret), `${secret} in the stream`)

  // What must still be there: the failing request, the rejection, in files and stream.
  const network = readJsonl<{ url: string; status?: number; failed: boolean }>(
    join(outDir, 'network.jsonl'),
  )
  assert.equal(network.length, 4, 'the orchestrator request is not captured')
  assert.ok(!network.some((n) => n.url.includes('orchestrator')))
  assert.deepEqual(
    network.map((n) => n.failed),
    [true, false, true, false],
    '500 and proxy refusal fail, a redirect and an aborted request do not',
  )
  assert.match(stream, /"type":"net".*"status":500/)
  assert.match(stream, /"type":"console".*Uncaught \(in promise\)/)
  assert.match(
    readFileSync(join(runDir, 'summary.md'), 'utf8'),
    /## Console & network errors[\s\S]*HTTP 500/,
  )
  assert.match(readFileSync(join(outDir, 'report.md'), 'utf8'), /blocked by the egress proxy/)
})

test('network.har opens in the DevTools: HAR 1.2 with the masked requests', () => {
  const outDir = tmp()
  const raw = join(tmp(), 'raw.jsonl')
  const log = new DevLog({
    outDir,
    startedAt: Date.now(),
    secrets: () => [PASSWORD],
    skipHosts: [],
  })
  writeFileSync(
    raw,
    `${rawLines(Date.now())
      .map((l) => JSON.stringify(l))
      .join('\n')}\n`,
  )
  log.pump(raw)
  log.finish('test')
  const har = JSON.parse(readFileSync(join(outDir, 'network.har'), 'utf8'))
  assert.equal(har.log.version, '1.2')
  assert.equal(har.log.entries.length, 5)
  const failing = har.log.entries[0]
  assert.equal(failing.response.status, 500)
  assert.equal(failing.request.method, 'POST')
  assert.deepEqual(
    failing.request.headers.find((h: { name: string }) => h.name === 'Authorization'),
    {
      name: 'Authorization',
      value: MASK,
    },
  )
  assert.match(failing.response.content.text, /recommendation engine unavailable/)
  assert.ok(failing.request.queryString.some((q: { name: string }) => q.name === 'product'))
  assert.match(har.log.entries[2].response._error, /ERR_TUNNEL_CONNECTION_FAILED/)
})

test('a bug gets the browser errors of the 30 s before it, once; the agent can ask for them', async () => {
  const outDir = tmp()
  const raw = join(tmp(), 'raw.jsonl')
  const log = new DevLog({
    outDir,
    startedAt: Date.now() - 120_000,
    secrets: () => [],
    skipHosts: [],
  })
  const now = Date.now()
  const old = { ...rawLines(now)[1], at: now - 90_000, text: 'old error' }
  writeFileSync(raw, `${[old, ...rawLines(now)].map((l) => JSON.stringify(l)).join('\n')}\n`)
  log.pump(raw)
  const observations: { kind: string; text: string; errors?: string[] }[] = []
  const server = testerTools({
    mailbox: { address: 'claire@testers.local' },
    peers: {},
    emits: [],
    keyedEvents: [],
    emittedKeys: new Map(),
    expectations: () => [],
    onExpectations: () => {},
    observations,
    startedAt: Date.now(),
    browserErrors: (since?: number) => log.recentErrors(since).map(errorLine),
  } as never)
  type Handler = (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }>
  const tools = (
    server.instance as unknown as { _registeredTools: Record<string, { handler: Handler }> }
  )._registeredTools
  const call = async (name: string, args: unknown) =>
    (await (tools[name] as { handler: Handler }).handler(args, {})).content[0]?.text ?? ''

  const answer = await call('record_observation', { kind: 'bug', text: 'No recommendations shown' })
  assert.match(answer, /POST http:\/\/shop:3000\/api\/recommendations\?product=mug.* → 500/)
  const errors = observations[0]?.errors ?? []
  assert.equal(errors.length, 3, 'the rejection, the 500, the proxy refusal; not the old one')
  assert.match(
    errors[0] ?? '',
    /rejection on http:\/\/shop:3000\/product\/mug: Uncaught \(in promise\)[\s\S]*at load/,
  )
  await call('record_observation', { kind: 'bug', text: 'Same page, another bug' })
  assert.equal(observations[1]?.errors, undefined, 'errors already attached are not repeated')
  await call('record_observation', { kind: 'ux', text: 'Slow' })
  assert.equal(observations[2]?.errors, undefined)
  assert.match(await call('get_browser_errors', {}), /old error[\s\S]*HTTP 500/)
})

test('dashboard events: known fields only, strings cut short', () => {
  const [c, n] = devlogEvents('claire', {
    console: [{ level: 'error', kind: 'console', text: 'x'.repeat(5000), page: 'p', extra: 'no' }],
    network: [{ method: 'GET', url: 'u', status: 500, failed: true, requestHeaders: { a: 'b' } }],
  })
  assert.equal(c?.type, 'console')
  assert.equal((c as { text: string }).text.length, 600)
  assert.ok(!('extra' in (c ?? {})))
  assert.equal(n?.type, 'net')
  assert.ok(!('requestHeaders' in (n ?? {})))
  assert.deepEqual(devlogEvents('claire', { console: 'nope' }), [])
})

test('checkpoints keep the browser logs, and a resume starts from them', async () => {
  const runsDir = tmp()
  const runDir = join(runsDir, '2026-12-11T10-00-00')
  const persona = join(runsDir, 'persona')
  mkdirSync(join(persona, 'memory'), { recursive: true })
  mkdirSync(join(runDir, 'claire'), { recursive: true })
  writeFileSync(join(runDir, 'claire', 'console.jsonl'), `{"text":"boom ${PASSWORD}"}\n`)
  writeFileSync(
    join(runDir, 'claire', 'network.jsonl'),
    '{"url":"http://shop:3000/","failed":false}\n',
  )
  await writeCheckpoint({
    runDir,
    tester: 'claire',
    phase: 'order',
    testers: [{ id: 'claire', persona }],
    state: {
      events: [],
      passed: { claire: [{ id: 'order', state: 'done' }] },
      spent: {},
      priorCostUsd: 0,
    },
    mails: [],
    secrets: [PASSWORD],
  })
  const [checkpoint] = listCheckpoints(runDir)
  assert.ok(checkpoint)
  const saved = readFileSync(join(checkpoint.dir, 'testers', 'claire', 'console.jsonl'), 'utf8')
  assert.match(saved, /boom <secret>/)
  const newRun = join(runsDir, '2026-12-11T11-00-00')
  installResume({
    checkpoint,
    fromRun: '2026-12-11T10-00-00',
    newRunDir: newRun,
    testers: ['claire'],
    target: { tester: 'claire', phase: 'follow-up' },
    only: false,
  })
  assert.equal(readFileSync(join(newRun, 'claire', 'console.jsonl'), 'utf8'), saved)
  assert.match(readFileSync(join(newRun, 'claire', 'network.jsonl'), 'utf8'), /shop:3000/)
})

test('the CDP hook writes console, exceptions and one line per request', async () => {
  const dir = tmp()
  const handlers: Record<string, (p: unknown) => unknown> = {}
  const sent: string[] = []
  const cdp = {
    on: (event: string, fn: (p: unknown) => unknown) => {
      handlers[event] = fn
    },
    send: async (method: string) => {
      sent.push(method)
      return method === 'Network.getResponseBody'
        ? { body: 'x'.repeat(100), base64Encoded: false }
        : {}
    },
  }
  const page = {
    url: () => 'http://shop:3000/product/mug',
    context: () => ({ newCDPSession: async () => cdp }),
  }
  process.env.ROLECALL_DEVLOG_DIR = dir
  process.env.ROLECALL_ERROR_BODIES = '10'
  const hook = (await import('../src/tester/devtools.ts')).default
  await hook({ page } as never)
  assert.deepEqual(sent.sort(), ['Log.enable', 'Network.enable', 'Runtime.enable'])
  const emit = (e: string, p: unknown) => handlers[e]?.(p)
  emit('Runtime.consoleAPICalled', {
    type: 'error',
    args: [
      { type: 'string', value: 'Stock widget' },
      { type: 'number', value: 3 },
    ],
    stackTrace: {
      callFrames: [{ functionName: 'f', url: 'http://shop:3000/', lineNumber: 0, columnNumber: 4 }],
    },
  })
  emit('Runtime.consoleAPICalled', { type: 'debug', args: [] })
  emit('Runtime.exceptionThrown', {
    exceptionDetails: {
      text: 'Uncaught (in promise)',
      exception: { type: 'object', description: 'Error: boom\n    at g (x.js:1:1)' },
    },
  })
  const req = { url: 'http://shop:3000/api/r', method: 'POST', headers: {}, postData: '{"a":1}' }
  emit('Network.requestWillBeSent', {
    requestId: '1',
    request: req,
    type: 'Fetch',
    timestamp: 1,
    wallTime: 1000,
  })
  emit('Network.responseReceived', {
    requestId: '1',
    response: {
      url: req.url,
      status: 500,
      statusText: 'Internal Server Error',
      headers: {},
      mimeType: 'application/json',
    },
  })
  await emit('Network.loadingFinished', { requestId: '1', timestamp: 1.25, encodedDataLength: 42 })
  emit('Network.requestWillBeSent', {
    requestId: '2',
    request: { url: 'https://x.example/', method: 'GET', headers: {} },
    timestamp: 2,
    wallTime: 1001,
  })
  emit('Network.loadingFailed', {
    requestId: '2',
    timestamp: 2.1,
    errorText: 'net::ERR_NAME_NOT_RESOLVED',
  })
  emit('Network.requestWillBeSent', {
    requestId: '3',
    request: { url: 'data:image/png;base64,AA', method: 'GET', headers: {} },
    timestamp: 3,
    wallTime: 1002,
  })
  const lines = readJsonl<Record<string, unknown>>(join(dir, 'raw.jsonl'))
  assert.deepEqual(
    lines.map((l) => l.kind),
    ['console', 'rejection', 'network', 'network'],
  )
  assert.equal(lines[0]?.text, 'Stock widget 3')
  assert.match(String(lines[0]?.stack), /at f \(http:\/\/shop:3000\/:1:5\)/)
  assert.match(String(lines[1]?.text), /Uncaught \(in promise\) Error: boom/)
  assert.equal(lines[2]?.status, 500)
  assert.equal(lines[2]?.ms, 250)
  assert.equal(lines[2]?.responseBody, 'xxxxxxxxxx', 'error bodies cut at maxBodyBytes')
  assert.equal(lines[2]?.requestBody, '{"a":1}')
  assert.equal(lines[3]?.error, 'net::ERR_NAME_NOT_RESOLVED')
  delete process.env.ROLECALL_DEVLOG_DIR
  delete process.env.ROLECALL_ERROR_BODIES
})
