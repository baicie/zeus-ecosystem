/**
 * Evidence that a deployment cannot reach outside its unit.
 *
 * ## What is being protected
 *
 * A report that says `passed: true` while one case records a foreign mutation
 * is a report that has stopped being evidence. These cases exist to make the
 * two unable to disagree: every verdict is re-derived from the rows, and each
 * row's four numbers are read rather than trusted.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  REQUIRED_SCENARIOS,
  SCENARIOS,
  buildIsolationReport,
  deploymentIsolationPasses,
  scopePolicyDigest,
} from '../../deployment/isolation-evidence.mjs'

const UNITS = ['playground', 'admin', 'ai']

/**
 * One row per scenario the unit must show.
 *
 * A successful deployment reports PASS and has no recovery. A failure scenario
 * reports the injection and the rollback, because that is what it was run for —
 * the point of the scenario is the recovery, not the deployment.
 */
function cleanCase(unit) {
  return REQUIRED_SCENARIOS[unit].map(scenario => {
    const injected = scenario !== 'successful-deployment'
    const sigkill = scenario.startsWith('sigkill-')
    return {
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
    }
  })
}

function report(cases) {
  return { cases }
}

describe('a complete, clean matrix', () => {
  test('passes', () => {
    const result = deploymentIsolationPasses(report(UNITS.flatMap(cleanCase)))
    assert.deepEqual(result, { passed: true, problems: [] })
  })

  test('candidate-startup-failure runs an image that exits, not a fail-at flag', () => {
    /*
     * `before-up` stops the previous stack and throws before the candidate is
     * created. That is a real window, but it is not a candidate that started
     * and failed; the scenario must exercise the image path.
     */
    assert.equal(SCENARIOS['candidate-startup-failure'].injection, 'bad-image')
  })
})

describe('the ways a report can be useless while looking complete', () => {
  test('no cases at all', () => {
    const result = deploymentIsolationPasses(report([]))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('no cases')))
  })

  test('final HTTP health and empty mutation lists cannot replace observations taken during a transaction', () => {
    for (const change of [{ availability: null }, { dockerEventCount: 0 }, { observationFiles: {} }, { sentinelUnchanged: false }, { targetVerified: false }]) {
      const cases = UNITS.flatMap(cleanCase)
      Object.assign(cases[0], change)
      assert.equal(deploymentIsolationPasses(report(cases)).passed, false)
    }
  })

  test('a unit missing entirely', () => {
    /*
     * A matrix that stopped after the second case reports two rows. The third
     * unit was never measured, and the absence is the fact — not a reason to
     * treat the run as shorter.
     */
    const result = deploymentIsolationPasses(report([cleanCase('playground'), cleanCase('admin')]))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.startsWith('ai: no case')))
  })

  test('a foreign container event', () => {
    const cases = UNITS.flatMap(cleanCase)
    cases[0] = { ...cases[0], foreignContainerEvents: ['remove:zeus-admin'] }
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('remove:zeus-admin')))
  })

  test('a foreign data mutation', () => {
    const cases = UNITS.flatMap(cleanCase)
    cases[2] = { ...cases[2], foreignDataMutations: ['admin:admin'] }
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('admin:admin')))
  })

  test('a foreign unit that stopped answering', () => {
    const cases = UNITS.flatMap(cleanCase)
    cases[1] = { ...cases[1], foreignServicesAvailable: false }
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('stopped answering')))
  })

  test('a target that did not deploy', () => {
    const cases = UNITS.flatMap(cleanCase)
    cases[0] = { ...cases[0], targetAcceptance: 'FAIL' }
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
  })

  test('a named sigkill that did not kill the process', () => {
    /*
     * A `--fail-at` exception reaches the transaction's own rollback. It is a
     * real failure, but it is not the separate recovery process the sigkill
     * scenarios exist to exercise.
     */
    const cases = UNITS.flatMap(cleanCase)
    const index = cases.findIndex(entry => entry.scenario === 'sigkill-before-acceptance-commit')
    cases[index] = { ...cases[index], processKilled: false }
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('was not killed')))
  })

  test('a startup failure that never created a candidate', () => {
    const cases = UNITS.flatMap(cleanCase)
    const index = cases.findIndex(entry => entry.scenario === 'candidate-startup-failure')
    cases[index] = { ...cases[index], candidateVariant: 'next' }
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('unstartable image')))
  })

  test('a missing scenario for a unit', () => {
    /*
     * One row removed. A matrix that ran five of six scenarios for a unit
     * proves five sixths of what it claims, and the missing one is exactly the
     * kind a run stops early on.
     */
    const cases = UNITS.flatMap(cleanCase).filter(
      entry => !(entry.unit === 'admin' && entry.scenario === 'successful-deployment'),
    )
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('no successful-deployment case')))
  })

  test('a missing Docker event record is not zero events', () => {
    const cases = UNITS.flatMap(cleanCase)
    delete cases[0].foreignContainerEvents
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('no foreign container event record')))
  })

  test('a missing data mutation record is not zero mutations', () => {
    const cases = UNITS.flatMap(cleanCase)
    delete cases[0].foreignDataMutations
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('no foreign data mutation record')))
  })

  test('a duplicated scenario is refused', () => {
    const cases = UNITS.flatMap(cleanCase)
    cases.push({ ...cases[0] })
    const result = deploymentIsolationPasses(report(cases))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('appears more than once')))
  })
})

