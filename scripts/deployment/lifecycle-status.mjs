#!/usr/bin/env node
/**
 * The eight lifecycle states, each read from its own evidence.
 *
 * A green production page answers "it is serving". It does not answer whether
 * the source was accepted, whether the deployment engine was isolated, whether
 * the images can be delivered independently, or whether the observation period
 * ended. This document keeps those questions apart so one cannot stand in for
 * another.
 *
 * Every PASS names the report it read. A missing report is INCOMPLETE, not a
 * pass and not a guess; a report for another tooling commit is stale and is
 * refused for the same reason the release evidence refuses it.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { sourceVerdict } from '../release/product-source.mjs'
import { deploymentIsolationPasses, scopePolicyDigest } from './isolation-evidence.mjs'
import { unitAdoptionProof } from './production-adoption.mjs'
import { ADOPTION_ORDER } from './production-topology.mjs'
import { OBSERVATION_FILE, observationProgress, readObservationJournals } from './observation-window.mjs'

const ROOT = process.cwd()
const OUT = path.join(ROOT, 'docs/acceptance/r26-final-lifecycle.json')

function readJson(file) {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'))
  } catch {
    return undefined
  }
}

function head() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
}

/**
 * Whether the isolation report still describes the deployment tooling at HEAD.
 *
 * An isolation report is a claim about a commit's deployment engine. A
 * docs-only commit after the run does not change that engine, and treating the
 * report as stale would make the evidence unusable for the life of the tree.
 * The reverse is what matters: if any file the engine can execute — or the
 * production compose the matrix measured — changed, the claim is about a
 * different engine and must not be carried forward.
 *
 * This is deliberately a superset of `scripts/deploy.mjs`'s imports. The
 * closure crosses `scripts/release/`, and a path list that guessed the imports
 * would silently miss the next one.
 */
export const DEPLOYMENT_TOOLING_PATHS = Object.freeze([
  'scripts/',
  'infra/deployment/production/',
  'package.json',
  'pnpm-lock.yaml',
])

/**
 * Evidence readers and observation probes do not execute a deployment.
 *
 * They read the deployment engine's output, so changing them must not
 * invalidate the isolation matrix that measured the engine. Tests are in the
 * same category: they assert behavior but are not part of the shipped
 * transaction.
 */
export const DEPLOYMENT_TOOLING_EXCLUSIONS = Object.freeze([
  'scripts/__tests__/',
  'scripts/deployment/lifecycle-status.mjs',
  'scripts/deployment/observe.mjs',
  'scripts/deployment/observation-browser.mjs',
  'scripts/deployment/observation-window.mjs',
  'scripts/deployment/historical-adoption-assessment.mjs',
  'scripts/deployment/production-baseline.mjs',
])

