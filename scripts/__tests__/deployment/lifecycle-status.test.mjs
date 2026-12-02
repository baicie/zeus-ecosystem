import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

import {
  deploymentToolingVerdict,
  isolationReportProblems,
  observationProgress,
} from '../../deployment/lifecycle-status.mjs'
import {
  REQUIRED_SCENARIOS,
  buildIsolationReport,
  scopePolicyDigest,
} from '../../deployment/isolation-evidence.mjs'

const ROOT = process.cwd()

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function repository() {
  const root = mkdtempSync(path.join(tmpdir(), 'zeus-lifecycle-'))
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'test@example.com')
  git(root, 'config', 'user.name', 'test')
  mkdirSync(path.join(root, 'scripts/deployment'), { recursive: true })
  mkdirSync(path.join(root, 'infra/deployment/production/playground'), { recursive: true })
  mkdirSync(path.join(root, 'infra/deployment/production/admin'), { recursive: true })
  mkdirSync(path.join(root, 'infra/deployment/production/ai'), { recursive: true })
  writeFileSync(path.join(root, 'scripts/deployment/transaction.mjs'), 'export const n = 1\n')
  writeFileSync(path.join(root, 'scripts/deploy.mjs'), 'console.log(1)\n')
  for (const unit of ['playground', 'admin', 'ai']) {
    writeFileSync(path.join(root, `infra/deployment/production/${unit}/compose.yml`), `services: {}\n`)
  }
  writeFileSync(path.join(root, 'package.json'), '{}\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'one')
  return root
}

function commit(root, file, body) {
  writeFileSync(path.join(root, file), body)
  git(root, 'add', file)
  git(root, 'commit', '-q', '-m', `change ${file}`)
  return git(root, 'rev-parse', 'HEAD')
}

