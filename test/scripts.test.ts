import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

/**
 * `pnpm <name>` runs pnpm's own command when one has that name, even if a script does too in
 * some forms (`pnpm --filter pkg clean` removed node_modules instead of running `clean`).
 * pnpm 10's built-in commands (`pnpm help`), aliases included.
 */
const PNPM_BUILTINS = `access init recursive multi m add install i install-test it update up upgrade
outdated audit change version lane bugs issues list ls ll la licenses licences fund why view info
show v sbom whoami deprecate undeprecate unpublish star unstar stars dist-tag dist-tags ping doctor
search s se find rebuild rb pack publish stage remove uninstall rm un uni patch patch-commit
patch-remove peers set-script ss test t tst run run-script tasks pipeline exec dlx create
completion start stop restart find-hash runtime rt env shim bin clean purge ci clean-install ic
install-clean root prefix config c get set pkg pack-app store cache cat-file cat-index
ignored-builds approve-builds permissions approve link ln import dedupe deploy prune fetch unlink
dislink docs home repo self-update setup login adduser team owner owners logout with edit profile
token xmas help`.split(/\s+/)
/** Built-ins that do run the script of that name. */
const RUN_SCRIPT = ['test', 't', 'tst', 'start', 'stop', 'restart']

const scripts = Object.keys(
  (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts,
)

test('no script is named after a pnpm built-in command', () => {
  for (const name of scripts)
    assert.ok(
      !PNPM_BUILTINS.includes(name) || RUN_SCRIPT.includes(name),
      `script "${name}" is also a pnpm command: rename it (e.g. "rolecall:${name}")`,
    )
})

test('the README, the Makefile and the CLI only call our scripts or safe pnpm commands', () => {
  const docs = ['README.md', 'Makefile', 'src/cli.ts']
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n')
  const called = [...docs.matchAll(/(?:^|[`'"]|\t)pnpm\s+([a-z][\w:.-]*)/gm)].map((m) => m[1] ?? '')
  assert.ok(called.length > 5)
  for (const name of called)
    assert.ok(
      scripts.includes(name) || ['install', 'run', 'exec', 'dlx', 'help'].includes(name),
      `"pnpm ${name}" is neither a script of package.json nor a safe pnpm command`,
    )
})
