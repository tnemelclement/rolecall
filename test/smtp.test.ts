import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { Mailbox, smtpMessage, smtpSend } from '../src/tester/mail.ts'
import { fakeSmtp } from './fake-smtp.ts'

/** Testers mail each other over SMTP: Mailpit's HTTP send API is locked once it has a password. */

const body = (data: string) =>
  Buffer.from(data.split('\r\n\r\n')[1] ?? '', 'base64').toString('utf8')

test('a tester mail goes out over SMTP, UTF-8 intact, no header injection', async (t) => {
  const { server, received } = fakeSmtp()
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => server.close())
  const port = (server.address() as AddressInfo).port
  const box = new Mailbox('http://127.0.0.1:1', 'a@testers.local', 'rolecall:pw', port)
  await box.send('b@testers.local', 'Commande prête\r\nBcc: x@evil.test', 'Bonjour,\n.\nÀ bientôt')
  const [mail] = received
  assert.deepEqual(mail?.commands.slice(0, 4), [
    'EHLO orchestrator',
    'MAIL FROM:<a@testers.local>',
    'RCPT TO:<b@testers.local>',
    'DATA',
  ])
  assert.equal(body(mail?.data ?? ''), 'Bonjour,\n.\nÀ bientôt')
  assert.doesNotMatch(mail?.data ?? '', /^Bcc:/m)
  const subject = mail?.data.match(/^Subject: =\?UTF-8\?B\?(.+)\?=$/m)?.[1] ?? ''
  assert.equal(Buffer.from(subject, 'base64').toString('utf8'), 'Commande prête Bcc: x@evil.test')
})

test('an SMTP refusal is an error, not a silent drop', async (t) => {
  const { server } = fakeSmtp()
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => server.close())
  const smtp = { host: '127.0.0.1', port: (server.address() as AddressInfo).port }
  await assert.rejects(
    smtpSend(smtp, {
      from: 'a@testers.local',
      to: 'reject@testers.local',
      subject: 's',
      text: 't',
    }),
    /550/,
  )
})

test('the message is plain text in base64 lines of 76 characters at most', () => {
  const raw = smtpMessage({ from: 'a@x', to: 'b@x', subject: 's', text: 'x'.repeat(500) })
  const lines = raw.split('\r\n\r\n')[1]?.split('\r\n') ?? []
  assert.ok(lines.length > 1 && lines.every((l) => l.length <= 76))
  assert.match(raw, /^Content-Type: text\/plain; charset=utf-8$/m)
})
