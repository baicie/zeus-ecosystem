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

/**
 * The scenarios a unit must show before its evidence counts.
 *
 * ## Why one scenario was not evidence
 *
 * This listed `successful-deployment` alone. A successful deployment proves the
 * happy path stays inside its unit; it proves nothing about the path that hurt
 * production on 2026-12-01, which was the *rollback* — a failure that renamed
 * and removed containers it did not own.
 *
 * The five failure scenarios are the ones the deployment engine has a distinct
 * branch for:
 *
 *   candidate-startup-failure     compose up succeeds, the container exits
 *   after-health-failure          the candidate is healthy, acceptance fails
 *                                 (the production path on 2026-12-02)
 *   sigkill-after-previous-stop   killed between stopping the previous stack
 *                                 and starting the candidate
 *   sigkill-before-acceptance-commit  killed at the last moment before commit
 *   sigkill-during-recovery       killed inside the rollback
 *
 * The three `sigkill` cases are the ones that exercise the journal-led
 * `deploy:recover` instead of an in-process rollback, which is the only way to
 * find a recovery that cannot move a container it renamed.
 *
 * ## What the matrix can and cannot do about `sigkill-during-recovery`
 *
 * `DURING_RECOVERY` is a checkpoint, and checkpoints are refused outside a
 * local deployment. The matrix runs the online transaction — the unit boundary
 * it measures belongs to a production deployment — so it cannot park there.
 * It injects `after-health` instead: a candidate that was healthy and failed
 * acceptance, which puts the transaction on the same rollback path the kill
 * would have interrupted. What that does not cover is the kill landing
 * *between* two repair steps; that ordering is measured by
 * `scripts/release/recovery-checkpoints.mjs` in local mode, and the evidence
 * says which is which rather than claiming the online run covered both.
 */
export const REQUIRED_SCENARIOS = Object.freeze({
  playground: [
    'successful-deployment',
    'candidate-startup-failure',
    'after-health-failure',
    'sigkill-after-previous-stop',
    'sigkill-before-acceptance-commit',
    'sigkill-during-recovery',
  ],
  admin: [
    'successful-deployment',
    'candidate-startup-failure',
    'after-health-failure',
    'sigkill-after-previous-stop',
    'sigkill-before-acceptance-commit',
    'sigkill-during-recovery',
  ],
  ai: [
    'successful-deployment',
    'candidate-startup-failure',
    'after-health-failure',
    'sigkill-after-previous-stop',
    'sigkill-before-acceptance-commit',
    'sigkill-during-recovery',
  ],
})

/**
 * The recovery verdicts a failure scenario may end in and still count.
 *
 * `ROLLED_BACK` is the obvious one. `NOTHING_TO_ROLL_BACK` is the transaction's
 * `FAILED` status, written when the failure landed before SWITCHING: no
 * container was stopped, so the previous stack is untouched and there is
 * nothing to restore. Both mean "the unit is as it was"; the difference is
 * whether it had to be restored.
 */
export const RECOVERED_OUTCOMES = Object.freeze(['ROLLED_BACK', 'NOTHING_TO_ROLL_BACK'])

/** Every scenario the matrix knows how to run, and what it injects. */
export const SCENARIOS = Object.freeze({
  'successful-deployment': { injection: 'none' },
  'candidate-startup-failure': { injection: 'bad-image' },
  'after-health-failure': { injection: 'after-health' },
  'sigkill-after-previous-stop': { injection: 'sigkill', at: 'after-previous-stop' },
  'sigkill-before-acceptance-commit': { injection: 'sigkill', at: 'before-acceptance-commit' },
  'sigkill-during-recovery': { injection: 'sigkill', at: 'during-recovery' },
})

