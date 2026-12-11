import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { TLS_PROXY } from '../compose.ts'
import type { TesterConfig } from '../scenario.ts'

/** Chromium flags with no Playwright MCP option of their own (they go in its config file). */
export function browserArgs(c: Pick<TesterConfig, 'secureOrigins' | 'httpsHosts'>): string[] {
  return [
    ...(c.secureOrigins.length
      ? [`--unsafely-treat-insecure-origin-as-secure=${c.secureOrigins.join(',')}`]
      : []),
    // serveHttps: https://shop goes to the TLS proxy, which forwards to http://shop:<port>.
    ...(c.httpsHosts?.length
      ? [`--host-resolver-rules=${c.httpsHosts.map((h) => `MAP ${h} ${TLS_PROXY}`).join(',')}`]
      : []),
  ]
}

/** Adds the run's CA to the NSS database Chromium reads on Linux (~/.pki/nssdb). */
export function trustRunCa(caFile: string, nssDir: string): void {
  mkdirSync(nssDir, { recursive: true })
  const db = `sql:${nssDir}`
  execFileSync('certutil', ['-N', '-d', db, '--empty-password'], { stdio: 'pipe' })
  execFileSync('certutil', ['-A', '-d', db, '-n', 'ai-testers run CA', '-t', 'C,,', '-i', caFile], {
    stdio: 'pipe',
  })
}
