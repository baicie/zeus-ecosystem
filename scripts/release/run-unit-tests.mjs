/**
 * Runs the unit suite and records what the runner actually said.
 *
 * ## Why the flag is not enough
 *
 * `release-candidate --unit-tests-passed` writes a report whose counts come from
 * whoever typed the flag. That is fine for a local aggregate — it says "the
 * caller says the tests are green" and the document says so — but it cannot be
 * the only unit-test evidence a production deployment rests on. A report a
 * person typed is a claim; a report a runner produced is a record.
 *
 * This runs `node --test` with the TAP reporter, parses the summary the runner
 * printed, and writes the report with the exit code attached. Nothing here
 * decides whether the suite passed: the exit code does, and it is recorded
 * whether or not it is zero.
 *
 * ## Why TAP and not the default reporter
 *
 * The default reporter's output is for people and changes between Node
 * versions. The TAP summary (`# tests`, `# pass`, `# fail`, `# skipped`) is
 * stable, and parsing it is a handful of regular expressions rather than a
 * dependency on a reporter's formatting.
 *
 * Usage:
 *   node scripts/release/run-unit-tests.mjs [--out <file>]
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { withGateIdentity } from './gate-identity.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const args = process.argv.slice(2)
const value = flag => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

const out = resolve(value('--out') ?? join(root, 'temp', 'release', 'unit-tests.json'))

/*
 * The pattern, not a list of files.
 *
 * Node expands the glob itself, so the set is whatever the tree contains when
 * the runner starts — a new test file is covered without anyone adding it to a
 * manifest, and a deleted one is not silently still "in the run".
 */
const PATTERN = 'scripts/__tests__/**/*.test.mjs'

const command = ['--test', '--test-reporter=tap', PATTERN]
const started = Date.now()
const run = spawnSync(process.execPath, command, {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
})
const durationMs = Date.now() - started

const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`

const summary = name => {
  const match = output.match(new RegExp(`^# ${name} (\\d+)$`, 'm'))
  return match ? Number(match[1]) : undefined
}

const tests = summary('tests')
const passed = summary('pass')
const failed = summary('fail')
const skipped = summary('skipped')

/*
 * A missing summary is a failure, not a zero.
 *
 * A runner that crashed before printing its summary produces no counts, and
 * recording `0 failed` for that would turn a crash into a pass. The exit code
 * is what decides `passed`; the counts are recorded as `null` when absent so a
 * reader sees "no summary" rather than "nothing failed".
 */
const exitCode = typeof run.status === 'number' ? run.status : -1
const report = withGateIdentity(root, {
  schema: 'zeus.ecosystem.unit-tests/v1',
  passed: exitCode === 0 && failed === 0 && tests !== undefined,
  exitCode,
  command: `node ${command.join(' ')}`,
  runner: `node ${process.version}`,
  durationMs,
  total: tests ?? null,
  passedCount: passed ?? null,
  failedCount: failed ?? null,
  skippedCount: skipped ?? null,
  /*
   * The tail of the runner's own output, for the case where the summary is
   * missing. Truncated: this is a pointer to the failure, not a substitute for
   * the log.
   */
  outputTail: tests === undefined ? output.trim().split('\n').slice(-40).join('\n') : undefined,
})

mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)

console.log(`${report.passed ? 'PASS' : 'FAIL'}  ${passed ?? '?'} passed, ${failed ?? '?'} failed, ${skipped ?? '?'} skipped (exit ${exitCode})`)
console.log(`report: ${out}`)

process.exitCode = report.passed ? 0 : 1
