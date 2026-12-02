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
    return {
      unit,
      scenario,
      targetAcceptance: injected ? 'FAILED_AS_INJECTED' : 'PASS',
      targetRecovery: injected ? 'ROLLED_BACK' : 'NOT_APPLICABLE',
      foreignContainerEvents: [],
      foreignDataMutations: [],
      foreignServicesAvailable: true,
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
})

describe('the ways a report can be useless while looking complete', () => {
  test('no cases at all', () => {
    const result = deploymentIsolationPasses(report([]))
    assert.equal(result.passed, false)
    assert.ok(result.problems.some(problem => problem.includes('no cases')))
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

  test('counts the mutations rather than carrying the strings', () => {
    for (const entry of built.cases) {
      assert.equal(entry.foreignContainerMutations, 0)
      assert.equal(entry.foreignDataMutations, 0)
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
