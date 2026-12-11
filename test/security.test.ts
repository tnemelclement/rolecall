import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isRelayPath, relayHeaders } from '../src/orchestrator/auth-relay.ts'
import { waitForEvents } from '../src/tester/bus-client.ts'
import { BROWSER_TOOLS, isToolAllowed, secretsDotenv } from '../src/tester/policy.ts'

const dirs = { persona: '/persona', out: '/run-out', memory: '/persona/memory' }

test('browser tools outside the list are refused, code execution first', () => {
  for (const t of ['browser_run_code_unsafe', 'browser_evaluate', 'browser_network_requests'])
    assert.equal(isToolAllowed(`mcp__playwright__${t}`, {}, dirs), false, t)
  assert.equal(isToolAllowed('mcp__playwright__browser_some_future_tool', {}, dirs), false)
  assert.equal(isToolAllowed('mcp__playwright__browser_click', {}, dirs), true)
  assert.equal(
    BROWSER_TOOLS.some((t) => /evaluate|run_code/.test(t)),
    false,
  )
})

test('no shell, no web, and file access limited to the persona and own output', () => {
  for (const t of ['Bash', 'WebFetch', 'WebSearch', 'Task'])
    assert.equal(isToolAllowed(t, {}, dirs), false, t)
  assert.equal(isToolAllowed('Read', { file_path: '/proc/1/environ' }, dirs), false)
  assert.equal(isToolAllowed('Read', { file_path: '/persona/../proc/1/environ' }, dirs), false)
  assert.equal(isToolAllowed('Read', { file_path: '/persona/persona.md' }, dirs), true)
  assert.equal(isToolAllowed('Write', { file_path: '/persona/persona.md' }, dirs), false)
  assert.equal(isToolAllowed('Write', { file_path: '/persona/memory/notes.md' }, dirs), true)
})

test('the relay only forwards the Messages API', () => {
  assert.equal(isRelayPath('/v1/messages'), true)
  assert.equal(isRelayPath('/v1/messages?beta=true'), true)
  assert.equal(isRelayPath('/v1/messages/count_tokens'), true)
  assert.equal(isRelayPath('/v1/files'), false)
  assert.equal(isRelayPath('/v1/messages/../files'), false)
})

test('the relay swaps the placeholder for the real credential', () => {
  const apiKey = relayHeaders(
    { 'x-api-key': 'placeholder', authorization: 'Bearer x', host: 'orchestrator:4002' },
    { kind: 'apiKey', value: 'real-key' },
  )
  assert.equal(apiKey['x-api-key'], 'real-key')
  assert.equal(apiKey.authorization, undefined)
  assert.equal(apiKey.host, 'api.anthropic.com')
  const token = relayHeaders(
    { authorization: 'Bearer placeholder' },
    { kind: 'oauthToken', value: 'real-token' },
  )
  assert.equal(token.authorization, 'Bearer real-token')
  assert.equal(token['x-api-key'], undefined)
})

test('secrets are written as a quoted dotenv file', () => {
  assert.equal(secretsDotenv({ PASSWORD: 'a"b\\c\nd' }), 'PASSWORD="a\\"b\\\\c\\nd"\n')
})

test('waiting longer than one long-poll keeps polling until the event comes', async () => {
  let calls = 0
  const fakeFetch = (async () => {
    calls++
    const body =
      calls < 3 ? { ok: false, reason: 'timeout', missing: ['e'] } : { ok: true, events: [] }
    return new Response(JSON.stringify(body))
  }) as typeof fetch
  const result = await waitForEvents('http://o', ['e'], 60_000, fakeFetch)
  assert.equal(result.ok, true)
  assert.equal(calls, 3)
})

test('a "never" answer stops the wait at once', async () => {
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ ok: false, reason: 'never', missing: ['e'] }))) as typeof fetch
  const result = await waitForEvents('http://o', ['e'], 60_000, fakeFetch)
  assert.equal(!result.ok && result.reason, 'never')
})
