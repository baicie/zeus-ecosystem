#!/usr/bin/env node
/**
 * Turn a matrix run into the report the release candidate binds to.
 *
 * The matrix report is a run log. The release candidate reads
 * `docs/acceptance/deployment-isolation.json`, which has to name the tooling
 * commit, the scope policy it measured, the candidate images and the platform.
 * Writing that shape in one place keeps a hand-edited summary from becoming
 * evidence: every field comes from the matrix or from the files it names.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  REQUIRED_SCENARIOS,
  buildIsolationReport,
  scopePolicyDigest,
} from './isolation-evidence.mjs'

const ROOT = process.cwd()

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function sha256OfFile(file) {
  return `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`
}

function main() {
  const args = process.argv.slice(2)
  const value = flag => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }
  const matrixFile = path.resolve(value('--matrix') ?? 'temp/deploy/isolation-r26-final/isolation-matrix.json')
  const outFile = path.resolve(value('--out') ?? 'docs/acceptance/deployment-isolation.json')
  const scopeFile = path.resolve(value('--scope-policy') ?? 'scripts/deployment/deployment-scope.mjs')

  for (const [label, file] of [
    ['matrix report', matrixFile],
    ['scope policy', scopeFile],
  ]) {
    if (!existsSync(file)) {
      console.error(`REFUSED: ${label} ${file} does not exist`)
      process.exitCode = 2
      return
    }
  }

  const matrix = readJson(matrixFile)
  if (matrix.schema !== 'zeus.deployment-isolation-matrix/v1') {
    console.error(`REFUSED: ${matrixFile} is ${JSON.stringify(matrix.schema)}, not a matrix report`)
    process.exitCode = 2
    return
  }
  if (matrix.diagnosticOnly === true) {
    console.error('REFUSED: a diagnostic matrix selection is not the eighteen-scenario evidence')
    process.exitCode = 2
    return
  }
  if (matrix.passed !== true) {
    console.error('REFUSED: the matrix report did not pass')
    process.exitCode = 2
    return
  }
  if (matrix.cases?.length !== 18) {
    console.error(`REFUSED: the matrix report has ${matrix.cases?.length ?? 0} cases; the contract is 18`)
    process.exitCode = 2
    return
  }
  for (const unit of Object.keys(REQUIRED_SCENARIOS)) {
    const found = new Set(
      (matrix.cases ?? []).filter(entry => entry.unit === unit).map(entry => entry.scenario),
    )
    for (const scenario of REQUIRED_SCENARIOS[unit]) {
      if (!found.has(scenario)) {
        console.error(`REFUSED: ${unit} is missing ${scenario}`)
        process.exitCode = 2
        return
      }
    }
  }
  const productionComposeMeasured = ['playground', 'admin', 'ai'].every(unit =>
    (matrix.composeTemplates?.[unit] ?? []).some(
      entry => entry.path === `infra/deployment/production/${unit}/compose.yml`,
    ),
  )

  const report = buildIsolationReport({
    matrixReport: matrix,
    candidateId: matrix.candidateId,
    toolingCommit: matrix.toolingCommit,
    scopePolicySha256: scopePolicyDigest(readFileSync(scopeFile).toString()),
    productionComposeMeasured,
    measuredAt: new Date().toISOString(),
  })
  if (!report.passed) {
    console.error(`REFUSED: the report re-derives as FAILED: ${report.problems.join('; ')}`)
    process.exitCode = 1
    return
  }
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  console.log(`PASS ${path.relative(ROOT, outFile)}`)
  console.log(`  tooling:  ${report.toolingCommit}`)
  console.log(`  candidate:${report.candidateId}`)
  console.log(`  cases:    ${report.cases.length}`)
  console.log(`  platform: ${report.platform?.host ?? 'UNKNOWN'} / docker ${report.platform?.docker ?? 'UNKNOWN'}`)
}

main()
