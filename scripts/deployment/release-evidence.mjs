/**
 * The release evidence bundle: what a candidate proved, and against what.
 *
 * ## Why a hash is not enough
 *
 * `deploy:production` used to accept `--evidence` optionally and, when it was
 * given, compare only its sha256 against the plan. A hash says the bytes have
 * not changed since approval. It says nothing about whether those bytes
 * describe a *passing* candidate — a plan approved against a bundle whose
 * verdict is `BLOCKED` would deploy as readily as one approved against a clean
 * run.
 *
 * This module answers the second question. A bundle that is missing, has the
 * wrong schema, names another candidate, names another commit or lockfile,
 * disagrees with the plan's images, or carries a verdict that is not `PASS` is
 * refused before any container is touched.
 *
 * ## What a bundle is
 *
 * An index over evidence that already exists, not a rewrite of it:
 *
 *   { identity, evidence: [{ id, kind, path, sha256, verdict, … }], verdict }
 *
 * Each entry points at a report this repository already produced and records
 * its digest. The bundle does not restate the report's contents, so the report
 * cannot disagree with the bundle about what it said.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { candidateIdentity } from '../release/release-candidate.mjs'
import { APPROVAL_PRODUCTS, validateApproval } from '../release/design-approval.mjs'
import { ACCEPTANCE_SCHEMA, validateAcceptance } from '../release/visual-acceptance.mjs'
import { deploymentIsolationPasses } from './isolation-evidence.mjs'

export const BUNDLE_SCHEMA = 'zeus.release-evidence/v1'

const FULL_SHA = /^[0-9a-f]{40}$/
const SHA256 = /^sha256:[0-9a-f]{64}$/
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/

/** Verdicts a bundle may carry. Only `PASS` is deployable. */
export const DEPLOYABLE_VERDICTS = ['PASS']

/**
 * The checks a bundle must record before a production deployment may run.
 *
 * This is the list the brief calls "engineering acceptance, product acceptance,
 * deployment rehearsal, visual review and data compatibility". It is checked by
 * id, not by count: a bundle with ten passing entries that omit the fault
 * matrix is not complete.
 *
 * The list deliberately excludes `production-acceptance`: a bundle is produced
 * *before* the deployment, so requiring a record of it would make the
 * precondition unreachable — the circular dependency the brief warns about.
 */
export const REQUIRED_EVIDENCE = [
  { id: 'unit-tests', kind: 'engineering' },
  { id: 'browser-gates', kind: 'product' },
  { id: 'cross-version', kind: 'product' },
  { id: 'fault-matrix', kind: 'deployment' },
  { id: 'crash-recovery', kind: 'deployment' },
  { id: 'visual-review', kind: 'visual' },
  { id: 'data-compatibility', kind: 'product' },
  { id: 'image-delivery', kind: 'delivery' },
]

/**
 * The evidence each deployment unit needs, from the brief.
 *
 * `REQUIRED_EVIDENCE` above is the legacy full-stack bundle: it asks for the
 * engineering and rehearsal evidence a four-service deployment collected. A
 * unit release is a different question — the AI unit has no Admin RBAC and the
 * Playground has no Vault — and asking every unit for the full-stack list is
 * how a unit-scoped release becomes impossible without pretending missing
 * evidence passed.
 *
 * The AI unit has two product modes. `byok` is the production unit: reader
 * keys, fixture gateway, browser storage. `host` is the reference Host-backed
 * product, which is not a deployment unit and must not be offered as
 * production BYOK evidence.
 */
export const EVIDENCE_FOR_UNIT = Object.freeze({
  playground: Object.freeze([
    { id: 'browser', kind: 'product' },
    { id: 'sandbox', kind: 'product' },
    { id: 'performance', kind: 'product' },
    { id: 'browser-storage', kind: 'product' },
    { id: 'cross-version', kind: 'product' },
    { id: 'isolation', kind: 'deployment' },
    { id: 'recovery', kind: 'deployment' },
    { id: 'image-delivery', kind: 'delivery' },
  ]),
  admin: Object.freeze([
    { id: 'browser', kind: 'product' },
    { id: 'rbac', kind: 'product' },
    { id: 'sqlite', kind: 'product' },
    { id: 'cross-version', kind: 'product' },
    { id: 'isolation', kind: 'deployment' },
    { id: 'recovery', kind: 'deployment' },
    { id: 'image-delivery', kind: 'delivery' },
  ]),
  ai: Object.freeze([
    { id: 'browser', kind: 'product' },
    { id: 'vault', kind: 'product' },
    { id: 'byok-fixture', kind: 'product' },
    { id: 'browser-storage', kind: 'product' },
    { id: 'current-version-restore', kind: 'product' },
    { id: 'isolation', kind: 'deployment' },
    { id: 'recovery', kind: 'deployment' },
    { id: 'image-delivery', kind: 'delivery' },
  ]),
  'ai-host': Object.freeze([
    { id: 'protocol', kind: 'product' },
    { id: 'sqlite', kind: 'product' },
    { id: 'workspace', kind: 'product' },
    { id: 'host-backed-integration', kind: 'product' },
  ]),
})

const AI_HOST_EVIDENCE = Object.freeze([
  { id: 'protocol', kind: 'product' },
  { id: 'sqlite', kind: 'product' },
  { id: 'workspace', kind: 'product' },
  { id: 'host-backed-integration', kind: 'product' },
])

/**
 * The required evidence for one unit and product mode.
 *
 * Unknown units and modes throw rather than returning an empty list: an empty
 * requirement accepts every bundle, which is the failure mode a contract is
 * supposed to prevent.
 */
