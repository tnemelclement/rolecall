import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'
import type { TesterResume } from './checkpoint.ts'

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

/**
 * A setup or teardown step, run by the CLI on your machine: a shell command (cwd: the scenario
 * folder) or an HTTP request. Fails on a non-zero exit code or a non-2xx status.
 */
const step = z.union([
  z.strictObject({
    command: z.string().min(1),
    timeoutSeconds: z.number().positive().default(120),
  }),
  z.strictObject({
    url: z.url(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
    headers: z.record(z.string(), z.string()).default({}),
    body: z.string().optional(),
    timeoutSeconds: z.number().positive().default(60),
  }),
])

/** `order.shipped`, or `{ event: order.shipped, sameKeyAs: order.placed }` to get only yours. */
const waitItem = z.union([
  eventName.transform((event) => ({ event, sameKeyAs: undefined as string | undefined })),
  z.strictObject({ event: eventName, sameKeyAs: eventName.optional() }),
])

const phase = z.object({
  id,
  /** What the tester must do in this phase, in plain words. */
  mission: z.string().min(1),
  /** Events that must have been emitted (by anyone) before this phase starts. */
  waitFor: z.array(waitItem).default([]),
  /** Events this tester promises to emit during the phase, with the `emit_event` tool. */
  emits: z.array(eventName).default([]),
  /** Expected results, in plain words: the tester says which ones it saw, with evidence. */
  expect: z.array(z.string().min(1)).default([]),
  /** Run before the phase starts; if one fails, the phase is skipped. */
  setup: z.array(step).default([]),
  /** Run after the phase ends. */
  teardown: z.array(step).default([]),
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
    /**
     * Origins the browsers may load (everything else is blocked). An origin that is not a
     * service of the compose file is external: it must be https and goes through the egress proxy.
     */
    allowedOrigins: z.array(z.url()).min(1),
    /**
     * http origins the browser treats as secure contexts (crypto.randomUUID, service workers,
     * clipboard...), as on https. Chromium's --unsafely-treat-insecure-origin-as-secure.
     */
    secureOrigins: z.array(z.url().startsWith('http://')).default([]),
    /**
     * http origins of compose services the testers reach in https instead: `http://shop:3000`
     * is served as `https://shop` (port 443) by a TLS proxy with a per-run CA that the testers'
     * Chromium trusts. Put `https://shop` in allowedOrigins and startUrl. Secure cookies work.
     */
    serveHttps: z.array(z.url().startsWith('http://')).default([]),
    /** Third-party hosts the pages need (exact names, https only), or the preset `stripe`. */
    egressHosts: z.array(z.string().regex(/^(stripe|[a-z0-9-]+(\.[a-z0-9-]+)+)$/)).default([]),
    /**
     * Saves the app's state at each checkpoint (end of a passed phase), run by the CLI like a
     * setup step, with $ROLECALL_CHECKPOINT_DIR set: a command writes its dump there; a URL step's
     * response body is saved there. Without it, a resume does not restore the app's data.
     */
    snapshot: z.array(step).default([]),
    /**
     * Puts a snapshot back before a resume, with $ROLECALL_CHECKPOINT_DIR set to the snapshot's
     * folder. A URL step without `body` sends what the snapshot URL step of the same rank got.
     */
    restore: z.array(step).default([]),
  }),
  limits: limits.default({ maxTurns: 60, maxMinutes: 20, maxBudgetUsd: 3 }),
  /** The whole run: a spend cap for all testers together, setup and teardown. */
  run: z
    .object({
      maxBudgetUsd: z.number().positive().optional(),
      setup: z.array(step).default([]),
      teardown: z.array(step).default([]),
      /** Start everything, then wait for a click on Start in the dashboard (or --wait-for-start). */
      startPaused: z.boolean().default(false),
      /** With startPaused: the run ends (nothing spent) if nobody clicks Start in time. */
      startTimeoutMinutes: z.number().positive().default(30),
      /** Time allowed for each phase's setup or teardown, all steps together. */
      setupTimeoutMinutes: z.number().positive().default(5),
    })
    .prefault({}),
  /** Expose a noVNC port per tester to watch the browsers live (relaxes network isolation). */
  live: z.boolean().default(false),
  /**
   * The browsers' console and network logs (always captured, masked). Bodies are not kept,
   * unless errorBodies: then those of 4xx/5xx responses (and their request), cut at maxBodyBytes.
   */
  capture: z
    .object({
      errorBodies: z.boolean().default(false),
      maxBodyBytes: z.number().int().positive().max(65_536).default(2048),
    })
    .prefault({}),
  testers: z.array(tester).min(1),
})