export function deploymentToolingVerdict({ root = ROOT, recorded, headCommit }) {
  if (typeof recorded !== 'string' || !/^[0-9a-f]{40}$/.test(recorded)) {
    return { state: 'UNSTAMPED', changed: [], why: 'the report names no tooling commit' }
  }

  const current =
    headCommit ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  if (recorded === current) return { state: 'CURRENT', recorded, head: current, changed: [] }

  try {
    execFileSync('git', ['cat-file', '-e', `${recorded}^{commit}`], {
      cwd: root,
      stdio: 'ignore',
    })
  } catch {
    return {
      state: 'UNKNOWN',
      recorded,
      head: current,
      changed: [],
      why: `git has no commit ${recorded}`,
    }
  }

  let changed
  try {
    changed = execFileSync(
      'git',
      ['diff', '--name-only', recorded, current, '--', ...DEPLOYMENT_TOOLING_PATHS],
      { cwd: root, encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean)
      .filter(file => !DEPLOYMENT_TOOLING_EXCLUSIONS.some(prefix =>
        file === prefix || file.startsWith(prefix)))
  } catch (error) {
    return {
      state: 'UNKNOWN',
      recorded,
      head: current,
      changed: [],
      why: `git could not compare ${recorded.slice(0, 12)} with ${current.slice(0, 12)}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    }
  }

  if (changed.length === 0) {
    return { state: 'EQUIVALENT', recorded, head: current, changed: [] }
  }
  return {
    state: 'STALE',
    recorded,
    head: current,
    changed,
    why: `${changed.length} deployment tooling file(s) changed after the report`,
  }
}

function sha256File(file) {
  return `sha256:${createHash('sha256').update(readFileSync(path.join(ROOT, file))).digest('hex')}`
}

/**
 * The ways the isolation report can stop being the evidence it claims to be.
 *
 * A `passed: true` field is not enough: the rows are re-derived, the scope
 * policy digest is recomputed from the module the report names, and each
 * production compose it measured is hashed again. A report whose rows still
 * pass while its policy or compose changed is a report about another engine.
 */
export function isolationReportProblems(root, report) {
  const problems = []
  if (!report || report.schema !== 'zeus.ecosystem.deployment-isolation/v1') {
    return [`${root}: not an isolation report`]
  }
  const rederived = deploymentIsolationPasses(report)
  problems.push(...rederived.problems)
  if (report.passed !== true) problems.push('report did not pass')
  if (report.cases?.length !== 18) {
    problems.push(`report has ${report.cases?.length ?? 0} cases, expected 18`)
  }
  if (report.dimensions?.DEPLOYMENT_ISOLATION !== 'PASS') {
    problems.push('DEPLOYMENT_ISOLATION is not PASS')
  }
  if (report.dimensions?.PRODUCTION_TOPOLOGY_COMPATIBILITY !== 'PASS') {
    problems.push('PRODUCTION_TOPOLOGY_COMPATIBILITY is not PASS')
  }
  if (report.productionTopologyCompatible !== true) {
    problems.push('the report did not measure the production compose topology')
  }

  const scopeFile = 'scripts/deployment/deployment-scope.mjs'
  try {
    const currentScope = scopePolicyDigest(readFileSync(path.join(root, scopeFile)).toString())
    if (report.scopePolicySha256 !== currentScope) {
      problems.push(
        `scope policy digest ${String(report.scopePolicySha256).slice(0, 19)} does not match ${scopeFile}`,
      )
    }
  } catch (error) {
    problems.push(`could not read ${scopeFile}: ${error instanceof Error ? error.message : String(error)}`)
  }

  for (const unit of ['playground', 'admin', 'ai']) {
    const expectedPath = `infra/deployment/production/${unit}/compose.yml`
    const templates = Array.isArray(report.composeTemplates?.[unit])
      ? report.composeTemplates[unit]
      : []
    const measured = templates.find(entry => entry.path === expectedPath)
    if (!measured) {
      problems.push(`${unit}: the production compose ${expectedPath} is not in the report`)
      continue
    }
    try {
      const actual = sha256File(expectedPath)
      if (measured.sha256 !== actual) {
        problems.push(`${unit}: ${expectedPath} changed since the report`)
      }
    } catch (error) {
      problems.push(`${unit}: could not hash ${expectedPath}: ${error.message}`)
    }
  }

  return problems
}

function current(root, commit, fallback) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return fallback
  return sourceVerdict({ root, recorded: commit, tree: head() }).state
}

function status(name, verdict, detail, evidence = []) {
  return { status: name, verdict, detail, evidence }
}

function engineering(root) {
  const report = readJson('temp/release/unit-tests.json')
  if (!report) return status('ENGINEERING_COMPLETE', 'INCOMPLETE', 'no unit-test report')
  const freshness = current(root, report.sourceCommit, 'UNSTAMPED')
  if (!['CURRENT', 'EQUIVALENT'].includes(freshness)) {
    return status('ENGINEERING_COMPLETE', 'INCOMPLETE', `unit-test report is ${freshness}`, [
      'temp/release/unit-tests.json',
    ])
  }
  if (report.passed !== true || report.exitCode !== 0 || report.failedCount !== 0) {
    return status(
      'ENGINEERING_COMPLETE',
      'FAIL',
      `unit tests passed=${report.passed} exit=${report.exitCode} failed=${report.failedCount}`,
      ['temp/release/unit-tests.json'],
    )
  }
  return status(
    'ENGINEERING_COMPLETE',
    'PASS',
    `${report.passedCount}/${report.total} tests, exit 0, ${freshness}`,
    ['temp/release/unit-tests.json'],
  )
}

function productAcceptance(root) {
  const candidate = readJson('temp/release-candidate.json')
  if (!candidate) return status('PRODUCT_ACCEPTED', 'INCOMPLETE', 'no release candidate')
  const freshness = current(root, candidate.commit, 'UNSTAMPED')
  if (!['CURRENT', 'EQUIVALENT'].includes(freshness)) {
    return status('PRODUCT_ACCEPTED', 'INCOMPLETE', `release candidate is ${freshness}`, [
      'temp/release-candidate.json',
    ])
  }
  const names = ['browser-gates', 'visual', 'cross-version', 'persistence-contract']
  const failures = names
    .map(name => [name, candidate.dimensions?.find(entry => entry.name === name)?.verdict])
    .filter(([, verdict]) => verdict !== 'PASS')
  if (failures.length > 0) {
    return status(
      'PRODUCT_ACCEPTED',
      'INCOMPLETE',
      `product dimensions not all PASS: ${failures.map(([name, verdict]) => `${name}=${verdict}`).join(', ')}`,
      ['temp/release-candidate.json'],
    )
  }
  return status('PRODUCT_ACCEPTED', 'PASS', `product dimensions PASS (${freshness})`, [
    'temp/release-candidate.json',
  ])
}

function isolation(root) {
  const report = readJson('docs/acceptance/deployment-isolation.json')
  if (!report) return status('DEPLOYMENT_ISOLATION_PASS', 'INCOMPLETE', 'no isolation report')

  const tooling = deploymentToolingVerdict({
    root,
    recorded: report.toolingCommit,
    headCommit: head(),
  })
  if (!['CURRENT', 'EQUIVALENT'].includes(tooling.state)) {
    return status(
      'DEPLOYMENT_ISOLATION_PASS',
      'INCOMPLETE',
      `report tooling commit ${String(report.toolingCommit).slice(0, 12)} is ${tooling.state} against HEAD ${head().slice(0, 12)}${
        tooling.changed.length > 0 ? `: ${tooling.changed.slice(0, 5).join(', ')}` : ''
      }`,
      ['docs/acceptance/deployment-isolation.json'],
    )
  }

  const problems = isolationReportProblems(root, report)
  if (problems.length > 0) {
    return status('DEPLOYMENT_ISOLATION_PASS', 'FAIL', problems.slice(0, 5).join('; '), [
      'docs/acceptance/deployment-isolation.json',
    ])
  }
  return status(
    'DEPLOYMENT_ISOLATION_PASS',
    'PASS',
    `18/18 cases, tooling ${tooling.state} (${String(report.toolingCommit).slice(0, 12)})`,
    ['docs/acceptance/deployment-isolation.json'],
  )
}

function rehearsal() {
  const transaction = readJson('temp/deploy/local/simulate/deployment-transaction.json')
  if (!transaction) return status('DEPLOYMENT_REHEARSED', 'INCOMPLETE', 'no local simulation report')
  if (transaction.status !== 'PASS' || transaction.acceptance?.decision !== 'LOCAL_VALIDATED') {
    return status(
      'DEPLOYMENT_REHEARSED',
      'FAIL',
      `status=${transaction.status} acceptance=${transaction.acceptance?.decision}`,
      ['temp/deploy/local/simulate/deployment-transaction.json'],
    )
  }
  return status(
    'DEPLOYMENT_REHEARSED',
    'PASS',
    'simulate transaction PASS, acceptance LOCAL_VALIDATED',
    ['temp/deploy/local/simulate/deployment-transaction.json'],
  )
}

function delivery(root) {
  const bundle = readJson('temp/deploy/evidence/release-evidence.json')
  if (!bundle) return status('DELIVERY_READY', 'INCOMPLETE', 'no release-evidence bundle')
  if (bundle.verdict !== 'PASS') {
    return status('DELIVERY_READY', 'INCOMPLETE', `bundle verdict ${bundle.verdict}`, [
      'temp/deploy/evidence/release-evidence.json',
    ])
  }
  const freshness = current(root, bundle.identity?.ecosystemCommit, 'UNSTAMPED')
  if (!['CURRENT', 'EQUIVALENT'].includes(freshness)) {
    return status(
      'DELIVERY_READY',
      'INCOMPLETE',
      `bundle ecosystem commit is ${freshness}; republish the changed product inputs`,
      ['temp/deploy/evidence/release-evidence.json'],
    )
  }
  return status('DELIVERY_READY', 'PASS', `bundle PASS (${freshness})`, [
    'temp/deploy/evidence/release-evidence.json',
  ])
}

function production(root) {
  const observation = readJson('temp/deploy/production/observation.json')
  if (!observation) return status('PRODUCTION_ACCEPTED', 'INCOMPLETE', 'no production observation')
  const latest = observation.samples?.at(-1)
  if (!latest) return status('PRODUCTION_ACCEPTED', 'INCOMPLETE', 'no production sample')
  const files = ['temp/deploy/production/adoption', OBSERVATION_FILE]
  const receipts = ADOPTION_ORDER.map(unit => unitAdoptionProof(root, unit))
  const problems = receipts.filter(receipt => receipt.problem)
  if (problems.length) {
    return status('PRODUCTION_ACCEPTED', problems.some(receipt => receipt.record) ? 'FAIL' : 'INCOMPLETE',
      problems.map(({ unit, problem }) => `${unit}: ${problem}`).join('; '), files)
  }
  for (const { unit, record } of receipts) {
    for (const product of Object.keys(record.products)) {
      const expected = record.observed?.containers?.find(container => container.serviceId === product)
      const actual = latest.containers?.find(container => container.id && container.id === expected?.containerId)
      if (!actual?.running || actual.health !== 'healthy' || actual.restarts !== 0 ||
          actual.image !== expected.imageId || latest.endpoints?.[unit] !== 200) {
        return status('PRODUCTION_ACCEPTED', 'FAIL', `${unit}: latest observation differs from the accepted container`, files)
      }
    }
  }
  return status('PRODUCTION_ACCEPTED', 'PASS', 'three healthy units match their committed receipts', files)
}

function observationStatus() {
  const observation = readJson(OBSERVATION_FILE)
  if (!observation) return status('OBSERVATION_COMPLETE', 'INCOMPLETE', 'no production observation')
  const progress = observationProgress(observation, Date.now(), readObservationJournals(ROOT))
  if (progress.problems.length > 0) {
    return status('OBSERVATION_COMPLETE', 'INCOMPLETE', progress.problems.join('; '), [
      'temp/deploy/production/observation.json',
    ])
  }
  const perUnit = progress.units
    .map(entry => `${entry.unit} ${entry.elapsedHours.toFixed(1)}h`)
    .join(', ')
  if (progress.complete) {
    return status(
      'OBSERVATION_COMPLETE',
      'PASS',
      `${progress.elapsedHours.toFixed(1)}h observed for all units (${perUnit})`,
      ['temp/deploy/production/observation.json'],
    )
  }
  return status(
    'OBSERVATION_COMPLETE',
    'IN_PROGRESS',
    `${progress.elapsedHours.toFixed(1)}h of ${progress.minimumHours}h observed for all units (${perUnit})`,
    ['temp/deploy/production/observation.json'],
  )
}

function legacyRemoved() {
  const baseline = readJson('infra/deployment/production/ai/ai-host-baseline.json')
  if (!baseline) return status('LEGACY_REMOVED', 'INCOMPLETE', 'no historical Host baseline')
  const retention = baseline.retention ?? {}
  const stillRetained = Object.entries(retention)
    .filter(([key, value]) => key !== 'why' && value === true)
    .map(([key]) => key)
  if (stillRetained.length > 0) {
    return status(
      'LEGACY_REMOVED',
      'BLOCKED',
      `retention policy still requires: ${stillRetained.join(', ')}`,
      ['infra/deployment/production/ai/ai-host-baseline.json'],
    )
  }
  return status(
    'LEGACY_REMOVED',
    'BLOCKED',
    'retention conditions are not satisfied; Task J4 cleanup has not run',
    ['infra/deployment/production/ai/ai-host-baseline.json'],
  )
}

function main() {
  const statuses = [
    engineering(ROOT),
    productAcceptance(ROOT),
    isolation(ROOT),
    rehearsal(),
    delivery(ROOT),
    production(ROOT),
    observationStatus(),
    legacyRemoved(),
  ]
  const complete = statuses.every(entry => entry.verdict === 'PASS')
  const report = {
    schema: 'zeus.ecosystem.lifecycle-status/v1',
    generatedAt: new Date().toISOString(),
    toolingCommit: head(),
    lifecycleComplete: complete,
    statuses,
  }
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`)
  for (const entry of statuses) console.log(`${entry.verdict.padEnd(12)} ${entry.status} — ${entry.detail}`)
  console.log(`${complete ? 'COMPLETE' : 'NOT_COMPLETE'} ${OUT}`)
  if (!complete) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