function observedDuringCase(row) {
  const observation = row.availability
  const files = ['events.log', 'availability.jsonl', 'resources.json']
  return Number.isInteger(row.dockerEventCount) && row.dockerEventCount > 0 &&
    row.targetVerified === true && row.sentinelUnchanged === true &&
    Number.isInteger(observation?.samples) && observation.samples >= 2 && observation.failures === 0 &&
    (row.unit === 'admin' ? observation.writes === null : observation.writes === observation.samples) &&
    files.every(suffix => /^sha256:[0-9a-f]{64}$/.test(row.observationFiles?.[`${row.unit}-${row.scenario}.${suffix}`]))
}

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
  const seenCases = new Set()
  for (const entry of cases) {
    const key = `${entry?.unit}\u0000${entry?.scenario}`
    if (!expectedUnits.includes(entry?.unit) || !REQUIRED_SCENARIOS[entry.unit]?.includes(entry.scenario)) {
      problems.push(`unexpected isolation case ${entry?.unit}/${entry?.scenario}`)
    }
    if (seenCases.has(key)) problems.push(`${entry?.unit}/${entry?.scenario} appears more than once`)
    seenCases.add(key)
  }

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
      /*
       * A missing array is not zero events. It is a report that did not record
       * the Docker event stream, and the directive refuses exactly that
       * substitution: silence is not evidence of no mutation.
       */
      if (!observedDuringCase(match)) problems.push(`${unit}/${scenario}: missing or failed in-flight observations`)
      if (match.verdict === 'FAIL') problems.push(`${unit}/${scenario}: measured case failed`)
      if (!Array.isArray(match.foreignContainerEvents)) {
        problems.push(`${unit}/${scenario}: no foreign container event record`)
      } else if (match.foreignContainerEvents.length > 0) {
        problems.push(`${unit}/${scenario}: foreign container events ${match.foreignContainerEvents.join(', ')}`)
      }
      if (!Array.isArray(match.foreignDataMutations)) {
        problems.push(`${unit}/${scenario}: no foreign data mutation record`)
      } else if (match.foreignDataMutations.length > 0) {
        problems.push(`${unit}/${scenario}: foreign data mutations ${match.foreignDataMutations.join(', ')}`)
      }
      if (match.foreignServicesAvailable !== true) {
        problems.push(`${unit}/${scenario}: a foreign unit stopped answering`)
      }
      /*
       * ## A failure scenario is not supposed to pass acceptance
       *
       * It injects a failure, the transaction fails, and the unit comes back.
       * Reading `targetAcceptance === 'PASS'` for every scenario made the
       * failure rows unpassable by construction — the injection working was
       * read as the case failing — so an honest run could never produce
       * evidence, and the only way to get a green report was to not run them.
       *
       * A successful deployment must still pass, and a failure scenario must
       * show the injection it was given, the rollback it exists to measure, and
       * no foreign effect.
       */
      if (scenario === 'successful-deployment') {
        if (match.targetAcceptance !== 'PASS') {
          problems.push(`${unit}/${scenario}: the target deployment did not pass`)
        }
      }
      else {
        if (match.failureActuallyInjected !== true) {
          problems.push(`${unit}/${scenario}: the report does not record the failure being injected`)
        }
        if (match.targetAcceptance !== 'FAILED_AS_INJECTED') {
          problems.push(
            `${unit}/${scenario}: the injected failure did not happen (${JSON.stringify(match.targetAcceptance)})`,
          )
        }
        /*
         * A sigkill scenario whose process was not killed is a `--fail-at`
         * exception wearing the scenario's name. The matrix records the real
         * signal and the checkpoint; the evidence has to carry both, or the
         * claim "recovery was exercised by a separate process" is unsupported.
         */
        if (scenario.startsWith('sigkill-')) {
          if (match.processKilled !== true) {
            problems.push(`${unit}/${scenario}: the deployment process was not killed`)
          }
          if (typeof match.killCheckpoint !== 'string' || match.killCheckpoint === '') {
            problems.push(`${unit}/${scenario}: no kill checkpoint was recorded`)
          }
        }
        /*
         * The startup-failure scenario is the image path. A `before-up`
         * injection stops the previous stack and never creates a candidate, so
         * it must not be accepted as the candidate starting and failing.
         */
        if (scenario === 'candidate-startup-failure' && match.candidateVariant !== 'bad') {
          problems.push(`${unit}/${scenario}: the candidate was not the unstartable image`)
        }
        /*
         * "The unit came back" has two honest answers, and the transaction's
         * own status says which. `ROLLED_BACK` is a rollback that ran and
         * restored the previous set; `NOTHING_TO_ROLL_BACK` is a failure that
         * landed before the first container was stopped, reported as `FAILED`
         * because there was nothing to undo. Demanding `ROLLED_BACK` for the
         * latter fails a scenario for not undoing something it never did.
         *
         * Anything else — `ROLLBACK_FAILED`, `NOT_REACHED`, `UNKNOWN` — is a
         * unit that may not be answering, and it fails.
         */
        if (!RECOVERED_OUTCOMES.includes(match.targetRecovery)) {
          problems.push(
            `${unit}/${scenario}: the unit did not come back (${JSON.stringify(match.targetRecovery)})`,
          )
        }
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
    failureActuallyInjected: entry.failureActuallyInjected === true,
    processKilled: entry.processKilled === true,
    ...(entry.killCheckpoint ? { killCheckpoint: entry.killCheckpoint } : {}),
    ...(entry.candidateVariant ? { candidateVariant: entry.candidateVariant } : {}),
    /*
     * The arrays travel with the summary. A count alone cannot distinguish
     * "no event was observed" from "the event stream was not read", and that
     * is the substitution Task C8 refuses. The counts below stay for readers;
     * the arrays are what the validator re-reads.
     */
    foreignContainerEvents: entry.foreignContainerEvents ?? null,
    foreignDataMutations: entry.foreignDataMutations ?? null,
    foreignContainerMutations: entry.foreignContainerEvents?.length ?? null,
    foreignDataMutationCount: entry.foreignDataMutations?.length ?? null,
    observationFiles: entry.observationFiles, dockerEventCount: entry.dockerEventCount,
    targetVerified: entry.targetVerified, sentinelUnchanged: entry.sentinelUnchanged, availability: entry.availability,
    foreignServicesAvailable: entry.foreignServicesAvailable === true,
    /*
     * The same rule the pass/fail check applies, in one expression: a
     * successful deployment passes acceptance, a failure scenario shows the
     * injection and comes back (rolled back, or never touched), and neither may
     * touch a foreign resource.
     */
    verdict:
      (entry.scenario === 'successful-deployment'
        ? entry.targetAcceptance === 'PASS'
        : entry.targetAcceptance === 'FAILED_AS_INJECTED' &&
          RECOVERED_OUTCOMES.includes(entry.targetRecovery)) &&
      entry.foreignContainerEvents?.length === 0 && entry.foreignDataMutations?.length === 0 &&
      entry.verdict !== 'FAIL' && observedDuringCase(entry) &&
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
    runId: matrixReport?.run ?? null,
    candidateImages: matrixReport?.candidateImages ?? null,
    platform: matrixReport?.platform ?? null,
    composeTemplates: matrixReport?.composeTemplates ?? null,
    requiredScenarios: matrixReport?.requiredScenarios ?? REQUIRED_SCENARIOS,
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
