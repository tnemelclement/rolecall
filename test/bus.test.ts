import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Bus } from '../src/orchestrator/bus.ts'
import { isAllowed } from '../src/orchestrator/egress-proxy.ts'

const emitters = new Map([['order.placed', ['client']]])

test('a waiter is released when the event is emitted', async () => {
  const bus = new Bus(emitters)
  const waiting = bus.wait(['order.placed'], 1000)
  bus.emit('order.placed', 'client', { id: 7 })
  const result = await waiting
  assert.ok(result.ok)
  assert.deepEqual(result.events[0]?.data, { id: 7 })
})

test('an already emitted event releases at once', async () => {
  const bus = new Bus(emitters)
  bus.emit('order.placed', 'client', null)
  assert.equal((await bus.wait(['order.placed'], 1000)).ok, true)
})

test('a waiter fails fast when the only emitter finished without emitting', async () => {
  const bus = new Bus(emitters)
  const waiting = bus.wait(['order.placed'], 60_000)
  bus.finish('client')
  assert.deepEqual(await waiting, { ok: false, reason: 'never', missing: ['order.placed'] })
})

test('a waiter times out', async () => {
  const result = await new Bus(emitters).wait(['order.placed'], 10)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.reason, 'timeout')
})

test('the egress proxy only opens allowed hosts on 443', () => {
  assert.equal(isAllowed('api.anthropic.com:443', ['api.anthropic.com']), true)
  assert.equal(isAllowed('api.anthropic.com:80', ['api.anthropic.com']), false)
  assert.equal(isAllowed('evil.example:443', ['api.anthropic.com']), false)
})

test('a waiter fails fast when the emitting phase ended without emitting', async () => {
  const bus = new Bus(emitters)
  const waiting = bus.wait(['order.placed'], 60_000)
  bus.close('client', ['order.placed'])
  assert.equal((await waiting).ok, false)
})