export function requiredEvidenceForUnit(unit, { mode = 'byok' } = {}) {
  if (unit === 'ai' && mode === 'host') return AI_HOST_EVIDENCE.map(entry => ({ ...entry }))
  if (unit === 'ai' && mode !== 'byok') {
    throw new Error(`unknown AI product mode ${JSON.stringify(mode)}; known: byok, host`)
  }
  const requirements = EVIDENCE_FOR_UNIT[unit]
  if (!requirements) {
    throw new Error(
      `no evidence contract for ${JSON.stringify(unit)}; known: ${Object.keys(EVIDENCE_FOR_UNIT).join(', ')}`,
    )
  }
  return requirements.map(entry => ({ ...entry }))
}

/**
 * Which list a bundle is judged against.
 *
 * A bundle that names a deployment unit is unit-scoped; one that does not is
 * the legacy full-stack bundle. Guessing from the evidence present would let a
 * bundle choose its own requirements.
 */
export function requiredEvidenceForBundle(bundle) {
  if (bundle?.deploymentUnit) {
    return requiredEvidenceForUnit(bundle.deploymentUnit, { mode: bundle.productMode ?? 'byok' })
  }
  return REQUIRED_EVIDENCE
}

export function sha256OfFile(file) {
  return `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`
}

/**
 * Validates a bundle's shape.
 *
 * Every problem is returned at once: an operator fixing a bundle should see all
 * of it, not discover the second problem after the first is fixed.
 */
export function validateBundle(bundle) {
  const errors = []
  if (!bundle || typeof bundle !== 'object') return { errors: ['the bundle is not an object'] }

  if (bundle.schema !== BUNDLE_SCHEMA) {
    errors.push(`schema must be ${BUNDLE_SCHEMA}, got ${JSON.stringify(bundle.schema)}`)
  }
  if (typeof bundle.candidateId !== 'string' || !SHA256.test(bundle.candidateId)) {
    errors.push('candidateId must be sha256:<64 hex>, as candidateIdentity produces')
  }
  if (bundle.deploymentUnit !== undefined) {
    if (!Object.hasOwn(EVIDENCE_FOR_UNIT, bundle.deploymentUnit)) {
      errors.push(
        `deploymentUnit must be one of ${Object.keys(EVIDENCE_FOR_UNIT).join(', ')}, ` +
          `got ${JSON.stringify(bundle.deploymentUnit)}`,
      )
    }
  }
  if (bundle.productMode !== undefined) {
    if (!['byok', 'host'].includes(bundle.productMode)) {
      errors.push(`productMode must be byok or host, got ${JSON.stringify(bundle.productMode)}`)
    }
    if (bundle.productMode === 'host' && bundle.deploymentUnit !== 'ai') {
      errors.push('productMode host is only meaningful for the ai unit')
    }
  }

  const identity = bundle.identity
  if (!identity || typeof identity !== 'object') {
    errors.push('identity is missing')
  } else {
    if (typeof identity.ecosystemCommit !== 'string' || !FULL_SHA.test(identity.ecosystemCommit)) {
      errors.push('identity.ecosystemCommit must be a full 40-character commit')
    }
    if (typeof identity.lockfileSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(identity.lockfileSha256)) {
      errors.push('identity.lockfileSha256 must be 64 hex characters')
    }
    if (typeof identity.coreCommit !== 'string' || !FULL_SHA.test(identity.coreCommit)) {
      errors.push('identity.coreCommit must be a full 40-character commit')
    }
    if (typeof identity.uiCommit !== 'string' || !FULL_SHA.test(identity.uiCommit)) {
      errors.push('identity.uiCommit must be a full 40-character commit')
    }
    if (!identity.images || typeof identity.images !== 'object') {
      errors.push('identity.images must be an object')
    } else {
      for (const [product, image] of Object.entries(identity.images)) {
        if (typeof image !== 'string' || !PINNED_IMAGE.test(image)) {
          errors.push(`identity.images.${product} must be repository@sha256:<64 hex>`)
        }
      }
    }
  }

  if (!Array.isArray(bundle.evidence)) {
    errors.push('evidence must be an array')
  } else {
    const seen = new Set()
    for (const [index, entry] of bundle.evidence.entries()) {
      const at = `evidence[${index}]`
      if (!entry || typeof entry !== 'object') {
        errors.push(`${at} is not an object`)
        continue
      }
      for (const field of ['id', 'kind', 'path', 'verdict']) {
        if (typeof entry[field] !== 'string' || entry[field] === '') {
          errors.push(`${at}.${field} must be a non-empty string`)
        }
      }
      if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
        errors.push(`${at}.sha256 must be sha256:<64 hex>`)
      }
      /*
       * A duplicated id is not harmless: the completeness check below looks up
       * by id, so a second entry could satisfy a requirement the first one
       * failed.
       */
      if (typeof entry.id === 'string') {
        if (seen.has(entry.id)) errors.push(`${at}.id ${entry.id} appears more than once`)
        seen.add(entry.id)
      }
    }
  }

  if (typeof bundle.verdict !== 'string' || bundle.verdict === '') {
    errors.push('verdict must be a non-empty string')
  }

  return { errors }
}

/**
 * Where an evidence file is allowed to live, resolved safely.
 *
 * ## What this refuses
 *
 *   * an absolute path — it names a file on whichever host happens to run the
 *     check, not a report this repository produced
 *   * `..` in any segment — `reports/../../etc/passwd` is not evidence
 *   * a symlink that leaves the evidence root, including one whose target does
 *     not exist yet but would escape once created
 *   * a path that does not exist, or is not a regular file
 *
 * Returns the real path when it is inside `root`, and a problem otherwise. The
 * check is on the *resolved* path: a symlink inside the root that points
 * outside it is exactly the case `path.resolve` alone misses.
 */
