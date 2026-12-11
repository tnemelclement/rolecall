import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { OrchestratorClient } from './bus-client.ts'
import { type MailReader, waitForMail } from './mail.ts'

export type Observation = {
  kind: 'bug' | 'ux' | 'feeling'
  text: string
  at: number
  /** For a bug: the browser's console and network errors of the 30 seconds before it (not already attached to an earlier bug). */
  errors?: string[]
}

/**
 * A bug gets the browser errors of this window before it, at most BUG_ERRORS of them, minus
 * those an earlier bug already got.
 */
export const BUG_WINDOW_MS = 30_000
const BUG_ERRORS = 5

/** The tester's verdict on one expected result of the current phase. */
export type ExpectationResult = { expectation: string; met: boolean; evidence: string }

type ToolContext = {
  orchestrator: OrchestratorClient
  mailbox: MailReader
  /** Addresses of the other testers: the only recipients send_email accepts. */
  peers: Record<string, string>
  /** Event names this tester's phases declare: emit_event refuses any other (typos included). */
  emits: string[]
  /** Events that need a key (someone waits for "their" occurrence). */
  keyedEvents: string[]
  /** Keys this tester emitted, by event name: waitFor sameKeyAs reads them. */
  emittedKeys: Map<string, string>
  /** Expected results of the phase in progress (empty: nothing to judge). */
  expectations: () => string[]
  onExpectations: (results: ExpectationResult[]) => void
  observations: Observation[]
  /** Called with each observation as it is recorded (the dashboard shows it right away). */
  onObservation?: (o: Observation) => void
  /** The browser's latest console and network errors (masked), one line each, oldest first. */
  browserErrors?: (sinceMs?: number) => string[]
  startedAt: number
}

const text = (value: unknown) => ({
  content: [
    {
      type: 'text' as const,
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    },
  ],
})

