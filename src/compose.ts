import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parse } from 'yaml'
import type { ResolvedScenario } from './scenario.ts'

export const IMAGE = 'ai-testers:local'
const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1'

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
  `AIT_SECRETS_${testerId.toUpperCase().replace(/-/g, '_')}`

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
  const doc = parse(readFileSync(composeFile, 'utf8')) as { services?: Record<string, Service> }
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
  } = {},
): Record<string, unknown> {
  const app = opts.app ?? (scenario.target.compose ? appServices(scenario.target.compose) : {})
  for (const reserved of ['mailpit', 'orchestrator'])
    if (reserved in app) throw new Error(`The app compose file cannot define "${reserved}"`)
  const credential = opts.credential ?? 'apiKey'
  const services: Record<string, Service> = {
    ...app,
    mailpit: {
      image: MAILPIT_IMAGE,
      environment: { MP_SMTP_AUTH_ACCEPT_ANY: '1', MP_SMTP_AUTH_ALLOW_INSECURE: '1' },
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
      },
      volumes: [`${runDir}:/run-out`],
      networks: SHARED_NETWORKS,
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
  for (const t of scenario.testers) {
    services[`tester-${t.id}`] = {
      image: IMAGE,
      pull_policy: 'never',
      command: ['node', 'src/tester/run.ts'],
      environment: {
        TESTER_ID: t.id,
        LIVE: scenario.live ? '1' : '0',
        HOME: '/tmp',
        ANTHROPIC_BASE_URL: 'http://orchestrator:4002',
        // A placeholder of the same kind as the real credential: the relay swaps it.
        ...(credential === 'apiKey'
          ? { ANTHROPIC_API_KEY: 'sk-ant-placeholder-swapped-by-relay' }
          : { CLAUDE_CODE_OAUTH_TOKEN: 'placeholder-swapped-by-relay' }),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // Interpolated by docker compose from the CLI's environment: not written to disk.
        TESTER_SECRETS: `\${${secretsVar(t.id)}:-{}}`,
      },
      // Own output folder only; persona read-only except its memory.
      volumes: [
        `${join(runDir, t.id)}:/run-out`,
        `${t.persona}:/persona:ro`,
        `${join(t.persona, 'memory')}:/persona/memory`,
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
