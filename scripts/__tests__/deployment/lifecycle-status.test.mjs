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
} from '../../deployment/lifecycle-status.mjs'
import { observationProgress } from '../../deployment/observation-window.mjs'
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

  test('an observation-only change does not invalidate the deployment engine', () => {
    const root = repository()
    try {
      const recorded = git(root, 'rev-parse', 'HEAD')
      commit(root, 'scripts/deployment/observation-window.mjs', 'export const interval = 1\n')
      const verdict = deploymentToolingVerdict({ root, recorded })
      assert.equal(verdict.state, 'EQUIVALENT')
      assert.deepEqual(verdict.changed, [])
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
        dockerEventCount: 6, targetVerified: true, sentinelUnchanged: true,
        availability: { samples: 3, failures: 0, writes: unit === 'admin' ? null : 3 },
        observationFiles: Object.fromEntries(['events.log', 'resources.json', 'availability.jsonl'].map(suffix =>
          [`${unit}-${scenario}.${suffix}`, `sha256:${'a'.repeat(64)}`])),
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
  const imageDigest = `sha256:${'a'.repeat(64)}`
  const units = [
    ['playground', 'playground', '08:04:36', '08:05:09.779'],
    ['admin', 'admin', '08:30:40', '08:30:43.118'],
    ['ai', 'workbench', '09:15:50', '09:15:59.374'],
  ].map(([unit, key, start, commit], index) => ({
    unit, key, container: key === 'workbench' ? 'zeus-ai-workbench' : `zeus-${key}`,
    containerId: String(index + 1).repeat(64),
    imageDigest, restartsAtStart: 0, startedAt: `2026-12-02T${start}Z`, committedAt: `2026-12-02T${commit}Z`,
  }))
  const journals = Object.fromEntries(units.map(unit => [unit.unit, {
    schema: 'zeus.deployment-journal/v1', mode: 'online', deploymentUnit: unit.unit,
    phase: 'COMMITTED', deployId: `deploy-${unit.unit}`, updatedAt: unit.committedAt,
    images: { [unit.key]: imageDigest }, scope: { containerNames: { [unit.key]: unit.container } },
  }]))
  const deadline = '2026-12-04T09:15:59.374Z'
  function sample(at) {
    return {
      at, endpoints: { playground: 200, admin: 200, ai: 200 }, adminIntegrity: 'ok', anomalies: [],
      loginAudit: { since: units[1].committedAt, successful: 0, denied: 0 },
      browser: {
        playground: { http: 200, sandboxHttp: 200, csp: true, compileErrors: 0, previewReady: true, pageErrors: 0, failedResponses: 0, failedRequests: 0 },
        admin: { http: 200, loginForm: true, apiHealthy: true, anonymousSessionStatus: 401, anonymousSettingsStatus: 401, pageErrors: 0, failedResponses: 0, failedRequests: 0 },
        ai: { http: 200, byokComposer: true, vaultRoundTrip: true, conversationRoundTrip: true, unexpectedHostRequests: 0, connectSrc: ["'self'"], pageErrors: 0, failedResponses: 0, failedRequests: 0 },
      },
      containers: units.map(unit => ({
        name: `/${unit.container}`, id: unit.containerId, startedAt: unit.startedAt, image: imageDigest,
        running: true, health: 'healthy', restarts: 0,
      })),
    }
  }
  const observation = {
    schema: 'zeus.ecosystem.production-observation/v1',
    status: 'COMPLETE',
    minimumHours: 48,
    startedAt: '2026-12-02T08:04:36Z',
    units, anomalies: [], samples: [sample('2026-12-02T10:00:00Z'), sample(deadline)],
  }
  const fullTimeline = () => Array.from({ length: 49 }, (_, index) =>
    sample(new Date(Date.parse('2026-12-02T09:15:59.374Z') + index * 3_600_000).toISOString()),
  )
  const progress = (document, evidence = journals) =>
    observationProgress(document, Date.parse('2026-12-05T00:00:00Z'), evidence)

  test('the last container reaching 48h still precedes its journal commit boundary', () => {
    const last = sample('2026-12-04T09:15:50Z')
    const result = progress({ ...observation, samples: [observation.samples[0], last] })
    assert.equal(result.complete, false)
    assert.ok(result.elapsedHours < 48)
    assert.equal(result.earliestCompletion, deadline)
  })

  test('actual samples on both sides of the boundary close an open observation', () => {
    const result = progress({ ...observation, status: 'IN_PROGRESS', samples: fullTimeline() })
    assert.equal(result.complete, true)
    assert.equal(result.elapsedHours, 48)
    assert.equal(result.observedThrough, deadline)
  })

  test('coverage start can move the completion boundary beyond the journal deadline', () => {
    const result = progress({
      ...observation,
      coverageStartAt: '2026-12-03T01:30:14.834Z',
      samples: fullTimeline(),
    })
    assert.equal(result.complete, false)
    assert.equal(result.earliestCompletion, '2026-12-05T01:30:14.834Z')
    assert.equal(result.coverage.coverageStartAt, '2026-12-03T01:30:14.834Z')
  })

  test('a closed flag, wall clock or single late sample cannot certify a window', () => {
    for (const samples of [[], [observation.samples[0]], [sample(deadline)]]) {
      assert.equal(progress({ ...observation, samples }).complete, false)
    }
    const beforeCommit = sample('2026-12-02T09:15:50Z')
    assert.equal(progress({ ...observation, samples: [beforeCommit, sample(deadline)] }).complete, false)
  })

  test('a failed browser measurement is retained but does not count as production downtime', () => {
    const invalid = {
      ...fullTimeline()[2], endpoints: { playground: 200, admin: 200, ai: 200 },
      browser: null, valid: false, measurementErrors: ['browser: measurement unavailable'], anomalies: [],
    }
    const mixedSamples = fullTimeline()
    mixedSamples[2] = invalid
    const mixed = progress({ ...observation, samples: mixedSamples })
    assert.equal(mixed.complete, true)
    assert.equal(mixed.observedThrough, deadline)
    const failedBoundary = {
      ...fullTimeline().at(-1), endpoints: { playground: 200, admin: 200, ai: 200 },
      browser: null, valid: false, measurementErrors: ['browser: measurement unavailable'], anomalies: [],
    }
    assert.equal(progress({ ...observation, samples: [...fullTimeline().slice(0, -1), failedBoundary] }).complete, false)
    const unavailable = {
      ...fullTimeline()[2], endpoints: { playground: null, admin: null, ai: null },
      browser: null, valid: false, measurementErrors: ['browser: measurement unavailable'], anomalies: [],
    }
    const unavailableTimeline = fullTimeline()
    unavailableTimeline[2] = unavailable
    assert.equal(progress({ ...observation, samples: unavailableTimeline }).complete, true)
  })

  test('the exact units and matching committed image journals are required', () => {
    for (const changes of [{ phase: 'ROLLED_BACK' }, { deploymentUnit: 'admin' }, { images: {} }, { updatedAt: '' }]) {
      assert.equal(progress(observation, { ...journals, ai: { ...journals.ai, ...changes } }).complete, false)
    }
    assert.equal(progress({ ...observation, units: units.slice(0, 2) }).complete, false)
    assert.equal(progress({ ...observation, units: [...units, units[0]] }).complete, false)
  })

  test('incomplete samples, drift and recorded anomalies prevent automatic closure', () => {
    for (const change of [
      { containers: [] }, { endpoints: {} }, { adminIntegrity: 'unknown' },
      { anomalies: ['admin restarted'] }, { at: '2026-12-06T00:00:00Z' },
      { containers: sample(deadline).containers.map(container => ({ ...container, image: 'changed' })) },
      { containers: sample(deadline).containers.map(container => ({ ...container, id: undefined })) },
      { loginAudit: { since: units[1].committedAt, successful: null, denied: 0 } },
    ]) {
      assert.equal(progress({ ...observation, samples: [observation.samples[0], { ...sample(deadline), ...change }] }).complete, false)
    }
  })

  test('old samples may omit IDs, but a change between two measured IDs is drift', () => {
    const timeline = fullTimeline()
    const legacy = { ...timeline[0], browser: undefined, loginAudit: undefined }
    legacy.containers = legacy.containers.map(({ id, ...container }) => container)
    const unpinned = units.map(({ containerId, ...unit }) => unit)
    const input = { ...observation, units: unpinned, samples: [legacy, ...timeline.slice(1)] }
    assert.equal(progress(input).complete, true)
    input.samples.at(-1).containers[0].id = 'f'.repeat(64)
    assert.equal(progress(input).complete, false)
  })

  test('legacy HTTP samples remain in the history and cannot certify missing browser measurements', () => {
    const timeline = fullTimeline()
    const early = { ...timeline[0], browser: undefined }
    const late = { ...timeline.at(-1), browser: undefined }
    assert.equal(progress({ ...observation, samples: [early, ...timeline.slice(1, -1), late] }).complete, false)
    assert.equal(progress({ ...observation, samples: timeline }).complete, true)
    const during = sample('2026-12-03T10:00:00Z')
    assert.equal(progress({ ...observation, samples: [early, ...timeline.slice(1, -1), during, late] }).complete, false)
    const missingAi = { ...timeline.at(-1), browser: { ...timeline.at(-1).browser, ai: {} } }
    assert.equal(progress({ ...observation, samples: [...timeline.slice(0, -1), missingAi] }).complete, false)
  })
})