/** The tester's own tools: event bus, mailbox, peer mail and live observations. */
export function testerTools(ctx: ToolContext) {
  const { orchestrator, mailbox } = ctx
  const attached = new Set<string>()
  return createSdkMcpServer({
    name: 'tester',
    version: '0.1.0',
    tools: [
      tool(
        'emit_event',
        `Tell the other testers that something happened, with useful data such as an order number. Allowed names: ${ctx.emits.join(', ') || 'none'}. \`key\` is the id of the thing it is about (an order number): when you emit about something another tester told you about, reuse the key of their event.${ctx.keyedEvents.length ? ` A key is required for: ${ctx.keyedEvents.join(', ')}.` : ''}`,
        {
          name: z.string(),
          key: z.string().optional(),
          data: z.record(z.string(), z.unknown()).optional(),
        },
        async ({ name, key, data }) => {
          if (!ctx.emits.includes(name))
            return text(`Refused: "${name}" is not one of your events (${ctx.emits.join(', ')})`)
          if (!key && ctx.keyedEvents.includes(name))
            return text(
              `Refused: "${name}" needs a key (the id of what it is about, e.g. the order number)`,
            )
          const event = await orchestrator.call('/events', { name, key, data })
          if (key) ctx.emittedKeys.set(name, key)
          return text(event)
        },
      ),
      tool(
        'wait_for_event',
        'Wait until another tester emits an event. Returns the event data, or why it will not come.',
        { name: z.string(), timeoutSeconds: z.number().int().min(1).max(1800).default(300) },
        async ({ name, timeoutSeconds }) =>
          text(await orchestrator.wait([{ name }], timeoutSeconds * 1000)),
      ),
      tool('list_events', 'List every event emitted so far in this run.', {}, async () =>
        text(await orchestrator.call('/events')),
      ),
      tool(
        'check_inbox',
        `List the latest emails received at your address (${mailbox.address}).`,
        { limit: z.number().int().min(1).max(50).default(10) },
        async ({ limit }) => text(await mailbox.list(limit)),
      ),
      tool(
        'read_email',
        'Read one email of your inbox: full text, the links it contains and any one-time code (OTP).',
        { id: z.string() },
        async ({ id }) => text(await mailbox.read(id)),
      ),
      tool(
        'wait_for_email',
        'Wait for an email whose subject contains some text (case-insensitive), then read it.',
        {
          subjectContains: z.string(),
          timeoutSeconds: z.number().int().min(1).max(600).default(120),
          sinceMinutesAgo: z.number().min(0).max(240).default(10),
        },
        async ({ subjectContains, timeoutSeconds, sinceMinutesAgo }) => {
          const since = new Date(Date.now() - sinceMinutesAgo * 60_000)
          const mail = await waitForMail(mailbox, subjectContains, timeoutSeconds * 1000, since)
          return text(mail ?? `No email matching "${subjectContains}" after ${timeoutSeconds}s`)
        },
      ),
      tool(
        'send_email',
        `Send a real email to another tester. Known testers: ${JSON.stringify(ctx.peers)}.`,
        { to: z.string(), subject: z.string(), body: z.string() },
        async ({ to, subject, body }) => {
          const address = ctx.peers[to] ?? to
          if (!Object.values(ctx.peers).includes(address))
            return text(`Refused: ${to} is not a tester of this run`)
          await mailbox.send(address, subject, body)
          return text(`Sent to ${address}`)
        },
      ),
      tool(
        'report_expectations',
        'Before you say a phase is over, say for each expected result of the phase whether you saw it, with the evidence (what the page or email showed, a screenshot file name).',
        {
          results: z.array(
            z.object({
              number: z.number().int().min(1).describe('Number of the expected result, from 1'),
              met: z.boolean(),
              evidence: z.string(),
            }),
          ),
        },
        async ({ results }) => {
          const expected = ctx.expectations()
          if (!expected.length) return text('This phase has no expected results.')
          const bad = results.find((r) => !expected[r.number - 1])
          if (bad) return text(`Refused: there is no expected result number ${bad.number}`)
          ctx.onExpectations(
            results.map((r) => ({
              expectation: expected[r.number - 1] as string,
              met: r.met,
              evidence: r.evidence,
            })),
          )
          const missing = expected.filter((_, i) => !results.some((r) => r.number === i + 1))
          return text(missing.length ? `Noted. Still to judge: ${missing.join(' | ')}` : 'Noted')
        },
      ),
      tool(
        'record_observation',
        'Write down a bug, a UX friction or your feeling as the persona, right when you notice it. Quote yourself in the first person for feelings.',
        { kind: z.enum(['bug', 'ux', 'feeling']), text: z.string() },
        async ({ kind, text: note }) => {
          const o: Observation = { kind, text: note, at: Date.now() - ctx.startedAt }
          const errors =
            kind === 'bug'
              ? (ctx.browserErrors?.(BUG_WINDOW_MS) ?? []).filter((e) => !attached.has(e))
              : []
          if (errors.length) o.errors = errors.slice(-BUG_ERRORS)
          for (const e of o.errors ?? []) attached.add(e)
          ctx.observations.push(o)
          ctx.onObservation?.(o)
          return text(
            o.errors
              ? `Noted, with the browser errors of the last 30 seconds:\n${o.errors.join('\n')}`
              : 'Noted',
          )
        },
      ),
      tool(
        'get_browser_errors',
        "The browser's latest console errors (console.error, uncaught exceptions, rejected promises) and failed requests (4xx, 5xx, network errors), with URL, status, message and stack. Look at them when something on the page seems broken.",
        { sinceSeconds: z.number().int().min(1).max(3600).optional() },
        async ({ sinceSeconds }) => {
          const lines = ctx.browserErrors?.(sinceSeconds && sinceSeconds * 1000) ?? []
          return text(lines.length ? lines.join('\n') : 'No console or network error.')
        },
      ),
    ],
  })
}
