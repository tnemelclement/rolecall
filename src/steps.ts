import { spawn } from 'node:child_process'
import type { Step } from './scenario.ts'

export type StepResult = { ok: true } | { ok: false; error: string }

/** The run's own secrets never reach a setup command. */
const PRIVATE_ENV = /^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|AIT_.*)$/

export function stepEnv(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => !PRIVATE_ENV.test(k))),
    ...extra,
  }
}

function runCommand(command: string, timeoutMs: number, cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<StepResult>((resolve) => {
    let output = ''
    const child = spawn('sh', ['-c', command], { cwd, env, timeout: timeoutMs })
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('error', (error) => resolve({ ok: false, error: String(error) }))
    child.on('close', (code, signal) => {
      if (code === 0) return resolve({ ok: true })
      const tail = output.trim().split('\n').slice(-5).join('\n')
      resolve({
        ok: false,
        error: `\`${command}\` exited with ${code ?? signal}${tail ? `: ${tail}` : ''}`,
      })
    })
  })
}

/** HTTP step. Connection errors are retried until the timeout: the app may still be starting. */
async function runRequest(
  st: Extract<Step, { url: string }>,
  url: string,
  fetchImpl: typeof fetch,
): Promise<StepResult> {
  const deadline = Date.now() + st.timeoutSeconds * 1000
  for (;;) {
    try {
      const res = await fetchImpl(url, {
        method: st.method,
        headers: st.headers,
        ...(st.body === undefined ? {} : { body: st.body }),
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      })
      if (res.ok) return { ok: true }
      return { ok: false, error: `${st.method} ${st.url}: HTTP ${res.status}` }
    } catch (error) {
      if (Date.now() >= deadline)
        return { ok: false, error: `${st.method} ${st.url}: ${String(error)}` }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

/**
 * Runs steps in order, stops at the first failure.
 * @param resolveUrl maps a URL of a compose service (http://shop:3000) to its published port
 */
export async function runSteps(
  steps: Step[],
  ctx: {
    cwd: string
    env: NodeJS.ProcessEnv
    resolveUrl?: (url: string) => string
    fetchImpl?: typeof fetch
  },
): Promise<StepResult> {
  for (const st of steps) {
    let result: StepResult
    try {
      result =
        'command' in st
          ? await runCommand(st.command, st.timeoutSeconds * 1000, ctx.cwd, ctx.env)
          : await runRequest(st, ctx.resolveUrl?.(st.url) ?? st.url, ctx.fetchImpl ?? fetch)
    } catch (error) {
      result = { ok: false, error: String(error) }
    }
    if (!result.ok) return result
  }
  return { ok: true }
}
