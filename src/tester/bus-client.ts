import type { WaitResult, WantedEvent } from '../orchestrator/bus.ts'
import type { Mail, MailReader, MailSummary } from './mail.ts'

/** The tester's side of the orchestrator API: every call carries the tester's own bus token. */
export class OrchestratorClient {
  readonly url: string
  private readonly token: string
  private readonly fetchImpl: typeof fetch

  constructor(url: string, token: string, fetchImpl: typeof fetch = fetch) {
    this.url = url
    this.token = token
    this.fetchImpl = fetchImpl
  }

  async call<T>(path: string, payload?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.url}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }

  /**
   * Waits for events across as many long-poll calls as needed: the orchestrator answers every
   * 25 s at most, because Node's fetch aborts after 300 s without response headers.
   */
  async wait(wanted: WantedEvent[], timeoutMs: number): Promise<WaitResult> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const result = await this.call<WaitResult>('/wait', {
        wanted,
        timeoutMs: Math.max(1, deadline - Date.now()),
      })
      if (result.ok || result.reason === 'never' || Date.now() >= deadline) return result
    }
  }

  /** The tester's own inbox, read through the orchestrator (Mailpit itself needs a password). */
  mailbox(address: string): MailReader {
    return {
      address,
      list: (limit = 20) => this.call<MailSummary[]>(`/mail?limit=${limit}`),
      read: (id) => this.call<Mail>(`/mail/${encodeURIComponent(id)}`),
      send: async (to, subject, text) => {
        await this.call('/mail/send', { to, subject, text })
      },
    }
  }
}
