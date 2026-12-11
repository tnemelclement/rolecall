import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ResolvedScenario } from '../scenario.ts'
import type { BusEvent } from './bus.ts'

export type PhaseResult = {
  id: string
  state: string
  /** Set when the phase has expected results. */
  verdict?: 'passed' | 'failed' | 'not judged'
  expectations?: { expectation: string; met: boolean; evidence: string }[]
}

export type TesterResult = {
  status: 'completed' | 'failed' | 'capped'
  costUsd: number
  turns: number
  durationMs: number
  phases: PhaseResult[]
  error?: string
}

/** Passed when every expected result was met, failed when one was not, else not judged. */
export function phaseVerdict(
  expect: string[],
  results: { expectation: string; met: boolean; evidence: string }[],
): Pick<PhaseResult, 'verdict' | 'expectations'> {
  if (!expect.length) return {}
  const expectations = expect.map(
    (expectation) =>
      results.findLast((r) => r.expectation === expectation) ?? {
        expectation,
        met: false,
        evidence: 'not judged by the tester',
      },
  )
  const judged = expect.every((e) => results.some((r) => r.expectation === e))
  const verdict = expectations.every((e) => e.met) ? 'passed' : judged ? 'failed' : 'not judged'
  return { verdict, expectations }
}

/** A run fails when a tester failed or a phase's expected results were not met. */
export const runFailed = (results: TesterResult[]): boolean =>
  results.some(
    (r) => r.status === 'failed' || r.phases.some((p) => p.verdict && p.verdict !== 'passed'),
  )

/** Returns the body of a `## <title>` section of a Markdown document, or ''. */
export function section(markdown: string, title: RegExp): string {
  const lines = markdown.split('\n')
  const start = lines.findIndex((l) => /^##\s/.test(l) && title.test(l))
  if (start === -1) return ''
  const end = lines.findIndex((l, i) => i > start && /^##?\s/.test(l))
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join('\n')
    .trim()
}

const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`

/** Set on a run made by `rolecall resume`. */
export type ResumedFrom = {
  run: string
  checkpoint: string
  target: string
  only: boolean
  priorCostUsd: number
}

export function renderSummary(input: {
  resumedFrom?: ResumedFrom
  scenario: ResolvedScenario
  startedAt: Date
  endedAt: Date
  results: Map<string, TesterResult>
  events: BusEvent[]
  reports: Map<string, string>
  reason: string
}): string {
  const { scenario, results, events, reports } = input
  const total = [...results.values()].reduce((sum, r) => sum + r.costUsd, 0)
  const out = [
    `# Run summary: ${scenario.name}`,
    '',
    `- Started: ${input.startedAt.toISOString()}`,
    `- Duration: ${minutes(input.endedAt.getTime() - input.startedAt.getTime())}`,
    `- Model: ${scenario.model}`,
    `- Total cost: $${total.toFixed(2)}${scenario.run.maxBudgetUsd ? ` (run budget $${scenario.run.maxBudgetUsd})` : ''}`,
    ...(input.resumedFrom
      ? [
          `- Resumed from: run ${input.resumedFrom.run}, checkpoint ${input.resumedFrom.checkpoint}, ${input.resumedFrom.only ? 'replaying only' : 'starting at'} ${input.resumedFrom.target} (the original run had spent $${input.resumedFrom.priorCostUsd.toFixed(2)} up to that checkpoint)`,
        ]
      : []),
    `- Result: ${runFailed([...results.values()]) || results.size < scenario.testers.length ? 'FAILED' : 'passed'}`,
    `- End: ${input.reason}`,
    '',
    '## Testers',
    '',
    '| Tester | Status | Phases | Turns | Cost | Duration | Report |',
    '|---|---|---|---|---|---|---|',
  ]
  for (const t of scenario.testers) {
    const r = results.get(t.id)
    if (!r) {
      out.push(`| ${t.id} | did not finish | | | | | [report](${t.id}/report.md) |`)
      continue
    }
    const phases = r.phases
      .map((p) => `${p.id}: ${p.state}${p.verdict ? `, **${p.verdict}**` : ''}`)
      .join(', ')
    out.push(
      `| ${t.id} | ${r.status}${r.error ? ` (${r.error})` : ''} | ${phases} | ${r.turns} | $${r.costUsd.toFixed(2)} | ${minutes(r.durationMs)} | [report](${t.id}/report.md) |`,
    )
  }
  const judged = [...results].flatMap(([id, r]) =>
    r.phases.filter((p) => p.expectations).map((p) => ({ id, p })),
  )
  if (judged.length) out.push('', '## Expected results', '')
  for (const { id, p } of judged) {
    out.push(`### ${id}/${p.id}: ${p.verdict}`, '')
    for (const e of p.expectations ?? [])
      out.push(`- ${e.met ? '✅' : '❌'} ${e.expectation}: ${e.evidence}`)
    out.push('')
  }
  out.push('', '## Events', '')
  if (events.length === 0) out.push('No event emitted.')
  for (const e of events)
    out.push(
      `- ${e.at.slice(11, 19)} **${e.name}** from ${e.from}${e.key ? ` (key ${e.key})` : ''} ${JSON.stringify(e.data)}`,
    )
  for (const [title, pattern] of [
    ['Bugs', /bug/i],
    ['UX frictions', /friction/i],
    ['Console & network errors', /console & network/i],
  ] as const) {
    out.push('', `## ${title}`, '')
    for (const t of scenario.testers) {
      const body = section(reports.get(t.id) ?? '', pattern)
      out.push(`### ${t.id}`, '', body || '_Nothing reported._', '')
    }
  }
  return `${out.join('\n').trimEnd()}\n`
}

export function writeSummary(input: {
  resumedFrom?: ResumedFrom
  runDir: string
  scenario: ResolvedScenario
  startedAt: Date
  results: Map<string, TesterResult>
  events: BusEvent[]
  phaseLog: unknown[]
  reason: string
}): void {
  const reports = new Map<string, string>()
  for (const t of input.scenario.testers) {
    const file = join(input.runDir, t.id, 'report.md')
    if (existsSync(file)) reports.set(t.id, readFileSync(file, 'utf8'))
  }
  const endedAt = new Date()
  writeFileSync(join(input.runDir, 'summary.md'), renderSummary({ ...input, endedAt, reports }))
  writeFileSync(
    join(input.runDir, 'run.json'),
    JSON.stringify(
      {
        scenario: input.scenario.name,
        startedAt: input.startedAt,
        endedAt,
        reason: input.reason,
        ...(input.resumedFrom ? { resumedFrom: input.resumedFrom } : {}),
        results: Object.fromEntries(input.results),
        events: input.events,
        phases: input.phaseLog,
      },
      null,
      2,
    ),
  )
}