describe('the report the release candidate carries', () => {
  const built = buildIsolationReport({
    matrixReport: report(UNITS.flatMap(cleanCase)),
    candidateId: `sha256:${'a'.repeat(64)}`,
    toolingCommit: 'b'.repeat(40),
    scopePolicySha256: `sha256:${'c'.repeat(64)}`,
    productionComposeMeasured: true,
    measuredAt: '2026-12-01T14:00:00.000Z',
  })

  test('keeps the observation arrays that prove the counts', () => {
    for (const entry of built.cases) {
      assert.equal(entry.foreignContainerMutations, 0)
      assert.equal(entry.foreignDataMutationCount, 0)
      assert.deepEqual(entry.foreignContainerEvents, [])
      assert.deepEqual(entry.foreignDataMutations, [])
      assert.equal(entry.verdict, 'PASS')
    }
  })

  test('names both dimensions', () => {
    assert.equal(built.dimensions.DEPLOYMENT_ISOLATION, 'PASS')
    assert.equal(built.dimensions.PRODUCTION_TOPOLOGY_COMPATIBILITY, 'PASS')
  })

  test('fails topology compatibility when the production compose was not measured', () => {
    /*
     * Task G: a host-validation pass is not a production-compose pass. The two
     * dimensions are separate so that one cannot carry the other.
     */
    const notMeasured = buildIsolationReport({
      matrixReport: report(UNITS.flatMap(cleanCase)),
      candidateId: `sha256:${'a'.repeat(64)}`,
      toolingCommit: 'b'.repeat(40),
      scopePolicySha256: `sha256:${'c'.repeat(64)}`,
      productionComposeMeasured: false,
      measuredAt: '2026-12-01T14:00:00.000Z',
    })
    assert.equal(notMeasured.dimensions.DEPLOYMENT_ISOLATION, 'PASS')
    assert.equal(notMeasured.dimensions.PRODUCTION_TOPOLOGY_COMPATIBILITY, 'FAIL')
  })

  test('a row with a mutation fails the row and the report', () => {
    const cases = UNITS.flatMap(cleanCase)
    cases[0] = { ...cases[0], foreignDataMutations: ['admin:admin'] }
    const dirty = buildIsolationReport({
      matrixReport: report(cases),
      candidateId: `sha256:${'a'.repeat(64)}`,
      toolingCommit: 'b'.repeat(40),
      scopePolicySha256: `sha256:${'c'.repeat(64)}`,
      productionComposeMeasured: true,
      measuredAt: '2026-12-01T14:00:00.000Z',
    })
    assert.equal(dirty.cases[0].verdict, 'FAIL')
    assert.equal(dirty.passed, false)
    assert.equal(dirty.dimensions.DEPLOYMENT_ISOLATION, 'FAIL')
  })
})

describe('the scope policy digest', () => {
  test('is a sha256 over the module source', () => {
    assert.match(scopePolicyDigest('export const x = 1\n'), /^sha256:[0-9a-f]{64}$/)
  })

  test('changes when the policy changes', () => {
    assert.notEqual(scopePolicyDigest('a'), scopePolicyDigest('b'))
  })
})
