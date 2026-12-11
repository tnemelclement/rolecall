import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { BusEvent } from './orchestrator/bus.ts'
import type { PhaseResult, TesterResult } from './orchestrator/summary.ts'
import type { Phase, Scenario, Step } from './scenario.ts'
import { redact } from './tester/feed.ts'

/**
 * Checkpoints: at the end of each passed phase, the CLI saves what a resume needs in
 * runs/<run>/checkpoints/<tester>/<phase>/:
 *
 *   meta.json       which phases had passed, the spend so far, whether the app was saved
 *   events.json     the bus events, with their keys
 *   mails.json      every mail Mailpit held, as text
 *   testers/<id>/   storage-state.json (cookies, localStorage: 0600), browser.json (URL),
 *                   summary.md (what the tester did and learnt), memory.md (its notes),
 *                   console.jsonl and network.jsonl (the browser logs so far)
 *   app/            what target.snapshot wrote ($ROLECALL_CHECKPOINT_DIR)
 *
 * Credential values and step headers are masked (`<secret>`) in every file but app/, which holds
 * the app's own dump. Folders are 0700, files 0600, and runs/ is not committed.
 */

export const CHECKPOINTS = 'checkpoints'
/** The browser logs a resumed run starts from (the tester appends to them). */
const BROWSER_LOGS = ['console.jsonl', 'network.jsonl']
const DIR_MODE = 0o700
const FILE_MODE = 0o600

/** What the orchestrator's GET /state returns. */
export type RunState = {
  events: BusEvent[]
  passed: Record<string, PhaseResult[]>
  spent: Record<string, number>
  priorCostUsd: number
}

export type CheckpointMeta = {
  tester: string
  phase: string
  at: string
  passed: Record<string, PhaseResult[]>
  /** Spend of the run (and of the runs it resumed) up to this checkpoint. */
  cost: { totalUsd: number; thisRunUsd: number; byTester: Record<string, number> }
  /** "saved", "none" (no target.snapshot) or the snapshot's error. */
  app: string
}

export type SavedMail = { from: string; to: string[]; subject: string; date: string; text: string }

/** What a resumed tester gets in tester.json. */
export type TesterResume = {
  passed: PhaseResult[]
  /** --only: the one phase this tester plays ('' for none); unset: every phase not passed. */
  only?: string
  url?: string
  summary?: string
  memory?: string
}

/** Every credential value and step header value of the scenario: never written in clear. */
export function scenarioSecrets(s: Scenario): string[] {
  const headers = (steps: Step[]) =>
    steps.flatMap((st) => ('url' in st ? Object.values(st.headers) : []))
  return [
    ...s.testers.flatMap((t) => [
      ...Object.values(t.credentials),
      ...t.phases.flatMap((p) => [...headers(p.setup), ...headers(p.teardown)]),
    ]),
    ...headers(s.run.setup),
    ...headers(s.run.teardown),
    ...headers(s.target.snapshot),
    ...headers(s.target.restore),
  ].filter((v) => v.length >= 4)
}

/** Masks secrets in text, also in their JSON-escaped form. */
export const mask = (text: string, secrets: string[]) =>
  redact(
    text,
    secrets.flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]),
  )

const writePrivate = (file: string, text: string) => {
  writeFileSync(file, text, { mode: FILE_MODE })
  chmodSync(file, FILE_MODE)
}
const mkdirPrivate = (dir: string) => mkdirSync(dir, { recursive: true, mode: DIR_MODE })
const readText = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

