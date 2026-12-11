/** Mailpit client (HTTP API) and helpers to pull links and one-time codes out of emails. */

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
  readonly address: string

  /** @param auth Mailpit's "user:password" */
  constructor(baseUrl: string, address: string, auth?: string) {
    this.baseUrl = baseUrl
    this.address = address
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

  async send(to: string, subject: string, text: string): Promise<void> {
    await this.api('/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        From: { Email: this.address },
        To: [{ Email: to }],
        Subject: subject,
        Text: text,
      }),
    })
  }
}