export function resolveEvidencePath(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '') {
    return { problem: 'the path is not a non-empty string' }
  }
  if (path.isAbsolute(relativePath)) {
    return { problem: `${relativePath} is absolute; evidence paths are relative to the repository root` }
  }
  if (relativePath.split(/[\\/]/).includes('..')) {
    return { problem: `${relativePath} contains ..; evidence may not point outside the evidence root` }
  }

  const rootReal = fs.realpathSync(root)
  const absolute = path.join(rootReal, relativePath)

  if (!fs.existsSync(absolute)) {
    return { problem: `${relativePath} does not exist` }
  }

  let real
  try {
    real = fs.realpathSync(absolute)
  } catch (error) {
    return { problem: `${relativePath} cannot be resolved: ${error instanceof Error ? error.message : String(error)}` }
  }

  if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) {
    return { problem: `${relativePath} resolves to ${real}, which is outside the repository` }
  }

  const stat = fs.lstatSync(absolute)
  if (stat.isSymbolicLink()) {
    /*
     * A symlink inside the root is allowed only when its *target* is also
     * inside — the check above covers that by realpath. What is refused here
     * is a symlink to a file that happens to exist outside: `realpathSync`
     * already resolved it, and the prefix check rejected it.
     */
    return { problem: `${relativePath} is a symlink; evidence files must be regular files` }
  }
  if (!fs.statSync(absolute).isFile()) {
    return { problem: `${relativePath} is not a regular file` }
  }

  return { real }
}

/**
 * The predicates that re-read a report, by evidence id.
 *
 * ## Why a bundle's own `verdict` is not enough
 *
 * `checkBundleAgainst` used to trust the `verdict` string each entry carried.
 * A bundle is a JSON document a person can edit, so "PASS" in it is a claim,
 * not a finding — and the brief's prohibition is explicit about a structure
 * match standing in for a real check.
 *
 * Each predicate reads the report the entry points at and answers from *its*
 * content: did it pass, is it about this candidate, does it record the checks
 * this id claims. A predicate that cannot answer returns a problem rather than
 * an assumption.
 */
/**
 * The manual approval, read by the schema a person writes.
 *
 * Split out of the `visual-review` predicate when the automated policy was
 * added. The body is unchanged: `validateApproval` plus the product-object
 * checks the schema deliberately leaves to the reader, because a hand-written
 * check here would disagree with the validator about what a valid approval is.
 */
function manualApprovalProblems({ report, context }) {
    /*
     * The approval's own validator, not a re-implementation of it.
     *
     * A hand-written check here would accept a document whose `products` happen
     * to look right while its schema, candidate binding or timestamp is wrong,
     * and the two validators would then disagree about what a valid approval is.
     */
    const { errors } = validateApproval(report)
    const problems = [...errors]

    const products = Array.isArray(report.products) ? report.products : []
    const seen = new Set()
    for (const entry of products) {
      if (!entry || typeof entry !== 'object') continue
      if (seen.has(entry.productId)) problems.push(`${entry.productId} appears more than once`)
      seen.add(entry.productId)
      if (entry.decision === 'REJECTED') {
        problems.push(`${entry.productId} was rejected: ${entry.decisionReference ?? 'no reason recorded'}`)
      } else if (entry.decision !== 'APPROVED') {
        problems.push(`${entry.productId} is ${JSON.stringify(entry.decision)}, not APPROVED`)
      }
    }
    for (const product of APPROVAL_PRODUCTS) {
      if (!seen.has(product)) problems.push(`no decision for ${product}`)
    }

    /*
     * The candidate binding, when this reader knows what the candidate is.
     *
     * Two ways an approval stops applying and they are different facts: a
     * different candidate (the tree or the images moved) and a different visual
     * report (the screenshots changed even though the tree did not). Both are
     * checked here rather than left to the caller, because an approval that
     * names last week's candidate is the "required evidence with old identity"
     * failure the bundle exists to refuse.
     */
    if (context?.candidateId && report.candidateId !== context.candidateId) {
      problems.push(
        `the approval is for candidate ${String(report.candidateId).slice(0, 19)}…, ` +
          `this bundle is for ${context.candidateId.slice(0, 19)}…`,
      )
    }
    if (context?.visualReportSha256 && report.visualReportSha256 !== context.visualReportSha256) {
      problems.push(
        'the approval was made against different visual report bytes than the report on disk',
      )
    }

    /*
     * An approval with no report to look at is a signature on nothing. The
     * scenarios the approval claims to cover are in `index.html`; if that file
     * is absent the approval describes evidence that no longer exists.
     */
    if (context?.root && !fs.existsSync(path.join(context.root, 'temp', 'visual-review', 'index.html'))) {
      problems.push('there is no temp/visual-review/index.html for this approval to be about')
    }

    return problems
}

