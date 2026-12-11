/**
 * The tester's live feed for the dashboard: its thoughts and one short line per action.
 * Secret values never reach it: the agent only knows credential names (Playwright MCP fills the
 * values and masks them in what it reads back), and `redact` replaces any value that slips
 * through with the same `<secret>` placeholder as scenario.json.
 */

export type FeedKind = 'say' | 'act' | 'bug' | 'ux' | 'feeling'
export type FeedEntry = { kind: FeedKind; text: string }

const MAX = 280

const clip = (s: string) => (s.length > MAX ? `${s.slice(0, MAX - 1)}…` : s)
const q = (v: unknown) => `“${clip(String(v ?? '').trim())}”`
const base = (p: unknown) =>
  String(p ?? '')
    .split('/')
    .pop()
/** What the agent named: `element`, or `target` unless it is a bare snapshot ref (f3e15). */
const what = (input: Record<string, unknown>) => {
  const raw = String(input.element ?? input.target ?? input.ref ?? '').trim()
  // A Playwright locator, getByRole('button', { name: 'Pay' }) or getByLabel('Email'): its name.
  const name =
    raw.match(/name:\s*'([^']+)'/)?.[1] ?? raw.match(/^getBy\w+\('([^']+)'\)$/)?.[1] ?? raw
  return name && !/^[a-z]?\d*e\d+$/.test(name) ? q(name) : 'an element'
}
/** Links in emails carry login and tracking tokens: never show a query string. */
const noQuery = (text: string) => text.replace(/(https?:\/\/[^\s?#"'<>]*)[?#][^\s"'<>)]*/g, '$1')

/** Replaces every secret value (4 characters or more) with `<secret>`. */
export function redact(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) if (s.length >= 4) out = out.replaceAll(s, '<secret>')
  return out
}

/** One short line for a tool call: "Click “Order”", "Wait for email “confirmation”". */
export function describeAction(tool: string, input: Record<string, unknown>): string {
  const name = tool.replace(/^mcp__(playwright|tester)__/, '')
  switch (name) {
    case 'browser_navigate':
      return `Go to ${noQuery(String(input.url))}`
    case 'browser_navigate_back':
      return 'Go back'
    case 'browser_click':
      return `Click ${what(input)}`
    case 'browser_type':
      // Never the typed value: it can be a login code, an email address or a password.
      return `Type into ${what(input)}${input.submit ? ' and submit' : ''}`
    case 'browser_fill_form': {
      const fields = Array.isArray(input.fields) ? (input.fields as { name?: string }[]) : []
      return `Fill in ${fields.map((f) => q(f.name)).join(', ') || 'a form'}`
    }
    case 'browser_select_option':
      return `Choose ${q(input.values)} in ${what(input)}`
    case 'browser_hover':
      return `Hover ${what(input)}`
    case 'browser_drag':
      return `Drag ${q(input.startElement)} to ${q(input.endElement)}`
    case 'browser_press_key':
      return `Press ${input.key}`
    case 'browser_handle_dialog':
      return input.accept ? 'Accept the dialog' : 'Dismiss the dialog'
    case 'browser_file_upload':
      return `Upload ${(Array.isArray(input.paths) ? input.paths : []).map(base).join(', ')}`
    case 'browser_snapshot':
      return 'Read the page'
    case 'browser_take_screenshot':
      return 'Take a screenshot'
    case 'browser_wait_for':
      return input.text ? `Wait for ${q(input.text)} on the page` : 'Wait a moment'
    case 'browser_tabs':
      return `Tabs: ${input.action}`
    case 'emit_event':
      return `Emit ${input.name}${input.key ? ` (key ${input.key})` : ''}`
    case 'wait_for_event':
      return `Wait for the event ${input.name}`
    case 'check_inbox':
      return 'Check the inbox'
    case 'read_email':
      return 'Read an email'
    case 'wait_for_email':
      return `Wait for the email ${q(input.subjectContains)}`
    case 'send_email':
      return `Email ${input.to}: ${q(input.subject)}`
    case 'report_expectations':
      return 'Judge the expected results'
    case 'get_browser_errors':
      return 'Check the browser errors'
    case 'record_observation':
      return `Note a ${input.kind === 'ux' ? 'UX friction' : input.kind}`
    case 'Read':
    case 'Glob':
      return `Read ${base(input.file_path ?? input.pattern)}`
    case 'Write':
    case 'Edit':
      return `Write ${base(input.file_path)}`
    default:
      return name.replace(/^browser_/, '').replaceAll('_', ' ')
  }
}

export const feedText = (text: string, secrets: string[]) =>
  clip(noQuery(redact(text.trim(), secrets)))
