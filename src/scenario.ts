import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

const id = z.string().regex(/^[a-z][a-z0-9-]*$/, 'lowercase letters, digits and dashes only')
const eventName = z.string().regex(/^[a-z][a-z0-9._-]*$/, 'lowercase event name, e.g. order.placed')

const limits = z.object({
  /** Agent turns (model round-trips) for the whole run of one tester. */
  maxTurns: z.number().int().positive().default(60),
  /** Wall-clock cap for one tester, waiting time included. */
  maxMinutes: z.number().positive().default(20),
  /** Spend cap for one tester, enforced by the Agent SDK. */
  maxBudgetUsd: z.number().positive().default(3),
})

const phase = z.object({
  id,
  /** What the tester must do in this phase, in plain words. */
  mission: z.string().min(1),
  /** Events that must have been emitted (by anyone) before this phase starts. */
  waitFor: z.array(eventName).default([]),
  /** Events this tester promises to emit during the phase, with the `emit_event` tool. */
  emits: z.array(eventName).default([]),
})

const tester = z.object({
  id,
  /** Folder with persona.md, memory/, docs/ and photos/, relative to the scenario file. */
  persona: z.string(),
  startUrl: z.url(),
  /** Mailbox address; defaults to <id>@testers.local. */
  email: z.email().optional(),
  /**
   * Test-only credentials. Use ${ENV_VAR} to keep them out of the repo. The agent only sees the
   * names: it types a name and the browser fills in the value (Playwright MCP secrets).
   */
  credentials: z
    .record(
      z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'credential names are UPPER_SNAKE_CASE'),
      z.string(),
    )
    .default({}),
  limits: limits.partial().default({}),
  phases: z.array(phase).min(1),
})

export const scenarioSchema = z.object({
  name: id,
  description: z.string().default(''),
  /** Language of the reports and of the persona's quotes. */
  language: z.string().default('English'),
  model: z.string().default('claude-sonnet-5-5'),
  target: z.object({
    /** Compose file with the app under test; its services join the sandbox network. */
    compose: z.string().optional(),
    /** Origins the browsers may load (everything else is blocked). */
    allowedOrigins: z.array(z.url()).min(1),
  }),
  limits: limits.default({ maxTurns: 60, maxMinutes: 20, maxBudgetUsd: 3 }),
  /** Expose a noVNC port per tester to watch the browsers live (relaxes network isolation). */
  live: z.boolean().default(false),
  testers: z.array(tester).min(1),
})

export type Scenario = z.infer<typeof scenarioSchema>
export type Tester = Scenario['testers'][number]
export type Phase = Tester['phases'][number]
export type Limits = z.infer<typeof limits>

/** Scenario after loading: absolute paths, interpolated secrets, resolved defaults. */
export type ResolvedScenario = Scenario & { file: string; dir: string }

/**
 * Replaces ${VAR} in every string of the parsed YAML. Done after parsing, so a value holding
 * `#`, `: ` or a newline cannot change the structure of the scenario.
 */
export function interpolate(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === 'string')
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
      const v = env[name]
      if (v === undefined) throw new Error(`Scenario uses \${${name}} but it is not set`)
      return v
    })
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, env)]))
  return value
}

export function parseScenario(yamlText: string, env: NodeJS.ProcessEnv = process.env): Scenario {
  const scenario = scenarioSchema.parse(interpolate(parse(yamlText), env))
  const ids = new Set<string>()
  const emitted = new Set<string>()
  for (const t of scenario.testers) {
    if (ids.has(t.id)) throw new Error(`Duplicate tester id "${t.id}"`)
    ids.add(t.id)
    for (const p of t.phases) for (const e of p.emits) emitted.add(e)
  }
  for (const t of scenario.testers)
    for (const p of t.phases)
      for (const e of p.waitFor)
        if (!emitted.has(e))
          throw new Error(`Phase ${t.id}/${p.id} waits for "${e}" but no phase emits it`)
  return scenario
}

export function loadScenario(file: string, env: NodeJS.ProcessEnv = process.env): ResolvedScenario {
  const path = resolve(file)
  const dir = dirname(path)
  const scenario = parseScenario(readFileSync(path, 'utf8'), env)
  for (const t of scenario.testers) {
    t.persona = resolve(dir, t.persona)
    if (!existsSync(resolve(t.persona, 'persona.md')))
      throw new Error(`Tester ${t.id}: ${t.persona}/persona.md not found`)
  }
  if (scenario.target.compose) scenario.target.compose = resolve(dir, scenario.target.compose)
  return { ...scenario, file: path, dir }
}

export function testerEmail(t: Tester): string {
  return t.email ?? `${t.id}@testers.local`
}

export function testerLimits(s: Scenario, t: Tester): Limits {
  return { ...s.limits, ...t.limits }
}

/** The scenario as written to disk and shared with containers: credential values removed. */
export function withoutSecrets<T extends Scenario>(s: T): T {
  return {
    ...s,
    testers: s.testers.map((t) => ({
      ...t,
      credentials: Object.fromEntries(Object.keys(t.credentials).map((k) => [k, '<secret>'])),
    })),
  }
}

/** What one tester container receives (its own folder): no other tester, no credential value. */
export type TesterConfig = {
  name: string
  language: string
  model: string
  allowedOrigins: string[]
  live: boolean
  limits: Limits
  tester: Tester
  peers: Record<string, string>
}

export function testerConfig(s: Scenario, t: Tester): TesterConfig {
  const safe = withoutSecrets(s).testers.find((x) => x.id === t.id) as Tester
  return {
    name: s.name,
    language: s.language,
    model: s.model,
    allowedOrigins: s.target.allowedOrigins,
    live: s.live,
    limits: testerLimits(s, t),
    tester: safe,
    peers: Object.fromEntries(
      s.testers.filter((x) => x.id !== t.id).map((x) => [x.id, testerEmail(x)]),
    ),
  }
}