const REPORT_PREDICATES = {
  'unit-tests': ({ report }) => {
    if (report?.passed !== true && report?.verdict !== 'PASS') {
      return [`the unit-test report does not record a pass (passed=${JSON.stringify(report?.passed)}, verdict=${JSON.stringify(report?.verdict)})`]
    }

    const failed = Number(report?.failedCount ?? report?.failed ?? 0)
    if (failed !== 0) return [`the unit-test report records ${failed} failing test(s)`]

    /*
     * A run, not a statement.
     *
     * `release-candidate --unit-tests-passed` writes a report whose counts come
     * from whoever typed the flag, and that is useful for a local aggregate —
     * "the caller says the suite is green" — but it is a claim, not a record.
     * A production deployment rests on a runner's exit code, so the fields only
     * a runner can produce are required here: an exit code, the command, and
     * the totals the runner printed.
     *
     * The distinction is enforced rather than described: a report without
     * `exitCode` is refused with a sentence naming the command that produces
     * one.
     */
    if (report?.source?.includes('reported by the caller')) {
      return [
        'the unit-test report is a caller declaration, not a machine record; ' +
          'run `node scripts/release/run-unit-tests.mjs` so the counts come from the runner and carry its exit code',
      ]
    }
    if (typeof report?.exitCode !== 'number') {
      return ['the unit-test report carries no exit code, so it does not record a run']
    }
    if (report.exitCode !== 0) {
      return [`the unit-test run exited ${report.exitCode}`]
    }
    if (typeof report?.total !== 'number' || typeof report?.passedCount !== 'number') {
      return ['the unit-test report carries no totals; a runner that printed no summary did not run']
    }
    if (report.passedCount !== report.total) {
      return [`the unit-test report says ${report.passedCount} of ${report.total} passed`]
    }
    return []
  },

  'browser-gates': ({ report, required }) => {
    const dimension = (report?.dimensions ?? []).find(entry => entry.name === required)
    if (!dimension) return [`the release candidate has no ${required} dimension`]
    return dimension.verdict === 'PASS' ? [] : [`the release candidate's ${required} dimension says ${dimension.verdict}`]
  },

  'cross-version': ({ report, required }) => {
    const dimension = (report?.dimensions ?? []).find(entry => entry.name === required)
    if (!dimension) return [`the release candidate has no ${required} dimension`]
    return dimension.verdict === 'PASS' ? [] : [`the release candidate's ${required} dimension says ${dimension.verdict}`]
  },

  'data-compatibility': ({ report, required, context }) => {
    const dimension = (report?.dimensions ?? []).find(entry => entry.name === required)
    if (!dimension) return [`the release candidate has no ${required} dimension`]
    const problems = dimension.verdict === 'PASS' ? [] : [`the release candidate's ${required} dimension says ${dimension.verdict}`]

    /*
     * Every unit, not the dimension alone. A pass with a unit missing from the
     * structured detail is the aggregation defect this dimension was rebuilt
     * for, and re-reading it here is what keeps a hand-edited bundle from
     * restoring it.
     */
    const units = report?.dataCompatibility
    if (!Array.isArray(units) || units.length === 0) {
      problems.push('the release candidate has no per-unit data-compatibility detail')
      return problems
    }

    /*
     * The required set comes from the contract, not from the report.
     *
     * "Every unit present in the report passed" is satisfied by a report that
     * names one unit and passes it. The question a release asks is the other
     * one: does the evidence cover the units the deployment will reconcile? A
     * full-stack transaction touches three, so three must be present and
     * passing, and a fourth is a report about something this contract does not
     * deploy.
     */
    const requiredUnits = context?.deploymentUnits ?? []
    const seen = new Set()
    for (const unit of units) {
      if (seen.has(unit.unit)) problems.push(`the ${unit.unit} unit appears more than once`)
      seen.add(unit.unit)
      if (requiredUnits.length > 0 && !requiredUnits.includes(unit.unit)) {
        problems.push(`the report names a unit the contract does not deploy: ${JSON.stringify(unit.unit)}`)
      }
      if (unit.forward !== 'PASS' || unit.candidateWrite !== 'PASS' || unit.backward !== 'PASS') {
        problems.push(
          `the ${unit.unit} unit is forward=${unit.forward} candidateWrite=${unit.candidateWrite} backward=${unit.backward}`,
        )
      }
    }
    for (const unit of requiredUnits) {
      if (!seen.has(unit)) problems.push(`the contract deploys ${unit}, and the data-compatibility evidence has no entry for it`)
    }

    return problems
  },

  'fault-matrix': ({ report }) => {
    const cases = report?.cases ?? report?.results ?? []
    if (!Array.isArray(cases) || cases.length === 0) return ['the fault matrix records no cases']

    /*
     * ## `expected` and `observed` are two vocabularies, not two values
     *
     * A case's `expected` is the *class of check* — `COMPLETE_RECOVERY` for a
     * fault injected after the switch, `UNCHANGED` for one injected before it.
     * Its `observed` is the outcome inside that class: `ROLLED_BACK`,
     * `FAILED_BEFORE_SWITCH`. They are never equal by design, and comparing
     * them directly marked all five passing cases as failures.
     *
     * What the report itself computes is `passed`, per case and for the matrix.
     * That is the verdict, and it is derived from container state rather than
     * from the word — which is why reading it is not the shortcut it looks
     * like. A case that says `passed: false` is a case whose recovery did not
     * restore the stack.
     */
    const wrong = cases.filter(entry => entry.passed === false)
    if (wrong.length > 0) {
      return [
        `${wrong.length} fault-matrix case(s) did not behave as declared: ` +
          wrong.map(entry => `${entry.id ?? '?'} (${entry.expected} → ${entry.observed})`).join(', '),
      ]
    }

    /* A case with no verdict at all is not a passing case. */
    const unjudged = cases.filter(entry => typeof entry.passed !== 'boolean')
    if (unjudged.length > 0) {
      return [`${unjudged.length} fault-matrix case(s) recorded no verdict: ${unjudged.map(entry => entry.id ?? '?').join(', ')}`]
    }

    const problems = Array.isArray(report?.problems) ? report.problems : []
    if (problems.length > 0) return [`the fault matrix recorded ${problems.length} problem(s): ${problems.slice(0, 3).join('; ')}`]

    return report?.verdict === 'PASS' || report?.passed === true ? [] : ['the fault matrix did not record a pass']
  },

  'crash-recovery': ({ report }) => {
    /*
     * Two shapes, two different claims, both required.
     *
     * The randomized matrix says "a kill at an arbitrary moment is recoverable".
     * The checkpoint matrix says "a kill at *this named state* is recoverable" —
     * four random kills that happen to land in the same place prove one thing
     * four times, and cannot show that the state where every container is
     * stopped was ever exercised.
     *
     * A report of one shape does not stand in for the other. The randomized
     * document lists `cases` with an `outcome`; the checkpoint document carries
     * `checkpoint` per case and a `verdict` of PASS only when every named
     * checkpoint reached its expected result.
     */
    const problems = []

    const isCheckpointMatrix = report?.schema === 'zeus.ecosystem.recovery-checkpoint-matrix/v1'
    if (isCheckpointMatrix) {
      /*
       * A diagnostic run is not evidence.
       *
       * `--only <checkpoint>` writes the same schema at the same path so a
       * debugging run can be inspected, and a document from it must never be
       * readable as a complete matrix. Checked first, because every other
       * check below is about a full run.
       */
      if (report.diagnosticOnly === true) {
        problems.push(
          `the checkpoint matrix is a diagnostic run of ${(report.ranCheckpoints ?? []).join(', ') || 'one checkpoint'}, ` +
            'not a complete matrix',
        )
      }
      if (report.verdict !== 'PASS') {
        problems.push(`the checkpoint matrix says ${report.verdict}, not PASS`)
      }
      const cases = report.cases ?? []
      if (cases.length === 0) problems.push('the checkpoint matrix records no cases')
      /*
       * The expected count, when the document states it.
       *
       * A run that lost a case to a busy port and quietly reported six of seven
       * as PASS would otherwise pass this predicate — `verdict` already says
       * INCOMPLETE for that, but the count is the field a reader checks.
       */
      const expected = report.summary?.expected
      if (typeof expected === 'number' && cases.length !== expected) {
        problems.push(`the checkpoint matrix ran ${cases.length} of ${expected} checkpoints`)
      }
      const notAsExpected = cases.filter(entry => entry.outcome !== 'AS_EXPECTED')
      if (notAsExpected.length > 0) {
        problems.push(
          `${notAsExpected.length} checkpoint(s) did not produce the expected recovery: ` +
            notAsExpected.map(entry => `${entry.checkpoint}=${entry.outcome}`).join(', '),
        )
      }
      const notKilled = cases.filter(entry => entry.killed !== true)
      if (notKilled.length > 0) {
        problems.push(
          `${notKilled.length} checkpoint(s) were not killed with SIGKILL: ` +
            notKilled.map(entry => entry.checkpoint).join(', '),
        )
      }
      return problems
    }

    const runs = report?.runs ?? report?.results ?? report?.cases ?? []
    if (!Array.isArray(runs) || runs.length === 0) return ['the recovery report records no runs']
    const incomplete = runs.filter(
      entry => entry.recovery !== 'COMPLETE' && entry.verdict !== 'COMPLETE' && entry.outcome !== 'recovered',
    )
    if (incomplete.length > 0) return [`${incomplete.length} recovery run(s) did not reach COMPLETE`]
    return []
  },

  'visual-review': ({ report, context }) => {
    if (!report || typeof report !== 'object') return ['the visual record is not an object']

    /*
     * Two policies, two shapes, and the shape decides which validator runs.
     *
     * `manual` is a person's `zeus.design-approval/v1`. `automated` is this
     * repository's own measurement, `zeus.visual-acceptance/v1`. Dispatching on
     * the declared schema rather than on a caller-supplied flag means a bundle
     * cannot be admitted by naming the wrong policy: whichever file is present,
     * the validator for *that* schema is what reads it.
     */
    if (report.schema === ACCEPTANCE_SCHEMA) {
      const problems = validateAcceptance(report, { candidateId: context?.candidateId })
      /*
       * An automated acceptance is not a signature, so there is no person to
       * name — but it does have to be about a visual report that exists. The
       * screenshots it measured are on disk; an acceptance that names product
       * verdicts while every image has been deleted is a document about
       * nothing, and this is the check that says so.
       */
      if (context?.root) {
        for (const product of report.products ?? []) {
          const missing = (product.findings ?? [])
            .filter(finding => finding.severity === 'critical')
            .map(finding => finding.evidence)
            .filter(evidence => typeof evidence === 'string' && !evidence.includes('*'))
            .filter(evidence => !fs.existsSync(path.join(context.root, evidence)))
          /*
           * Only the evidence files that *are* paths are checked; a finding may
           * quote a report path rather than an image, and both exist on disk
           * when the acceptance was produced. Reporting one missing file once
           * is enough — the list is deduplicated.
           */
          for (const file of new Set(missing)) {
            problems.push(`${product.productId}: the acceptance cites ${file}, which is not on disk`)
          }
        }
      }
      return problems
    }

    return manualApprovalProblems({ report, context })
  },

  'image-delivery': ({ report, context }) => {
    const products = report?.products ?? []
    if (!Array.isArray(products) || products.length === 0) return ['the delivery report names no products']
    const problems = []

    /*
     * Four products, not "the ones it happens to name".
     *
     * A report with one product and every field PASS is a report about one
     * image. The deployment it authorises reconciles four, and the three it is
     * silent about are the ones whose rollback target nobody checked.
     */
    /*
     * ## What must be covered, not what must be the whole document
     *
     * The publish path writes one delivery report for the whole release, and a
     * unit-scoped deployment reads it for the products that unit deploys. The
     * check used to require the two sets to be equal, so deploying the
     * Playground alone refused a report that also named Admin, the AI host and
     * the workbench — all four of which were published, correctly, in the same
     * run.
     *
     * What matters is that every product the plan deploys has an entry. Extra
     * entries describe the rest of the release and are not this unit's business.
     * A report missing one of the plan's products is still refused, which is the
     * direction the check exists for: a plan cannot be authorised by a delivery
     * report that never mentioned its image.
     */
    const required = context?.releaseProducts ?? []
    const seen = new Set()
    for (const product of products) {
      if (seen.has(product?.product)) problems.push(`${product?.product} appears more than once in the delivery report`)
      seen.add(product?.product)
    }
    for (const product of required) {
      if (!seen.has(product)) problems.push(`the release publishes ${product}, and the delivery report has no entry for it`)
    }

    for (const product of products) {
      /*
       * The registry's answer, not the daemon's. A delivery record carrying a
       * local image id as `manifestDigest` is the exact defect the delivery
       * step was written to prevent.
       */
      if (typeof product.manifestDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(product.manifestDigest)) {
        problems.push(`${product.product} has no manifest digest`)
        continue
      }
      if (product.pulledByDigest !== true) {
        problems.push(`${product.product} was not pulled back by digest`)
      }
    }
    if (report?.conclusion !== 'PUSHED') problems.push(`the delivery report's conclusion is ${JSON.stringify(report?.conclusion)}`)
    return problems
  },

  /*
   * The unit-scoped ids.
   *
   * These are deliberately conservative readers. A gate report may be a
   * browser run (`passed`), an acceptance decision (`decision: PASSED`), or a
   * document with a `checks` array; the predicate accepts the shapes this
   * repository actually writes and refuses an empty one, because "no checks"
   * is not a pass.
   */
  browser: ({ report }) => genericGateProblems(report, 'browser'),
  sandbox: ({ report }) => genericGateProblems(report, 'sandbox'),
  performance: ({ report }) => {
    const problems = genericGateProblems(report, 'performance')
    const budgets = report?.budgets ?? report?.budget
    if (budgets !== undefined && (!budgets || Object.keys(budgets).length === 0)) {
      problems.push('the performance report records no budgets')
    }
    return problems
  },
  rbac: ({ report }) => genericGateProblems(report, 'rbac'),
  vault: ({ report, required }) => genericGateProblems(report, required),
  'byok-fixture': ({ report, required }) => genericGateProblems(report, required),
  protocol: ({ report }) => genericGateProblems(report, 'protocol'),
  workspace: ({ report }) => genericGateProblems(report, 'workspace'),
  'host-backed-integration': ({ report }) => genericGateProblems(report, 'host-backed integration'),

  /*
   * Playground's storage rollback is a named gate inside its upgrade report,
   * not the report's top-level verdict. Reading the top-level `passed` would
   * claim the compiler and image rollbacks proved storage too.
   */
  'browser-storage': ({ report }) => {
    const gate = report?.gates?.STORAGE_ROLLBACK
    if (!gate || typeof gate.passed !== 'boolean') {
      return ['the playground upgrade report has no STORAGE_ROLLBACK gate']
    }
    return gate.passed === true ? [] : ['STORAGE_ROLLBACK did not pass']
  },

  /*
   * Admin SQLite integrity is recorded by the observation sampler, which reads
   * `PRAGMA integrity_check` from the live database. A sample that says
   * anything other than `ok` is not evidence, and a report with no sample is
   * not a pass.
   */
  sqlite: ({ report }) => {
    const samples = Array.isArray(report?.samples) ? report.samples : []
    if (samples.length === 0) return ['the observation report has no samples']
    const bad = samples.filter(sample => sample?.adminIntegrity !== 'ok')
    if (bad.length > 0) {
      return [`${bad.length} observation sample(s) recorded Admin integrity ${JSON.stringify(bad[0]?.adminIntegrity)}`]
    }
    return []
  },

  isolation: ({ report }) => {
    const { passed, problems } = deploymentIsolationPasses(report)
    return passed ? [] : problems
  },

  'current-version-restore': ({ report }) => {
    const problems = []
    if (report?.passed !== true) problems.push('the restore report did not pass')
    if (report?.browserPersistence?.ran !== true) {
      problems.push('the restore report did not run the browser persistence check')
    }
    /*
     * A pass on the author's laptop is not the Linux AMD64 restore Task E
     * requires. The report carries the qualification explicitly, so this
     * predicate cannot accept the local mechanism run by accident.
     */
    /*
     * The restore script writes this at the top level, beside `environment`.
     * Reading it from inside `environment` made a legitimately qualified
     * report fail the gate — the field existed, one level away from where the
     * predicate looked.
     */
    if (report?.linuxAmd64Qualified !== true) {
      problems.push('the restore did not run on Linux AMD64')
    }
    if (report?.e3Status !== 'QUALIFIED') {
      problems.push(`the restore reports e3Status=${JSON.stringify(report?.e3Status)}`)
    }
    return problems
  },
}