export type Scenario = z.infer<typeof scenarioSchema>
export type Tester = Scenario['testers'][number]
export type Phase = Tester['phases'][number]
export type Limits = z.infer<typeof limits>
export type Step = z.infer<typeof step>

/** Hosts Stripe.js, Checkout and 3-D Secure load from (test mode included), per Stripe's CSP guide. */
export const STRIPE_HOSTS = [
  'js.stripe.com',
  'api.stripe.com',
  'checkout.stripe.com',
  'hooks.stripe.com',
  'm.stripe.network',
  'm.stripe.com',
  'q.stripe.com',
  'r.stripe.com',
  'b.stripecdn.com',
  'errors.stripe.com',
]

export const egressHosts = (s: Scenario): string[] => [
  ...new Set(s.target.egressHosts.flatMap((h) => (h === 'stripe' ? STRIPE_HOSTS : [h]))),
]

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
  // merge: YAML merge keys (<<: *anchor), common in compose-style files.
  const scenario = scenarioSchema.parse(interpolate(parse(yamlText, { merge: true }), env))
  for (const o of scenario.target.secureOrigins)
    if (!scenario.target.allowedOrigins.includes(o))
      throw new Error(`secureOrigins: ${o} is not in allowedOrigins`)
  const allowed = scenario.target.allowedOrigins.map((o) => new URL(o).origin)
  for (const o of scenario.target.serveHttps) {
    const https = httpsOrigin(o)
    if (!allowed.includes(https))
      throw new Error(`serveHttps: ${o} is served as ${https}, which must be in allowedOrigins`)
  }
  const ids = new Set<string>()
  const emitted = new Set<string>()
  for (const t of scenario.testers) {
    if (ids.has(t.id)) throw new Error(`Duplicate tester id "${t.id}"`)
    ids.add(t.id)
    for (const p of t.phases) for (const e of p.emits) emitted.add(e)
  }
  for (const t of scenario.testers)
    t.phases.forEach((p, i) => {
      for (const { event, sameKeyAs } of p.waitFor) {
        if (!emitted.has(event))
          throw new Error(`Phase ${t.id}/${p.id} waits for "${event}" but no phase emits it`)
        if (sameKeyAs && !t.phases.slice(0, i).some((q) => q.emits.includes(sameKeyAs)))
          throw new Error(
            `Phase ${t.id}/${p.id}: sameKeyAs "${sameKeyAs}" must be emitted by ${t.id} in an earlier phase`,
          )
      }
    })
  const stuck = unreachablePhases(scenario)
  if (stuck.length)
    throw new Error(`These phases can never start (circular waits): ${stuck.join(', ')}`)
  return scenario
}

/**
 * Phases that can never start. A phase starts once the tester's previous phase is over and
 * every event it waits for can be emitted by a phase that can itself start (least fixed point).
 */
export function unreachablePhases(s: Scenario): string[] {
  const ok = new Set<string>()
  const key = (t: Tester, p: Phase) => `${t.id}/${p.id}`
  for (let changed = true; changed; ) {
    changed = false
    for (const t of s.testers)
      t.phases.forEach((p, i) => {
        const prev = t.phases[i - 1]
        if (ok.has(key(t, p)) || (prev && !ok.has(key(t, prev)))) return
        const canEmit = (e: string) =>
          s.testers.some((u) => u.phases.some((q) => q.emits.includes(e) && ok.has(key(u, q))))
        if (!p.waitFor.every((w) => canEmit(w.event))) return
        ok.add(key(t, p))
        changed = true
      })
  }
  return s.testers.flatMap((t) => t.phases.map((p) => key(t, p)).filter((k) => !ok.has(k)))
}

