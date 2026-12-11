import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Observation } from './tools.ts'

export type TimelineEntry =
  | { t: number; kind: 'say'; text: string }
  | { t: number; kind: 'tool'; tool: string; input: unknown }
  | { t: number; kind: 'marker'; text: string }

type SrEvent = {
  id: string
  sessionId: string
  t: number
  type: string
  importance: number
  payload: unknown
}

const mmss = (ms: number) => {
  const s = Math.floor(ms / 1000)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}${String(s % 60).padStart(2, '0')}`
}

/**
 * Maps the tester's timeline to Session Recorder events (the Chrome extension's export format),
 * so the existing analysis of human test sessions works on AI runs too. The persona's spoken
 * thoughts become voice segments; browser tool calls become clicks, inputs and navigations.
 */
export function toSessionRecorderEvents(
  sessionId: string,
  timeline: TimelineEntry[],
  observations: Observation[],
  screenshotAsset: (filename: string) => string | undefined,
): SrEvent[] {
  const events: SrEvent[] = []
  const push = (t: number, type: string, importance: number, payload: unknown) =>
    events.push({ id: `evt_${events.length + 1}`, sessionId, t, type, importance, payload })
  for (const e of timeline) {
    if (e.kind === 'say')
      push(e.t, 'voice-segment', 9, { tStart: e.t, tEnd: e.t, transcript: e.text })
    if (e.kind === 'marker') push(e.t, 'marker', 9, { name: e.text })
    if (e.kind !== 'tool') continue
    const input = (e.input ?? {}) as Record<string, unknown>
    const descriptor = {
      tag: 'element',
      text: String(input.element ?? input.ref ?? '').slice(0, 80),
    }
    switch (e.tool.replace('mcp__playwright__', '')) {
      case 'browser_navigate':
        push(e.t, 'nav', 6, { url: input.url })
        break
      case 'browser_click':
        push(e.t, 'click', 5, { descriptor, modifiers: [] })
        break
      case 'browser_type':
      case 'browser_select_option':
        push(e.t, 'input', 5, { descriptor, value: input.text ?? input.values, redacted: false })
        break
      case 'browser_fill_form':
        push(e.t, 'input', 5, { descriptor, value: input.fields, redacted: false })
        break
      case 'browser_file_upload':
        push(e.t, 'file-attached', 7, { fileName: String(input.paths ?? ''), mime: '', size: 0 })
        break
      case 'browser_take_screenshot': {
        const assetId = screenshotAsset(String(input.filename ?? ''))
        if (assetId)
          push(e.t, 'screenshot', 6, { assetId, width: 1280, height: 800, trigger: 'manual' })
        break
      }
    }
  }
  for (const o of observations)
    push(
      o.at,
      o.kind === 'bug' ? 'error' : 'note',
      8,
      o.kind === 'bug' ? { message: o.text, origin: 'log' } : { text: `[${o.kind}] ${o.text}` },
    )
  return events.sort((a, b) => a.t - b.t)
}

export function exportSessionRecorder(input: {
  outDir: string
  testerId: string
  startUrl: string
  startedAt: number
  durationMs: number
  timeline: TimelineEntry[]
  observations: Observation[]
}): void {
  const dir = join(input.outDir, 'session-recorder')
  const shotsDir = join(dir, 'screenshots')
  mkdirSync(shotsDir, { recursive: true })
  const sourceShots = join(input.outDir, 'screenshots')
  const available = existsSync(sourceShots) ? readdirSync(sourceShots) : []
  let n = 0
  const screenshotAsset = (filename: string) => {
    const name = available.find((f) => filename && f.endsWith(filename.split('/').pop() ?? ''))
    if (!name) return undefined
    n++
    const entry = input.timeline.find(
      (e) => e.kind === 'tool' && JSON.stringify(e.input).includes(filename),
    )
    const asset = `screenshots/${String(n).padStart(3, '0')}-${mmss(entry?.t ?? 0)}${name.slice(name.lastIndexOf('.'))}`
    cpSync(join(sourceShots, name), join(dir, asset))
    return asset
  }
  const sessionId = `ses_ai_${input.testerId}_${input.startedAt}`
  const events = toSessionRecorderEvents(
    sessionId,
    input.timeline,
    input.observations,
    screenshotAsset,
  )
  const counts: Record<string, number> = {}
  for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1
  const session = {
    id: sessionId,
    name: `AI tester ${input.testerId}`,
    startedAt: input.startedAt,
    endedAt: input.startedAt + input.durationMs,
    initialUrl: input.startUrl,
    tabs: [
      { tabId: 1, url: input.startUrl, title: input.testerId, role: 'primary', attached: true },
    ],
    settings: { source: 'ai-testers' },
    status: 'stopped',
    counts,
  }
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ session, events }, null, 2))
  const transcript = events
    .filter((e) => e.type === 'voice-segment')
    .map((e) => ({ t: e.t, tEnd: e.t, text: (e.payload as { transcript: string }).transcript }))
  writeFileSync(join(dir, 'transcript.json'), JSON.stringify(transcript, null, 2))
  const report = join(input.outDir, 'report.md')
  if (existsSync(report)) cpSync(report, join(dir, 'report.md'))
}
