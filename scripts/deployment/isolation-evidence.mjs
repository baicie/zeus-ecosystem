/**
 * Task J4 — the isolation evidence a production plan binds to.
 *
 * ## Why this is a separate document from the matrix's own output
 *
 * The matrix proves something about one run on one host. A production plan
 * needs a claim about the *tooling* — that this commit's deployment engine
 * cannot touch a service outside the unit it was given — and that claim has to
 * be checkable against the commit rather than against a log file somebody
 * remembers running.
 *
 * So this reads the matrix's report and turns it into the shape the release
 * candidate carries: a candidate id, the tooling commit, a digest over the
 * scope policy, and one row per case with the four numbers that decide it.
 *
 * ## What makes it fail
 *
 * Not `passed: true`. The directive is explicit about that: a report that
 * says it passed while one case has a foreign mutation is a report that has
 * stopped being evidence. `deploymentIsolationPasses` re-derives the verdict
 * from the rows, so the two cannot disagree.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'

export const ISOLATION_REPORT_SCHEMA = 'zeus.ecosystem.deployment-isolation/v1'
export const ISOLATION_DIMENSION = 'DEPLOYMENT_ISOLATION'
export const TOPOLOGY_DIMENSION = 'PRODUCTION_TOPOLOGY_COMPATIBILITY'

/** The scenarios a unit must show before its evidence counts. */
export const REQUIRED_SCENARIOS = Object.freeze({
  playground: ['successful-deployment'],
  admin: ['successful-deployment'],
  ai: ['successful-deployment'],
})

/**
 * Whether a matrix report is evidence.
 *
 * Every clause is a way a report can be useless while looking complete:
 *
 *   * no cases at all — the run failed before it measured anything
 *   * a missing unit — the matrix stopped early and reported the rest
 *   * a foreign container event — the thing the accident did
 *   * a foreign data mutation — the thing the accident also did
 *   * a foreign unit that stopped answering
 */
export function deploymentIsolationPasses(report, { expectedUnits = Object.keys(REQUIRED_SCENARIOS) } = {}) {
  const problems = []
  const cases = Array.isArray(report?.cases) ? report.cases : []

  if (cases.length === 0) problems.push('the report has no cases')

  for (const unit of expectedUnits) {
    const found = cases.filter(entry => entry.unit === unit)
    if (found.length === 0) {
      problems.push(`${unit}: no case`)
      continue
    }
    for (const scenario of REQUIRED_SCENARIOS[unit] ?? []) {
      const match = found.find(entry => entry.scenario === scenario)
      if (!match) {
        problems.push(`${unit}: no ${scenario} case`)
        continue
      }
      if ((match.foreignContainerEvents ?? []).length > 0) {
        problems.push(`${unit}/${scenario}: foreign container events ${match.foreignContainerEvents.join(', ')}`)
      }
      if ((match.foreignDataMutations ?? []).length > 0) {
        problems.push(`${unit}/${scenario}: foreign data mutations ${match.foreignDataMutations.join(', ')}`)
      }
      if (match.foreignServicesAvailable !== true) {
        problems.push(`${unit}/${scenario}: a foreign unit stopped answering`)
      }
      if (match.targetAcceptance !== 'PASS') {
        problems.push(`${unit}/${scenario}: the target deployment did not pass`)
      }
    }
  }

  return { passed: problems.length === 0, problems }
}

/** A digest over the scope policy, so evidence names the rules it measured. */
export function scopePolicyDigest(scopeModuleSource) {
  return `sha256:${createHash('sha256').update(scopeModuleSource).digest('hex')}`
}

/**
 * Builds the report the release candidate carries.
 *
 * `candidateId` and `toolingCommit` are passed in rather than computed here:
 * the candidate identity belongs to the release machinery, and a second
 * implementation of it would be a second answer to "which release is this".
 */
export function buildIsolationReport({
  matrixReport,
  candidateId,
  toolingCommit,
  scopePolicySha256,
  productionComposeMeasured,
  measuredAt,
}) {
  const cases = (matrixReport?.cases ?? []).map(entry => ({
    unit: entry.unit,
    scenario: entry.scenario,
    targetAcceptance: entry.targetAcceptance,
    targetRecovery: entry.targetRecovery ?? 'NOT_APPLICABLE',
    foreignContainerMutations: (entry.foreignContainerEvents ?? []).length,
    foreignDataMutations: (entry.foreignDataMutations ?? []).length,
    foreignServicesAvailable: entry.foreignServicesAvailable === true,
    verdict:
      entry.targetAcceptance === 'PASS' &&
      (entry.foreignContainerEvents ?? []).length === 0 &&
      (entry.foreignDataMutations ?? []).length === 0 &&
      entry.foreignServicesAvailable === true
        ? 'PASS'
        : 'FAIL',
  }))

  /*
   * ## The verdict is taken from the matrix, not from the counted rows
   *
   * Counting first and judging second is how a report loses the evidence it
   * is supposed to carry: `deploymentIsolationPasses` reads the array of
   * events, and a row that has already been reduced to `foreignDataMutations:
   * 1` has no array to read — so the row passed while recording a mutation.
   * Caught by the test that feeds one in.
   *
   * The matrix report is what gets judged. The rows below are the summary.
   */
  const { passed, problems } = deploymentIsolationPasses(matrixReport)

  return {
    schema: ISOLATION_REPORT_SCHEMA,
    candidateId,
    toolingCommit,
    scopePolicySha256,
    measuredAt,
    /*
     * Whether the Playground's own production compose was measured, not a
     * host-validation substitute. Task G forbids the substitution, and the
     * matrix builds its stacks from the per-unit production compose templates
     * — so the flag records that, rather than being asserted in prose.
     */
    productionTopologyCompatible: productionComposeMeasured === true,
    dimensions: {
      [ISOLATION_DIMENSION]: passed ? 'PASS' : 'FAIL',
      [TOPOLOGY_DIMENSION]:
        productionComposeMeasured === true && passed ? 'PASS' : 'FAIL',
    },
    cases,
    passed,
    problems,
  }
}

export function writeIsolationReport(file, report) {
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  return file
}