/** Every message Mailpit holds, as text (the HTML part is dropped: links are in the text). */
export async function mailpitMessages(baseUrl: string, auth: string): Promise<SavedMail[]> {
  const headers = { authorization: `Basic ${Buffer.from(auth).toString('base64')}` }
  const api = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${baseUrl}/api/v1${path}`, { headers })
    if (!res.ok) throw new Error(`Mailpit ${path}: HTTP ${res.status}`)
    return (await res.json()) as T
  }
  type Address = { Address: string }
  const { messages } = await api<{ messages: { ID: string }[] }>('/messages?limit=1000')
  const out: SavedMail[] = []
  for (const { ID } of messages.toReversed()) {
    const m = await api<{
      From: Address
      To: Address[]
      Subject: string
      Date: string
      Text: string
    }>(`/message/${encodeURIComponent(ID)}`)
    out.push({
      from: m.From.Address,
      to: m.To.map((t) => t.Address),
      subject: m.Subject,
      date: m.Date,
      text: m.Text,
    })
  }
  return out
}

/** Writes a checkpoint after `tester/phase` passed. `snapshot` runs target.snapshot into app/. */
export async function writeCheckpoint(input: {
  runDir: string
  tester: string
  phase: string
  testers: { id: string; persona: string }[]
  state: RunState
  mails: SavedMail[]
  secrets: string[]
  snapshot?: (appDir: string) => Promise<{ ok: boolean; error?: string }>
}): Promise<string> {
  const root = join(input.runDir, CHECKPOINTS)
  const dir = join(root, input.tester, input.phase)
  mkdirPrivate(dir)
  // runs/ is ignored by the repo's .gitignore; this covers a runs folder kept elsewhere.
  if (!existsSync(join(root, '.gitignore'))) writeFileSync(join(root, '.gitignore'), '*\n')
  const json = (file: string, value: unknown) =>
    writePrivate(join(dir, file), mask(JSON.stringify(value, null, 2), input.secrets))

  json('events.json', input.state.events)
  json('mails.json', input.mails)
  for (const t of input.testers) {
    const out = join(dir, 'testers', t.id)
    mkdirPrivate(out)
    const saved = readText(join(input.runDir, t.id, 'state', 'state.json'))
    const browser = saved
      ? (JSON.parse(saved) as { url?: string; storageState?: unknown; error?: string })
      : {}
    if (browser.storageState)
      writePrivate(
        join(out, 'storage-state.json'),
        mask(JSON.stringify(browser.storageState), input.secrets),
      )
    writePrivate(join(out, 'browser.json'), JSON.stringify({ url: browser.url ?? '' }))
    for (const [from, to] of [
      [join(input.runDir, t.id, 'state', 'summary.md'), 'summary.md'],
      [join(t.persona, 'memory', 'notes.md'), 'memory.md'],
      ...BROWSER_LOGS.map((f) => [join(input.runDir, t.id, f), f] as const),
    ] as const) {
      const text = readText(from)
      if (text !== undefined) writePrivate(join(out, to), mask(text, input.secrets))
    }
  }

  let app = 'none'
  if (input.snapshot) {
    mkdirPrivate(join(dir, 'app'))
    const r = await input.snapshot(join(dir, 'app'))
    app = r.ok ? 'saved' : `failed: ${r.error}`
  }
  const thisRunUsd = Object.values(input.state.spent).reduce((a, b) => a + b, 0)
  const meta: CheckpointMeta = {
    tester: input.tester,
    phase: input.phase,
    at: new Date().toISOString(),
    passed: input.state.passed,
    cost: {
      totalUsd: input.state.priorCostUsd + thisRunUsd,
      thisRunUsd,
      byTester: input.state.spent,
    },
    app,
  }
  json('meta.json', meta)
  return dir
}

export type Checkpoint = CheckpointMeta & { dir: string; name: string }

/** A run's checkpoints, oldest first. */
export function listCheckpoints(runDir: string): Checkpoint[] {
  const root = join(runDir, CHECKPOINTS)
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((t) =>
      readdirSync(join(root, t.name)).flatMap((p) => {
        const dir = join(root, t.name, p)
        const meta = readText(join(dir, 'meta.json'))
        return meta
          ? [{ ...(JSON.parse(meta) as CheckpointMeta), dir, name: `${t.name}/${p}` }]
          : []
      }),
    )
    .sort((a, b) => a.at.localeCompare(b.at))
}

const passedIn = (c: CheckpointMeta, tester: string, phase: string) =>
  (c.passed[tester] ?? []).some((p) => p.id === phase)

/**
 * The checkpoint to resume `tester/phase` from: the latest one where that phase had not passed
 * yet. Checkpoints only add passed phases, so it is the last state before the phase.
 */
export function checkpointBefore(list: Checkpoint[], tester: string, phase: string) {
  return list.findLast((c) => !passedIn(c, tester, phase))
}

type RunJson = {
  results?: Record<string, TesterResult>
  phases?: { tester: string; phase: string; state: string; at: string }[]
}

/** Failed: expected results not met, or the tester stopped in it (failed, capped). */
const phaseFailed = (p: PhaseResult) =>
  (p.verdict !== undefined && p.verdict !== 'passed') || !/^(done|skipped|restored)/.test(p.state)

/** `tester/phase` of the first phase that failed in a finished run (by the time it ended). */
export function firstFailure(run: RunJson): string | undefined {
  const ended = (tester: string, phase: string) =>
    run.phases?.findLast((l) => l.tester === tester && l.phase === phase)?.at ?? '~'
  const failed = Object.entries(run.results ?? {}).flatMap(([tester, r]) =>
    r.phases
      .filter(phaseFailed)
      .map((p) => ({ name: `${tester}/${p.id}`, at: ended(tester, p.id) })),
  )
  return failed.sort((a, b) => a.at.localeCompare(b.at))[0]?.name
}

/** "claire/follow-up", or "follow-up" when only one tester has a phase of that name. */
export function resolvePhase(
  s: Pick<Scenario, 'testers'>,
  ref: string,
): { tester: string; phase: string } {
  const [a, b] = ref.includes('/') ? ref.split('/', 2) : [undefined, ref]
  const matches = s.testers.flatMap((t) =>
    t.phases.filter((p) => p.id === b && (a === undefined || t.id === a)).map(() => t.id),
  )
  if (matches.length === 0) throw new Error(`No phase "${ref}" in this scenario`)
  if (matches.length > 1)
    throw new Error(
      `Several testers have a phase "${ref}": write ${matches.map((m) => `${m}/${b}`).join(' or ')}`,
    )
  return { tester: matches[0] as string, phase: b as string }
}

/** Picks the checkpoint and the phase to start at, for `rolecall resume`. */
export function planResume(
  runDir: string,
  scenario: Pick<Scenario, 'testers'>,
  from: string | 'last-failure',
): { tester: string; phase: string; checkpoint: Checkpoint } {
  let ref = from
  if (from === 'last-failure') {
    const file = join(runDir, 'run.json')
    if (!existsSync(file)) throw new Error(`${runDir} has no run.json: the run did not finish`)
    const failure = firstFailure(JSON.parse(readFileSync(file, 'utf8')) as RunJson)
    if (!failure) throw new Error('No phase failed in that run: use --from <tester/phase>')
    ref = failure
  }
  const { tester, phase } = resolvePhase(scenario, ref)
  const checkpoint = checkpointBefore(listCheckpoints(runDir), tester, phase)
  if (!checkpoint)
    throw new Error(
      `No checkpoint before ${tester}/${phase} in ${runDir}: run the scenario again from the start`,
    )
  return { tester, phase, checkpoint }
}

/**
 * Copies what the new run needs out of the checkpoint: resume/resume.json for the orchestrator,
 * <tester>/resume/storage-state.json for each browser. Returns what goes in each tester.json.
 */
export function installResume(input: {
  checkpoint: Checkpoint
  fromRun: string
  newRunDir: string
  testers: string[]
  target: { tester: string; phase: string }
  only: boolean
}): Record<string, TesterResume> {
  const { checkpoint: c, newRunDir } = input
  const read = <T>(file: string, fallback: T): T => {
    const text = readText(join(c.dir, file))
    return text === undefined ? fallback : (JSON.parse(text) as T)
  }
  mkdirPrivate(join(newRunDir, 'resume'))
  writePrivate(
    join(newRunDir, 'resume', 'resume.json'),
    JSON.stringify({
      from: { run: input.fromRun, checkpoint: c.name },
      target: `${input.target.tester}/${input.target.phase}`,
      only: input.only,
      priorCostUsd: c.cost.totalUsd,
      passed: c.passed,
      events: read<BusEvent[]>('events.json', []),
      mails: read<SavedMail[]>('mails.json', []),
    }),
  )
  const out: Record<string, TesterResume> = {}
  for (const id of input.testers) {
    const dir = join(c.dir, 'testers', id)
    const state = join(dir, 'storage-state.json')
    if (existsSync(state)) {
      mkdirPrivate(join(newRunDir, id, 'resume'))
      copyFileSync(state, join(newRunDir, id, 'resume', 'storage-state.json'))
      chmodSync(join(newRunDir, id, 'resume', 'storage-state.json'), FILE_MODE)
    }
    for (const f of BROWSER_LOGS)
      if (existsSync(join(dir, f))) {
        mkdirSync(join(newRunDir, id), { recursive: true })
        copyFileSync(join(dir, f), join(newRunDir, id, f))
      }
    out[id] = {
      passed: c.passed[id] ?? [],
      ...(input.only ? { only: id === input.target.tester ? input.target.phase : '' } : {}),
      url: read<{ url?: string }>(`testers/${id}/browser.json`, {}).url || undefined,
      summary: readText(join(dir, 'summary.md')),
      memory: readText(join(dir, 'memory.md')),
    }
  }
  return out
}

/** What a tester does with each of its phases: restored (passed before), played or skipped. */
export function phasePlan(
  phases: Pick<Phase, 'id'>[],
  resume: TesterResume | undefined,
): Map<string, 'restored' | 'play' | 'skip'> {
  return new Map(
    phases.map((p) => [
      p.id,
      resume?.passed.some((x) => x.id === p.id)
        ? 'restored'
        : resume?.only !== undefined && resume.only !== p.id
          ? 'skip'
          : 'play',
    ]),
  )
}