/**
 * The common shape of a passing gate report.
 *
 * `checks` is the only field that can make a `passed: true` report fail here:
 * a report that says it passed while one named check failed is internally
 * inconsistent, and the contradiction is the finding.
 */
function genericGateProblems(report, label) {
  if (!report || typeof report !== 'object') return [`the ${label} report is not an object`]
  const checks = Array.isArray(report.checks) ? report.checks : undefined
  const failed = checks?.filter(check => check?.passed === false) ?? []
  if (failed.length > 0) {
    return [`${failed.length} ${label} check(s) did not pass`]
  }
  if (report.passed === true || report.verdict === 'PASS' || report.decision === 'PASSED') {
    return []
  }
  if (checks && checks.length > 0 && checks.every(check => check?.passed === true)) return []
  return [`the ${label} report records no pass`]
}

/* The recovery evidence is the same document, under the unit-scoped id. */
REPORT_PREDICATES.recovery = REPORT_PREDICATES['crash-recovery']

/**
 * Re-reads a report and compares what it says with what the bundle claims.
 *
 * Export for the tests: a predicate that can only be exercised by deploying is
 * a predicate nobody has exercised.
 */
export function checkReport({ id, path: reportPath, root, entry, context }) {
  const resolved = resolveEvidencePath(root, reportPath)
  if (resolved.problem) return [resolved.problem]

  let report
  try {
    report = JSON.parse(fs.readFileSync(resolved.real, 'utf8'))
  } catch (error) {
    return [`${reportPath} is not readable JSON: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`]
  }

  const predicate = REPORT_PREDICATES[id]
  if (!predicate) return [`there is no predicate for evidence id ${JSON.stringify(id)}`]

  const problems = predicate({ report, required: id, entry, root, context })

  /*
   * The bundle's declared verdict must agree with what the report says. This
   * does not replace the predicate — the predicate is what knows what "passing"
   * means for this id — but a disagreement is itself evidence the bundle was
   * edited after the fact.
   */
  if (entry?.verdict === 'PASS' && problems.length > 0) {
    problems.push(`the bundle declares ${id} PASS while the report does not`)
  }

  return problems
}

