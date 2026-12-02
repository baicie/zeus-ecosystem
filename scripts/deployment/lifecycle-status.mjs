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
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { sourceVerdict } from '../release/product-source.mjs'

const ROOT = process.cwd()
const OUT = path.join(ROOT, 'docs/acceptance/r26-final-lifecycle.json')
const HOURS = 60 * 60 * 1000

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
  if (report.toolingCommit !== head()) {
    return status(
      'DEPLOYMENT_ISOLATION_PASS',
      'INCOMPLETE',
      `report tooling commit ${String(report.toolingCommit).slice(0, 12)} is not HEAD ${head().slice(0, 12)}`,
      ['docs/acceptance/deployment-isolation.json'],
    )
  }
  const cases = Array.isArray(report.cases) ? report.cases : []
  const problems = []
  if (report.passed !== true) problems.push('report did not pass')
  if (report.dimensions?.DEPLOYMENT_ISOLATION !== 'PASS') problems.push('DEPLOYMENT_ISOLATION is not PASS')
  if (cases.length !== 18) problems.push(`report has ${cases.length} cases, expected 18`)
  if (problems.length > 0) {
    return status('DEPLOYMENT_ISOLATION_PASS', 'FAIL', problems.join('; '), [
      'docs/acceptance/deployment-isolation.json',
    ])
  }
  return status('DEPLOYMENT_ISOLATION_PASS', 'PASS', '18/18 cases, bound to HEAD', [
    'docs/acceptance/deployment-isolation.json',
  ])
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
  const unhealthy = (latest.containers ?? []).filter(
    container => container.running !== true || container.health !== 'healthy' || container.restarts !== 0,
  )
  if (unhealthy.length > 0) {
    return status(
      'PRODUCTION_ACCEPTED',
      'FAIL',
      unhealthy.map(container => `${container.name} running=${container.running} health=${container.health} restarts=${container.restarts}`).join('; '),
      ['temp/deploy/production/observation.json'],
    )
  }
  const missing = ['playground', 'admin', 'ai'].filter(
    unit => !existsSync(path.join(ROOT, 'temp/deploy/production/adoption', `${unit}.json`)),
  )
  if (missing.length > 0) {
    return status(
      'PRODUCTION_ACCEPTED',
      'INCOMPLETE',
      `adoption records not archived locally: ${missing.join(', ')}`,
      ['temp/deploy/production/observation.json'],
    )
  }
  const mismatched = []
  for (const unit of ['playground', 'admin', 'ai']) {
    const adopted = readJson(`temp/deploy/production/adoption/${unit}.json`)
    const journal = readJson(`temp/deploy/production/adoption/${unit}.journal.json`)
    if (!journal) {
      mismatched.push(`${unit}: no archived journal`)
      continue
    }
    if (adopted?.candidateId !== journal.candidateId) {
      mismatched.push(
        `${unit}: adopted ${String(adopted?.candidateId).slice(7, 19)} journal ${String(journal.candidateId).slice(7, 19)}`,
      )
    }
  }
  if (mismatched.length > 0) {
    return status(
      'PRODUCTION_ACCEPTED',
      'FAIL',
      `adoption records do not name their committed journal: ${mismatched.join('; ')}`,
      ['temp/deploy/production/adoption', 'temp/deploy/production/observation.json'],
    )
  }
  return status(
    'PRODUCTION_ACCEPTED',
    'PASS',
    'three containers healthy, zero restarts, adoption records archived',
    ['temp/deploy/production/observation.json', 'temp/deploy/production/adoption'],
  )
}

function observationStatus() {
  const observation = readJson('temp/deploy/production/observation.json')
  if (!observation) return status('OBSERVATION_COMPLETE', 'INCOMPLETE', 'no production observation')
  const start = Date.parse(observation.startedAt)
  const elapsed = Date.now() - start
  const required = Number(observation.minimumHours ?? 48) * HOURS
  if (observation.status === 'COMPLETE' && elapsed >= required) {
    return status('OBSERVATION_COMPLETE', 'PASS', `${(elapsed / HOURS).toFixed(1)}h observed`, [
      'temp/deploy/production/observation.json',
    ])
  }
  return status(
    'OBSERVATION_COMPLETE',
    'IN_PROGRESS',
    `${(elapsed / HOURS).toFixed(1)}h of ${observation.minimumHours ?? 48}h observed`,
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

try {
  main()
} catch (error) {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