describe('isolating the tooling commit from later commits', () => {
  test('the same commit is CURRENT', () => {
    const root = repository()
    try {
      const head = git(root, 'rev-parse', 'HEAD')
      assert.equal(deploymentToolingVerdict({ root, recorded: head }).state, 'CURRENT')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a docs-only commit is EQUIVALENT, not stale', () => {
    const root = repository()
    try {
      const recorded = git(root, 'rev-parse', 'HEAD')
      mkdirSync(path.join(root, 'docs'), { recursive: true })
      commit(root, 'docs/status.md', 'done\n')
      const verdict = deploymentToolingVerdict({ root, recorded })
      assert.equal(verdict.state, 'EQUIVALENT')
      assert.deepEqual(verdict.changed, [])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a change to a release module is STALE because deploy.mjs imports it', () => {
    const root = repository()
    try {
      const recorded = git(root, 'rev-parse', 'HEAD')
      mkdirSync(path.join(root, 'scripts/release'), { recursive: true })
      commit(root, 'scripts/release/deployment-plan.mjs', 'export const plan = 2\n')
      const verdict = deploymentToolingVerdict({ root, recorded })
      assert.equal(verdict.state, 'STALE')
      assert.deepEqual(verdict.changed, ['scripts/release/deployment-plan.mjs'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a missing commit is UNKNOWN, not equivalent', () => {
    const root = repository()
    try {
      const verdict = deploymentToolingVerdict({
        root,
        recorded: '0'.repeat(40),
      })
      assert.equal(verdict.state, 'UNKNOWN')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

function sha256File(file) {
  return `sha256:${createHash('sha256').update(readFileSync(path.join(ROOT, file))).digest('hex')}`
}

function cleanMatrix() {
  const cases = []
  for (const unit of Object.keys(REQUIRED_SCENARIOS)) {
    for (const scenario of REQUIRED_SCENARIOS[unit]) {
      const injected = scenario !== 'successful-deployment'
      const sigkill = scenario.startsWith('sigkill-')
      cases.push({
        unit,
        scenario,
        ...(scenario === 'candidate-startup-failure' ? { candidateVariant: 'bad' } : {}),
        targetAcceptance: injected ? 'FAILED_AS_INJECTED' : 'PASS',
        targetRecovery: injected ? 'ROLLED_BACK' : 'NOT_APPLICABLE',
        failureActuallyInjected: injected,
        processKilled: sigkill,
        ...(sigkill
          ? {
              killCheckpoint:
                scenario === 'sigkill-after-previous-stop'
                  ? 'AFTER_ALL_PREVIOUS_STOPPED'
                  : scenario === 'sigkill-before-acceptance-commit'
                    ? 'BEFORE_ACCEPTANCE_COMMIT'
                    : 'DURING_RECOVERY',
            }
          : {}),
        foreignContainerEvents: [],
        foreignDataMutations: [],
        foreignServicesAvailable: true,
      })
    }
  }
  return {
    schema: 'zeus.deployment-isolation-matrix/v1',
    candidateId: 'sha256:candidate',
    toolingCommit: 'a'.repeat(40),
    run: 'test',
    platform: { host: 'test', docker: 'test' },
    requiredScenarios: REQUIRED_SCENARIOS,
    composeTemplates: Object.fromEntries(
      ['playground', 'admin', 'ai'].map(unit => [
        unit,
        [
          {
            path: `infra/deployment/production/${unit}/compose.yml`,
            sha256: sha256File(`infra/deployment/production/${unit}/compose.yml`),
          },
        ],
      ]),
    ),
    cases,
  }
}

function cleanReport() {
  return buildIsolationReport({
    matrixReport: cleanMatrix(),
    candidateId: 'sha256:candidate',
    toolingCommit: 'a'.repeat(40),
    scopePolicySha256: scopePolicyDigest(
      readFileSync(path.join(ROOT, 'scripts/deployment/deployment-scope.mjs')).toString(),
    ),
    productionComposeMeasured: true,
    measuredAt: '2026-12-03T00:00:00.000Z',
  })
}

describe('re-deriving the formal isolation evidence', () => {
  test('the clean 18-case report has no problems', () => {
    assert.deepEqual(isolationReportProblems(ROOT, cleanReport()), [])
  })

  test('a report whose rows lack the new injection fields is refused', () => {
    const report = cleanReport()
    report.cases = report.cases.map(entry =>
      entry.scenario === 'sigkill-during-recovery' ? { ...entry, processKilled: false } : entry,
    )
    assert.ok(
      isolationReportProblems(ROOT, report).some(problem => problem.includes('not killed')),
    )
  })

  test('a policy digest from another tree is refused', () => {
    const report = cleanReport()
    report.scopePolicySha256 = `sha256:${'0'.repeat(64)}`
    assert.ok(
      isolationReportProblems(ROOT, report).some(problem => problem.includes('scope policy digest')),
    )
  })

  test('a compose template hash from another tree is refused', () => {
    const report = cleanReport()
    report.composeTemplates.admin[0].sha256 = `sha256:${'0'.repeat(64)}`
    assert.ok(
      isolationReportProblems(ROOT, report).some(problem => problem.includes('compose.yml changed')),
    )
  })
})

describe('the observation window is per unit', () => {
  const observation = {
    status: 'COMPLETE',
    minimumHours: 48,
    startedAt: '2026-12-02T08:04:36Z',
    units: [
      { unit: 'playground', startedAt: '2026-12-02T08:04:36Z' },
      { unit: 'admin', startedAt: '2026-12-02T08:30:40Z' },
      { unit: 'ai', startedAt: '2026-12-02T09:15:50Z' },
    ],
  }

  test('the earliest unit reaching 48h does not complete the period', () => {
    const progress = observationProgress(observation, Date.parse('2026-12-04T08:04:36Z'))
    assert.equal(progress.complete, false)
    assert.ok(progress.elapsedHours < 48)
    assert.equal(progress.units.find(entry => entry.unit === 'ai').elapsedHours < 47, true)
  })

  test('the period completes only when the last unit reaches 48h', () => {
    const progress = observationProgress(observation, Date.parse('2026-12-04T09:15:50Z'))
    assert.equal(progress.complete, true)
    assert.equal(progress.elapsedHours >= 48, true)
  })

  test('a missing unit start is refused rather than guessed', () => {
    const progress = observationProgress(
      { ...observation, units: observation.units.slice(0, 2) },
      Date.parse('2026-12-04T09:15:50Z'),
    )
    assert.equal(progress.complete, false)
    assert.ok(progress.problems.some(problem => problem.includes('ai')))
  })
})