/** `http://shop:3000` → `https://shop`: what the testers open for a serveHttps origin. */
export const httpsOrigin = (httpOrigin: string) => `https://${new URL(httpOrigin).hostname}`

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

const maskSteps = (steps: Step[]): Step[] =>
  steps.map((st) =>
    'url' in st
      ? { ...st, headers: Object.fromEntries(Object.keys(st.headers).map((k) => [k, '<secret>'])) }
      : st,
  )

/** The scenario as written to disk and shared with containers: credential values removed. */
export function withoutSecrets<T extends Scenario>(s: T): T {
  return {
    ...s,
    target: {
      ...s.target,
      snapshot: maskSteps(s.target.snapshot ?? []),
      restore: maskSteps(s.target.restore ?? []),
    },
    run: { ...s.run, setup: maskSteps(s.run.setup), teardown: maskSteps(s.run.teardown) },
    testers: s.testers.map((t) => ({
      ...t,
      credentials: Object.fromEntries(Object.keys(t.credentials).map((k) => [k, '<secret>'])),
      phases: t.phases.map((p) => ({
        ...p,
        setup: maskSteps(p.setup),
        teardown: maskSteps(p.teardown),
      })),
    })),
  }
}

/** What one tester container receives (its own folder): no other tester, no credential value. */
export type TesterConfig = {
  name: string
  language: string
  model: string
  allowedOrigins: string[]
  secureOrigins: string[]
  live: boolean
  limits: Limits
  tester: Tester
  peers: Record<string, string>
  /** Events that must be emitted with a key: some phase waits for them with sameKeyAs. */
  keyedEvents: string[]
  /** serveHttps host names: the browser sends them to the TLS proxy and trusts its CA. */
  httpsHosts?: string[]
  /** Set when the browser needs the egress proxy (external origins or egressHosts). */
  proxy?: { server: string; bypass: string[] }
  /** Set by `rolecall resume`: the phases already passed and where the tester was. */
  resume?: TesterResume
  /** Console and network capture options (scenario `capture`). */
  capture?: Scenario['capture']
}

/** Origins that are not services of the app compose file: reached through the egress proxy. */
export const externalOrigins = (s: Scenario, services: string[]): string[] =>
  s.target.allowedOrigins.filter((o) => !services.includes(new URL(o).hostname))

/** @param services service names of the app compose file (reached directly on the sandbox). */
export function testerConfig(s: Scenario, t: Tester, services: string[] = []): TesterConfig {
  const safe = withoutSecrets(s).testers.find((x) => x.id === t.id) as Tester
  const egress = egressHosts(s)
  const proxied = egress.length > 0 || externalOrigins(s, services).length > 0
  return {
    name: s.name,
    language: s.language,
    model: s.model,
    allowedOrigins: [...s.target.allowedOrigins, ...egress.map((h) => `https://${h}`)],
    secureOrigins: s.target.secureOrigins,
    live: s.live,
    capture: s.capture,
    limits: testerLimits(s, t),
    // Setup and teardown run on the CLI side: the tester never sees them.
    tester: { ...safe, phases: safe.phases.map((p) => ({ ...p, setup: [], teardown: [] })) },
    peers: Object.fromEntries(
      s.testers.filter((x) => x.id !== t.id).map((x) => [x.id, testerEmail(x)]),
    ),
    ...(s.target.serveHttps.length
      ? { httpsHosts: s.target.serveHttps.map((o) => new URL(o).hostname) }
      : {}),
    keyedEvents: [
      ...new Set(
        s.testers.flatMap((x) =>
          x.phases.flatMap((p) =>
            p.waitFor.flatMap((w) => (w.sameKeyAs ? [w.event, w.sameKeyAs] : [])),
          ),
        ),
      ),
    ],
    ...(proxied
      ? {
          proxy: { server: 'http://egress:3128', bypass: [...services, 'mailpit', 'orchestrator'] },
        }
      : {}),
  }
}
