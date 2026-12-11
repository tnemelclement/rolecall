import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Playwright MCP `--init-page` hook, loaded by the MCP server for every page it opens. Streams
 * the page over CDP (Page.startScreencast) and keeps the latest frame in one file; the tester
 * process relays it to the orchestrator. It runs inside the MCP process, which holds no token.
 */

type Cdp = {
  on(event: 'Page.screencastFrame', fn: (f: { data: string; sessionId: number }) => void): void
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}
type Page = { url(): string; context(): { newCDPSession(page: Page): Promise<Cdp> } }

/** At most this often, so a busy page costs a few frames per second, not sixty. */
const MIN_INTERVAL_MS = 400

export default async ({ page }: { page: Page }): Promise<void> => {
  const dir = process.env.ROLECALL_FRAMES_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  const cdp = await page.context().newCDPSession(page)
  let pending: string | undefined
  let last = 0
  let scheduled = false
  const flush = () => {
    scheduled = false
    if (!pending) return
    last = Date.now()
    const tmp = join(dir, 'frame.json.tmp')
    // One file, renamed into place: the reader never sees half a frame.
    writeFileSync(tmp, JSON.stringify({ url: page.url(), at: last, data: pending }))
    renameSync(tmp, join(dir, 'frame.json'))
    pending = undefined
  }
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    pending = data
    // The last frame of a burst is kept and written once the interval is over.
    if (scheduled) return
    scheduled = true
    setTimeout(flush, Math.max(0, MIN_INTERVAL_MS - (Date.now() - last)))
  })
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 60,
    maxWidth: 960,
    maxHeight: 600,
  })
}
