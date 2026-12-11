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
  /** Test-only credentials given to the agent. Use ${ENV_VAR} to keep them out of the repo. */
  credentials: z.record(z.string(), z.string()).default({}),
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
    /** Extra hosts the testers may reach through the egress proxy (e.g. js.stripe.com). */
    egressHosts: z.array(z.string()).default([]),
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

/** Replaces ${VAR} with the environment value; fails loudly when a variable is missing. */
export function interpolate(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
    const value = env[name]
    if (value === undefined) throw new Error(`Scenario uses \${${name}} but it is not set`)
    return value
  })
}

export function parseScenario(yamlText: string, env: NodeJS.ProcessEnv = process.env): Scenario {
  const scenario = scenarioSchema.parse(parse(interpolate(yamlText, env)))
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
