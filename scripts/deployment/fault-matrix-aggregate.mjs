/**
 * Collects the per-case verdicts into the document the report format asks for.
 *
 * The aggregate exits non-zero when any case failed, which is the whole point:
 * the previous matrix printed a table and always succeeded, so CI and a human
 * reading the same run disagreed about whether anything was wrong.
 *
 * It also refuses to call a run complete when a case produced no verdict file.
 * A missing file is not a pass — it is a case that did not run, and a matrix
 * that silently covers four of five points is worse than one that says so.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const value = flag => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}
const multi = flag => {
  const index = args.indexOf(flag)
  if (index === -1) return []
  const out = []
  for (let cursor = index + 1; cursor < args.length && !args[cursor].startsWith('--'); cursor += 1) {
    out.push(args[cursor])
  }
  return out
}

const runId = value('--run-id')
const sourceCommit = value('--source-commit')
const directory = value('--dir')
const out = value('--out')
const caseIds = multi('--cases')

const cases = []
const problems = []

for (const id of caseIds) {
  const file = `${directory}/${id}-verdict.json`
  if (!existsSync(file)) {
    cases.push({
      id,
      expected: null,
      observed: 'NOT_RUN',
      passed: false,
      problems: [`no verdict file at ${file}`],
    })
    problems.push(`${id}: did not run`)
    continue
  }
  const verdict = JSON.parse(readFileSync(file, 'utf8'))
  cases.push({
    id,
    expected: verdict.expected,
    observed: verdict.observed,
    passed: verdict.passed === true,
    ...(verdict.problems?.length > 0 ? { problems: verdict.problems } : {}),
  })
  if (verdict.passed !== true) {
    problems.push(`${id}: ${(verdict.problems ?? []).join('; ') || 'did not pass'}`)
  }
}

const passed = problems.length === 0
const document = {
  schema: 'zeus.deployment-fault-matrix/v1',
  runId,
  sourceCommit,
  checkedAt: new Date().toISOString(),
  cases,
  problems,
  passed,
}
writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`)

for (const entry of cases) {
  console.log(
    `${entry.id.padEnd(17)} ${String(entry.expected).padEnd(20)} ` +
      `${String(entry.observed).padEnd(20)} ${entry.passed ? 'PASS' : 'FAIL'}`,
  )
}
if (!passed) {
  console.error(`\n${problems.length} case(s) did not meet their expectation`)
}
process.exitCode = passed ? 0 : 1