/**
 * The checks a bundle must pass before it can authorise a deployment.
 *
 * `root` is the repository root; entry paths are resolved against it and each
 * file's digest is recomputed. A bundle that names a report whose bytes have
 * changed since the bundle was written is refused, because the bundle no longer
 * describes what that report says.
 */
export function checkBundleAgainst({ bundle, plan, root, contract }) {
  const problems = []

  /*
   * The unit and product sets, from the contract when the caller supplies one.
   *
   * `plan.services` is the other source: a plan that names four services says
   * which four. Reading them here rather than inside each predicate keeps one
   * answer to "what must be covered" instead of two that can drift.
   */
  const deploymentUnits = Array.isArray(contract?.deploymentUnits) && contract.deploymentUnits.length > 0
    ? contract.deploymentUnits
    : []
  const releaseProducts =
    Array.isArray(contract?.releaseProducts) && contract.releaseProducts.length > 0
      ? contract.releaseProducts
      : Array.isArray(plan?.services) && plan.services.length > 0
        ? plan.services.map(service => service.productId)
        : []

  const { errors } = validateBundle(bundle)
  problems.push(...errors)

  if (bundle?.verdict !== 'PASS' && typeof bundle?.verdict === 'string') {
    problems.push(`the bundle verdict is ${bundle.verdict}, not PASS`)
  }

  const identity = bundle?.identity ?? {}

  /*
   * The identity rewritten from the fields the bundle carries.
   *
   * `candidateId` is a digest over exactly these inputs, so a bundle whose id
   * does not match the rest of it has been edited — a `PASS` copied from
   * another candidate's bundle, or a commit bumped without the id moving. The
   * check costs one hash and catches the case a reader of the fields alone
   * cannot: an id that is well formed and about something else.
   */
  if (identity.coreCommit && identity.uiCommit && identity.ecosystemCommit) {
    const recomputed = candidateIdentity({
      commit: identity.ecosystemCommit,
      lockfileSha256: identity.lockfileSha256,
      pair: {
        core: { commit: identity.coreCommit },
        ui: { commit: identity.uiCommit },
      },
      images: identity.images,
    })
    if (recomputed.candidateId !== bundle?.candidateId) {
      problems.push(
        `the bundle's candidateId is ${String(bundle?.candidateId).slice(0, 19)}…, ` +
          `but its own identity recomputes to ${recomputed.candidateId.slice(0, 19)}…; ` +
          'the document was assembled from parts of more than one candidate',
      )
    }
  }

  const planned = plan
    ? {
        coreCommit: plan.coreRelease?.commit,
        uiCommit: plan.uiRelease?.commit,
      }
    : {}

  if (plan) {
    /*
     * The plan's own candidate, and the ecosystem tree it was written for.
     *
     * The Core and UI commits and the image set say what will run; the
     * ecosystem commit says what built it, and a plan approved for one tree
     * executed from another is the "approved plan does not match the running
     * image" failure the brief names.
     */
    if (typeof plan.candidateId === 'string' && bundle?.candidateId !== plan.candidateId) {
      problems.push(
        `the bundle is for candidate ${String(bundle?.candidateId).slice(0, 19)}…, ` +
          `the plan was approved for ${plan.candidateId.slice(0, 19)}…`,
      )
    }
    if (typeof plan.ecosystemCommit === 'string' && identity.ecosystemCommit !== plan.ecosystemCommit) {
      problems.push(
        `the bundle was produced on ${String(identity.ecosystemCommit).slice(0, 8)}, ` +
          `the plan was approved on ${plan.ecosystemCommit.slice(0, 8)}`,
      )
    }
    if (identity.coreCommit !== planned.coreCommit) {
      problems.push(
        `the bundle is for Core ${String(identity.coreCommit).slice(0, 8)}, ` +
          `the plan for ${String(planned.coreCommit).slice(0, 8)}`,
      )
    }
    if (identity.uiCommit !== planned.uiCommit) {
      problems.push(
        `the bundle is for UI ${String(identity.uiCommit).slice(0, 8)}, ` +
          `the plan for ${String(planned.uiCommit).slice(0, 8)}`,
      )
    }
    /*
     * The images are the one place a plan and a bundle must agree exactly:
     * they are what will run. A bundle that passed against different images
     * proves nothing about these.
     */
    for (const service of plan.services ?? []) {
      const fromBundle = identity.images?.[service.productId]
      if (fromBundle !== service.image) {
        problems.push(
          `the bundle records ${service.productId} as ${String(fromBundle)}, ` +
            `the plan deploys ${service.image}`,
        )
      }
    }
  }

  /*
   * Every required check, present and passing.
   *
   * Missing is a problem and failing is a problem; they are reported
   * differently because the next step differs — one is "produce this", the
   * other is "fix what it found".
   */
  const byId = new Map((bundle?.evidence ?? []).map(entry => [entry.id, entry]))
  const requiredEvidence = requiredEvidenceForBundle(bundle)
  for (const required of requiredEvidence) {
    const entry = byId.get(required.id)
    if (!entry) {
      problems.push(`the bundle has no ${required.id} evidence (${required.kind})`)
      continue
    }
    if (entry.verdict !== 'PASS') {
      problems.push(`the bundle's ${required.id} evidence says ${entry.verdict}, not PASS`)
      continue
    }
    if (root && typeof entry.path === 'string') {
      const resolved = resolveEvidencePath(root, entry.path)
      if (resolved.problem) {
        problems.push(resolved.problem)
        continue
      }
      const actual = sha256OfFile(resolved.real)
      if (actual !== entry.sha256) {
        problems.push(
          `the file at ${entry.path} is ${actual}, the bundle records ${entry.sha256}; ` +
            'it changed after the bundle was produced',
        )
        continue
      }
      /*
       * The digest matched, so the bytes are the ones the bundle was written
       * against. Now read them: a digest proves nothing has changed since the
       * bundle was produced, and says nothing about whether the report passed,
       * or whether it is about this candidate.
       */
      problems.push(
        ...checkReport({
          id: required.id,
          path: entry.path,
          root,
          entry,
          context: {
            root,
            candidateId: bundle?.candidateId,
            /*
             * The sets this release must cover, from the contract — read once
             * in `checkBundleAgainst` and handed to every predicate, so a
             * predicate does not decide for itself what "complete" means.
             */
            deploymentUnits,
            releaseProducts,
            /*
             * The report the approval has to be about, read here so the
             * predicate compares bytes rather than trusting the approval's own
             * claim about which report it saw.
             */
            visualReportSha256: fs.existsSync(path.join(root, 'temp', 'visual-review', 'index.html'))
              ? sha256OfFile(path.join(root, 'temp', 'visual-review', 'index.html'))
              : undefined,
          },
        }),
      )
    }
  }

  /*
   * Entries the bundle carries that the contract does not require are still
   * read: an extra entry is how a stale report gets carried along, and a
   * well-formed bundle with an unexpected PASS in it is worth a look rather
   * than silence.
   */
  const requiredIds = new Set(requiredEvidence.map(required => required.id))
  for (const entry of bundle?.evidence ?? []) {
    if (requiredIds.has(entry?.id)) continue
    problems.push(`the bundle carries an evidence id the contract does not name: ${JSON.stringify(entry?.id)}`)
  }

  return problems
}

