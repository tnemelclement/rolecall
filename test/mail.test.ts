import assert from 'node:assert/strict'
import { test } from 'node:test'
import { section } from '../src/orchestrator/summary.ts'
import { toSessionRecorderEvents } from '../src/tester/export.ts'
import { extractLinks, extractOtp } from '../src/tester/mail.ts'

test('OTP next to a keyword wins over other numbers', () => {
  assert.equal(extractOtp('Order 123456 shipped. Your login code is 482913.'), '482913')
  assert.equal(extractOtp('Verification code: AB12CD'), 'AB12CD')
  assert.equal(extractOtp('Use 739204 to sign in'), '739204')
  assert.equal(extractOtp('Call 01-23-45-67-89, see you'), null)
})

test('links come from the text and the HTML, decoded and deduplicated', () => {
  const links = extractLinks(
    'Track: http://shop:3000/orders/1?token=a&b=1',
    '<a href="http://shop:3000/orders/1?token=a&amp;b=1">x</a> <a href="mailto:x@y">m</a>',
  )
  assert.deepEqual(links, ['http://shop:3000/orders/1?token=a&b=1'])
})

test('a report section is extracted up to the next heading', () => {
  const md = '## Run\nok\n## Bugs\n- zero total\n- broken link\n## UX frictions\n- none'
  assert.equal(section(md, /bug/i), '- zero total\n- broken link')
  assert.equal(section(md, /missing/i), '')
})

test('the timeline maps to Session Recorder events in time order', () => {
  const events = toSessionRecorderEvents(
    'ses',
    [
      {
        t: 10,
        kind: 'tool',
        tool: 'mcp__playwright__browser_navigate',
        input: { url: 'http://shop:3000/' },
      },
      { t: 5, kind: 'say', text: 'Let me look around.' },
      {
        t: 20,
        kind: 'tool',
        tool: 'mcp__playwright__browser_take_screenshot',
        input: { filename: 'a.png' },
      },
    ],
    [{ kind: 'bug', text: 'Total is zero', at: 15 }],
    () => 'screenshots/001-0000.png',
  )
  assert.deepEqual(
    events.map((e) => e.type),
    ['voice-segment', 'nav', 'error', 'screenshot'],
  )
})
