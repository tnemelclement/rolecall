import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { parse } from 'yaml'
import { type ResolvedScenario, testerEmail } from './scenario.ts'

export const IMAGE = 'ai-testers:local'
const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1'

type Service = Record<string, unknown>

/**
 * Two networks: `sandbox` is internal (no route to the internet) and holds everything the
 * testers may talk to; `egress` is a normal network. Testers sit on `sandbox` only, so their
 * browser can reach the app and Mailpit and nothing else; the agent reaches the Anthropic API
 * through the orchestrator's allowlisting proxy.
 */
const SHARED_NETWORKS = ['sandbox', 'egress']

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
  app: Record<string, Service> = scenario.target.compose
    ? appServices(scenario.target.compose)
    : {},
): Record<string, unknown> {
  const sandboxHosts = ['orchestrator', 'mailpit', ...Object.keys(app)]
  const services: Record<string, Service> = {
    ...app,
    mailpit: {
      image: MAILPIT_IMAGE,
      environment: { MP_SMTP_AUTH_ACCEPT_ANY: '1', MP_SMTP_AUTH_ALLOW_INSECURE: '1' },
      ports: ['8025'],
      networks: SHARED_NETWORKS,
    },
    orchestrator: {
      image: IMAGE,
      pull_policy: 'never',
      command: ['node', 'src/orchestrator/server.ts'],
      environment: { RUN_DIR: '/run-out' },
      volumes: [`${runDir}:/run-out`],
      networks: SHARED_NETWORKS,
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
        TESTER_EMAIL: testerEmail(t),
        LIVE: scenario.live ? '1' : '0',
        HTTPS_PROXY: 'http://orchestrator:4001',
        NO_PROXY: sandboxHosts.join(','),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // Passed through from the shell running the CLI: never written to disk.
        ANTHROPIC_API_KEY: null,
        CLAUDE_CODE_OAUTH_TOKEN: null,
      },
      volumes: [`${runDir}:/run-out`, `${t.persona}:/persona`],
      // shortcut: live mode joins the egress network to publish the noVNC port, so the browser
      // could reach the internet if --allowed-origins were bypassed; a noVNC relay would fix it.
      networks: scenario.live ? SHARED_NETWORKS : ['sandbox'],
      ports: scenario.live ? ['6080'] : [],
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
