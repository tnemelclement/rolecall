import type { WaitResult } from '../orchestrator/bus.ts'

/**
 * Waits for events across as many long-poll calls as needed: the orchestrator answers every
 * 25 s at most, because Node's fetch aborts after 300 s without response headers.
 */
export async function waitForEvents(
  orchestratorUrl: string,
  names: string[],
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<WaitResult> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const res = await fetchImpl(`${orchestratorUrl}/wait`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ names, timeoutMs: Math.max(1, deadline - Date.now()) }),
    })
    if (!res.ok) throw new Error(`/wait: HTTP ${res.status} ${await res.text()}`)
    const result = (await res.json()) as WaitResult
    if (result.ok || result.reason === 'never' || Date.now() >= deadline) return result
  }
}
