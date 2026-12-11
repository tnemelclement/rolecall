import { resolve } from 'node:path'

/**
 * Browser tools a tester may use. Anything else from Playwright MCP is refused, in particular
 * browser_evaluate and browser_run_code_unsafe (arbitrary code in the page or in the MCP server).
 */
export const BROWSER_TOOLS = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_hover',
  'browser_drag',
  'browser_press_key',
  'browser_handle_dialog',
  'browser_file_upload',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_wait_for',
  'browser_tabs',
  'browser_resize',
  'browser_close',
  'browser_start_tracing',
  'browser_stop_tracing',
].map((t) => `mcp__playwright__${t}`)

/** Hidden from the model altogether, on top of the refusal in isToolAllowed. */
export const BLOCKED_BROWSER_TOOLS = [
  'browser_evaluate',
  'browser_run_code_unsafe',
  'browser_network_request',
  'browser_network_requests',
  'browser_start_recording',
  'browser_stop_recording',
].map((t) => `mcp__playwright__${t}`)

const TESTER_TOOLS = [
  'emit_event',
  'wait_for_event',
  'list_events',
  'check_inbox',
  'read_email',
  'wait_for_email',
  'send_email',
  'record_observation',
  'get_browser_errors',
  'report_expectations',
].map((t) => `mcp__tester__${t}`)

const inside = (path: unknown, dir: string) =>
  typeof path === 'string' && (resolve(path) === dir || resolve(path).startsWith(`${dir}/`))

/**
 * File reads in the persona and the tester's own output folder, except state/ and resume/
 * (browser session cookies); writes in memory/ only.
 */
export function isToolAllowed(
  name: string,
  input: Record<string, unknown>,
  dirs: { persona: string; out: string; memory: string },
): boolean {
  if (BROWSER_TOOLS.includes(name) || TESTER_TOOLS.includes(name)) return true
  const path = input.file_path ?? input.path ?? dirs.persona
  if (['Read', 'Glob', 'Grep'].includes(name))
    return (
      inside(path, dirs.persona) ||
      (inside(path, dirs.out) &&
        !inside(path, `${dirs.out}/state`) &&
        !inside(path, `${dirs.out}/resume`))
    )
  if (['Write', 'Edit'].includes(name)) return inside(path, dirs.memory)
  return false
}

/** Dotenv file for Playwright MCP's secrets: the agent types names, the browser types values. */
export function secretsDotenv(secrets: Record<string, string>): string {
  const quote = (v: string) =>
    `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`
  return Object.entries(secrets)
    .map(([k, v]) => `${k}=${quote(v)}\n`)
    .join('')
}