/**
 * Builds a bundle from evidence that already exists on disk.
 *
 * The caller names each report and its verdict; this computes the digests and
 * the candidate identity. It refuses to write a bundle whose identity is
 * incomplete — a candidate without a lockfile or without images is a
 * development candidate, and the brief is explicit that it cannot stand in for
 * a delivery candidate.
 */
export function buildBundle({ root, identity, evidence, verdict, deploymentUnit, productMode }) {
  if (!identity?.lockfileSha256) {
    throw new Error(
      'refusing to build a delivery bundle without a lockfile digest; ' +
        'that identity is a development candidate',
    )
  }
  const images = identity.images ?? {}
  if (Object.keys(images).length === 0) {
    throw new Error(
      'refusing to build a delivery bundle with no images; ' +
        'a candidate that names no artefact cannot authorise one',
    )
  }

  const entries = evidence.map(entry => {
    const file = path.join(root, entry.path)
    if (!fs.existsSync(file)) {
      throw new Error(`evidence ${entry.id} names ${entry.path}, which does not exist`)
    }
    return {
      id: entry.id,
      kind: entry.kind,
      ...(entry.productId ? { productId: entry.productId } : {}),
      ...(entry.deploymentUnit ? { deploymentUnit: entry.deploymentUnit } : {}),
      sourceRunId: entry.sourceRunId ?? 'local',
      path: entry.path,
      sha256: sha256OfFile(file),
      verdict: entry.verdict,
    }
  })

  const bundle = {
    schema: BUNDLE_SCHEMA,
    ...(deploymentUnit ? { deploymentUnit } : {}),
    ...(productMode ? { productMode } : {}),
    candidateId: identity.candidateId,
    identity: {
      ecosystemCommit: identity.ecosystemCommit,
      lockfileSha256: identity.lockfileSha256,
      coreCommit: identity.coreCommit,
      uiCommit: identity.uiCommit,
      images,
    },
    evidence: entries,
    verdict,
  }
  const { errors } = validateBundle(bundle)
  if (errors.length > 0) {
    throw new Error(`refusing to write an invalid bundle: ${errors.join('; ')}`)
  }
  return bundle
}
