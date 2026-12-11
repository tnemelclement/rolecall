import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parse } from 'yaml'
import { egressHosts, externalOrigins, type ResolvedScenario } from './scenario.ts'

/**
 * One image tag per checkout: two clones or worktrees running at once must not rebuild each
 * other's image in the middle of a run.
 */
export const IMAGE = `rolecall:${createHash('sha256')
  .update(resolve(import.meta.dirname, '..'))
  .digest('hex')
  .slice(0, 12)}`
const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1'
/** The serveHttps TLS proxy's service name (the testers' Chromium resolves those hosts to it). */
export const TLS_PROXY = 'tls-proxy'

type Service = Record<string, unknown>

/**
 * Two networks: `sandbox` is internal (no route to the internet) and holds everything the
 * testers may talk to; `egress` is a normal network. Testers sit on `sandbox` only, so their
 * browser can reach the app and Mailpit and nothing else; the agent reaches the Anthropic API
 * through the orchestrator's authenticating relay.
 */
const SHARED_NETWORKS = ['sandbox', 'egress']

/** Env var (in the CLI's environment) holding a tester's credentials as JSON. Never on disk. */
export const secretsVar = (testerId: string) =>
  `ROLECALL_SECRETS_${testerId.toUpperCase().replace(/-/g, '_')}`

/** A `${VAR}` reference that docker compose fills from the CLI's environment. */
const composeVar = (name: string) => `\${${name}}`

/** Env var holding a tester's bus token (also its placeholder API credential). Never on disk. */
export const tokenVar = (testerId: string) =>
  `ROLECALL_TOKEN_${testerId.toUpperCase().replace(/-/g, '_')}`

/** Hosts the egress proxy opens tunnels to: external origins and egressHosts. */
export function egressAllowlist(scenario: ResolvedScenario, services: string[]): string[] {
  return [
    ...new Set([
      ...externalOrigins(scenario, services).map((o) => new URL(o).hostname),
      ...egressHosts(scenario),
    ]),
  ]
}

/** Published ports bind to 127.0.0.1 only: mail (login codes) and noVNC stay off the LAN. */
export function localOnly(port: unknown): unknown {
  if (typeof port === 'number') return `127.0.0.1::${port}`
  if (typeof port === 'string') {
    const parts = port.split(':')
    if (parts.length === 1) return `127.0.0.1::${port}`
    if (parts.length === 2) return `127.0.0.1:${port}`
    return `127.0.0.1:${parts.slice(1).join(':')}`
  }
  if (port && typeof port === 'object') return { ...port, host_ip: '127.0.0.1' }
  return port
}

/** Makes relative build contexts and bind mounts of the app compose file absolute. */
function absolutize(service: Service, baseDir: string): Service {
  const out = { ...service }
  const abs = (p: string) => (isAbsolute(p) || !p.startsWith('.') ? p : resolve(baseDir, p))
  if (typeof out.build === 'string') out.build = abs(out.build)
  else if (out.build && typeof out.build === 'object') {
    const build = { ...(out.build as Record<string, unknown>) }
    if (typeof build.context === 'string') build.context = abs(build.context)
    out.build = build
  }
  if (Array.isArray(out.volumes))
    out.volumes = out.volumes.map((v) => (typeof v === 'string' ? v.replace(/^\.[^:]*/, abs) : v))
  if (Array.isArray(out.env_file)) out.env_file = out.env_file.map((f) => abs(String(f)))
  if (Array.isArray(out.ports)) out.ports = out.ports.map(localOnly)
  return out
}

export function appServices(composeFile: string): Record<string, Service> {
  const doc = parse(readFileSync(composeFile, 'utf8'), { merge: true }) as {
    services?: Record<string, Service>
  }
  const services: Record<string, Service> = {}
  for (const [name, service] of Object.entries(doc.services ?? {}))
    services[name] = { ...absolutize(service, dirname(composeFile)), networks: SHARED_NETWORKS }
  return services
}

