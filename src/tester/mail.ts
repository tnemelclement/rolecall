import { connect } from 'node:net'

/** Mailpit client (HTTP API to read, SMTP to send) and helpers to pull links and codes out of emails. */

export type MailSummary = {
  id: string
  from: string
  to: string[]
  subject: string
  date: string
  snippet: string
}

export type Mail = MailSummary & { text: string; links: string[]; otp: string | null }

type MailpitAddress = { Address: string; Name: string }
type MailpitSummary = {
  ID: string
  From: MailpitAddress
  To: MailpitAddress[]
  Subject: string
  Created: string
  Snippet: string
}
type MailpitMessage = MailpitSummary & { Date: string; Text: string; HTML: string }

export function extractLinks(text: string, html = ''): string[] {
  const hrefs = [...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1] ?? '')
  const bare = [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((m) => m[0])
  return [...new Set([...hrefs, ...bare].map((l) => l.replaceAll('&amp;', '&')))].filter((l) =>
    /^https?:\/\//.test(l),
  )
}

/** Finds a one-time code: a code next to a keyword first, then any lone 6-digit number. */
export function extractOtp(text: string): string | null {
  const keyword = text.match(
    /(?:code|otp|pin|verification|password|passcode)\b[^\n]{0,40}?\b([0-9]{4,8}|[A-Z0-9]{6,8})\b/i,
  )
  if (keyword?.[1] && /\d/.test(keyword[1])) return keyword[1]
  return text.match(/(?<![\d-])\d{6}(?![\d-])/)?.[0] ?? null
}

/** What the tester tools need from a mailbox. */
export type MailReader = {
  readonly address: string
  list(limit?: number): Promise<MailSummary[]>
  read(id: string): Promise<Mail>
  send(to: string, subject: string, text: string): Promise<void>
}

/** Polls until a mail matching `subjectContains` (or any new mail) arrives. */
export async function waitForMail(
  box: MailReader,
  subjectContains: string,
  timeoutMs: number,
  since: Date,
): Promise<Mail | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = (await box.list()).find(
      (m) =>
        new Date(m.date) >= since &&
        m.subject.toLowerCase().includes(subjectContains.toLowerCase()),
    )
    if (match) return box.read(match.id)
    await new Promise((r) => setTimeout(r, 2000))
  }
  return null
}

/**
 * Mailpit client for one address. Runs in the orchestrator, the only holder of Mailpit's
 * password: testers go through the orchestrator's /mail routes, scoped to their own address.
 */
export class Mailbox implements MailReader {
  private readonly baseUrl: string
  private readonly auth: string | undefined
  private readonly smtp: { host: string; port: number }
  readonly address: string

  /** @param auth Mailpit's "user:password"; @param smtpPort Mailpit's SMTP, on the same host */
  constructor(baseUrl: string, address: string, auth?: string, smtpPort = 1025) {
    this.baseUrl = baseUrl
    this.address = address
    this.smtp = { host: new URL(baseUrl).hostname, port: smtpPort }
    this.auth = auth ? `Basic ${Buffer.from(auth).toString('base64')}` : undefined
  }

  private async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    if (this.auth) headers.set('authorization', this.auth)
    const res = await fetch(`${this.baseUrl}/api/v1${path}`, { ...init, headers })
    if (!res.ok) throw new Error(`Mailpit ${path}: HTTP ${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }

  async list(limit = 20): Promise<MailSummary[]> {
    const query = encodeURIComponent(`to:"${this.address}"`)
    const { messages } = await this.api<{ messages: MailpitSummary[] }>(
      `/search?query=${query}&limit=${limit}`,
    )
    return messages.map((m) => ({
      id: m.ID,
      from: m.From.Address,
      to: m.To.map((t) => t.Address),
      subject: m.Subject,
      date: m.Created,
      snippet: m.Snippet,
    }))
  }

  async read(id: string): Promise<Mail> {
    const m = await this.api<MailpitMessage>(`/message/${encodeURIComponent(id)}`)
    const to = m.To.map((t) => t.Address)
    // Only this tester's mail: a tester must not read another tester's inbox.
    if (!to.includes(this.address)) throw new Error('This message is not in your mailbox')
    return {
      id: m.ID,
      from: m.From.Address,
      to,
      subject: m.Subject,
      date: m.Date,
      snippet: m.Snippet,
      text: m.Text,
      links: extractLinks(m.Text, m.HTML),
      otp: extractOtp(m.Text || m.HTML.replace(/<[^>]+>/g, ' ')),
    }
  }

  /**
   * Over SMTP, like the app under test: Mailpit's HTTP send API refuses every call once the UI
   * has a password (it has its own auth), while its SMTP accepts anyone.
   */
  async send(to: string, subject: string, text: string): Promise<void> {
    await smtpSend(this.smtp, { from: this.address, to, subject, text })
  }
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')

/** One plain-text message, base64 body (no dot-stuffing, any charset), UTF-8 subject. */
export function smtpMessage(m: {
  from: string
  to: string
  subject: string
  text: string
}): string {
  const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ')
  return [
    `From: <${oneLine(m.from)}>`,
    `To: <${oneLine(m.to)}>`,
    `Subject: =?UTF-8?B?${b64(oneLine(m.subject))}?=`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(b64(m.text).match(/.{1,76}/g) ?? []),
  ].join('\r\n')
}

/** Minimal SMTP client: no auth, no TLS (Mailpit on the sandbox network accepts both). */
export function smtpSend(
  server: { host: string; port: number },
  m: { from: string; to: string; subject: string; text: string },
  timeoutMs = 15_000,
): Promise<void> {
  const commands = [
    'EHLO orchestrator',
    `MAIL FROM:<${m.from}>`,
    `RCPT TO:<${m.to}>`,
    'DATA',
    `${smtpMessage(m)}\r\n.`,
    'QUIT',
  ]
  return new Promise((resolve, reject) => {
    const socket = connect(server.port, server.host)
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP timeout')))
    socket.on('error', reject)
    let buffer = ''
    let step = 0
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      // A reply is complete on its last line: "250 ok" (continuation lines are "250-...").
      for (let m = buffer.match(/^(\d{3}) .*\r?\n/m); m; m = buffer.match(/^(\d{3}) .*\r?\n/m)) {
        buffer = buffer.slice((m.index ?? 0) + m[0].length)
        const code = Number(m[1])
        if (code >= 400) {
          socket.destroy()
          return reject(new Error(`SMTP: ${m[0].trim()}`))
        }
        const next = commands[step++]
        if (next === undefined) {
          socket.end()
          return resolve()
        }
        socket.write(`${next}\r\n`)
      }
    })
  })
}
