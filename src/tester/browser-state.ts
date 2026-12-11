import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Playwright MCP `--init-page` hook: on request, writes the browser's storage state (cookies,
 * localStorage) and the current page's URL, for a checkpoint. The tester process asks by
 * creating `request` in $ROLECALL_STATE_DIR and reads `state.json` back. Loaded once per MCP process
 * (require cache); every new page becomes the current one.
 */

type Page = {
  url(): string
  isClosed(): boolean
  context(): { storageState(): Promise<unknown> }
}

let current: Page | undefined
let polling = false

export default async ({ page }: { page: Page }): Promise<void> => {
  const dir = process.env.ROLECALL_STATE_DIR
  if (!dir) return
  current = page
  if (polling) return
  polling = true
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const request = join(dir, 'request')
  setInterval(async () => {
    if (!current || !existsSync(request)) return
    rmSync(request, { force: true })
    try {
      const state = await current.context().storageState()
      const tmp = join(dir, 'state.json.tmp')
      // Session cookies: readable by this user only.
      writeFileSync(
        tmp,
        JSON.stringify({ url: current.isClosed() ? '' : current.url(), storageState: state }),
        { mode: 0o600 },
      )
      renameSync(tmp, join(dir, 'state.json'))
    } catch (error) {
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ error: String(error) }), {
        mode: 0o600,
      })
    }
  }, 300).unref()
}