export function buildCompose(
  scenario: ResolvedScenario,
  runDir: string,
  project: string,
  opts: {
    app?: Record<string, Service>
    credential?: 'apiKey' | 'oauthToken'
    user?: string
    /** Host port of the dashboard (127.0.0.1); a random free one when unset. */
    dashboardPort?: number
    /** Stream each browser to the dashboard (CDP screencast). Default on. */
    screencast?: boolean
  } = {},
): Record<string, unknown> {
  const app = opts.app ?? (scenario.target.compose ? appServices(scenario.target.compose) : {})
  for (const reserved of ['mailpit', 'orchestrator', 'egress', TLS_PROXY])
    if (reserved in app) throw new Error(`The app compose file cannot define "${reserved}"`)
  for (const origin of externalOrigins(scenario, Object.keys(app)))
    if (!origin.startsWith('https://'))
      throw new Error(`${origin} is not a service of the app compose file, so it must be https`)
  const httpsRoutes = Object.fromEntries(
    scenario.target.serveHttps.map((o) => [new URL(o).hostname, new URL(o).origin]),
  )
  for (const host of Object.keys(httpsRoutes))
    if (!(host in app))
      throw new Error(`serveHttps: ${host} is not a service of the app compose file`)
  const https = Object.keys(httpsRoutes).length > 0
  const allow = egressAllowlist(scenario, Object.keys(app))
  const credential = opts.credential ?? 'apiKey'
  const services: Record<string, Service> = {
    ...app,
    mailpit: {
      image: MAILPIT_IMAGE,
      // The web UI and API (inboxes, send) need a password only the orchestrator and you have.
      environment: {
        MP_SMTP_AUTH_ACCEPT_ANY: '1',
        MP_SMTP_AUTH_ALLOW_INSECURE: '1',
        MP_UI_AUTH: composeVar('ROLECALL_MAILPIT_AUTH'),
      },
      ports: [localOnly('8025')],
      networks: SHARED_NETWORKS,
    },
    orchestrator: {
      image: IMAGE,
      pull_policy: 'never',
      command: ['node', 'src/orchestrator/server.ts'],
      // The only container holding the real credential, passed through from the CLI's shell.
      environment: {
        RUN_DIR: '/run-out',
        ANTHROPIC_API_KEY: credential === 'apiKey' ? null : '',
        CLAUDE_CODE_OAUTH_TOKEN: credential === 'oauthToken' ? null : '',
        // Bus tokens of every tester, the CLI's admin token, Mailpit's password: env only.
        ROLECALL_TOKENS: composeVar('ROLECALL_TOKENS'),
        ROLECALL_ADMIN_TOKEN: composeVar('ROLECALL_ADMIN_TOKEN'),
        ROLECALL_MAILPIT_AUTH: composeVar('ROLECALL_MAILPIT_AUTH'),
        ROLECALL_RUN_ID: basename(runDir),
      },
      // The other runs, read-only: the dashboard's history.
      volumes: [`${runDir}:/run-out`, `${dirname(runDir)}:/runs:ro`],
      networks: SHARED_NETWORKS,
      // The CLI reaches the bus here (admin token) to run phase setup and teardown; the
      // dashboard is served on the same port.
      ports: [localOnly(opts.dashboardPort ? `${opts.dashboardPort}:4000` : '4000')],
      ...(opts.user ? { user: opts.user } : {}),
      healthcheck: {
        test: [
          'CMD',
          'node',
          '-e',
          "fetch('http://localhost:4000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))",
        ],
        interval: '2s',
        retries: 15,
      },
    },
  }
  if (allow.length)
    services.egress = {
      image: IMAGE,
      pull_policy: 'never',
      command: ['node', 'src/egress.ts'],
      environment: { EGRESS_ALLOW: allow.join(',') },
      networks: SHARED_NETWORKS,
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
    }
  if (https)
    services[TLS_PROXY] = {
      image: IMAGE,
      pull_policy: 'never',
      command: ['node', 'src/tls-proxy.ts'],
      environment: { TLS_ROUTES: JSON.stringify(httpsRoutes), TLS_DIR: '/tls' },
      // Only ca.pem is written here; the CA key stays in the container's memory and /tmp.
      volumes: [`${join(runDir, 'tls')}:/tls`],
      networks: ['sandbox'],
      ...(opts.user ? { user: opts.user } : {}),
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      healthcheck: { test: ['CMD', 'test', '-s', '/tls/ca.pem'], interval: '1s', retries: 30 },
      depends_on: Object.fromEntries(
        Object.keys(httpsRoutes).map((name) => [name, { condition: 'service_started' }]),
      ),
    }
  for (const t of scenario.testers) {
    services[`tester-${t.id}`] = {
      image: IMAGE,
      pull_policy: 'never',
      command: ['node', 'src/tester/run.ts'],
      environment: {
        TESTER_ID: t.id,
        LIVE: scenario.live ? '1' : '0',
        ROLECALL_SCREENCAST: opts.screencast === false ? '0' : '1',
        HOME: '/tmp',
        ANTHROPIC_BASE_URL: 'http://orchestrator:4002',
        // The tester's bus token, interpolated by docker compose from the CLI's environment.
        TESTER_TOKEN: composeVar(tokenVar(t.id)),
        // The same token stands in for the API credential: the relay checks it, then swaps it.
        ...(credential === 'apiKey'
          ? { ANTHROPIC_API_KEY: composeVar(tokenVar(t.id)) }
          : { CLAUDE_CODE_OAUTH_TOKEN: composeVar(tokenVar(t.id)) }),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // Interpolated by docker compose from the CLI's environment: not written to disk.
        TESTER_SECRETS: `\${${secretsVar(t.id)}:-{}}`,
      },
      // Own output folder only; persona read-only except its memory.
      volumes: [
        `${join(runDir, t.id)}:/run-out`,
        `${t.persona}:/persona:ro`,
        `${join(t.persona, 'memory')}:/persona/memory`,
        ...(https ? [`${join(runDir, 'tls')}:/tls:ro`] : []),
      ],
      // shortcut: live mode joins the egress network to publish the noVNC port, so the browser
      // could reach the internet if --allowed-origins were bypassed; a noVNC relay would fix it.
      networks: scenario.live ? SHARED_NETWORKS : ['sandbox'],
      ports: scenario.live ? [localOnly('6080')] : [],
      ...(opts.user ? { user: opts.user } : {}),
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      mem_limit: '2g',
      pids_limit: 512,
      depends_on: {
        orchestrator: { condition: 'service_healthy' },
        mailpit: { condition: 'service_started' },
        ...(allow.length ? { egress: { condition: 'service_started' } } : {}),
        ...(https ? { [TLS_PROXY]: { condition: 'service_healthy' } } : {}),
        ...Object.fromEntries(
          Object.keys(app).map((name) => [name, { condition: 'service_started' }]),
        ),
      },
    }
  }
  return {
    name: project,
    services,
    networks: { sandbox: { internal: true }, egress: {} },
  }
}
