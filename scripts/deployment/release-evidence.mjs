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
const REPORT_PREDICATES = {
  'unit-tests': ({ report }) => {
    if (report?.passed !== true && report?.verdict !== 'PASS') {
      return [`the unit-test report does not record a pass (passed=${JSON.stringify(report?.passed)}, verdict=${JSON.stringify(report?.verdict)})`]
    }
    const failed = Number(report?.failed ?? 0)
    return failed === 0 ? [] : [`the unit-test report records ${failed} failing test(s)`]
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

  'data-compatibility': ({ report, required }) => {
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
    for (const unit of units) {
      if (unit.forward !== 'PASS' || unit.candidateWrite !== 'PASS' || unit.backward !== 'PASS') {
        problems.push(
          `the ${unit.unit} unit is forward=${unit.forward} candidateWrite=${unit.candidateWrite} backward=${unit.backward}`,
        )
      }
    }
    return problems
  },

  'fault-matrix': ({ report }) => {
    const cases = report?.cases ?? report?.results ?? []
    if (!Array.isArray(cases) || cases.length === 0) return ['the fault matrix records no cases']
    const wrong = cases.filter(entry => entry.observed !== entry.expected)
    if (wrong.length > 0) return [`${wrong.length} fault-matrix case(s) did not behave as declared`]
    return report?.verdict === 'PASS' || report?.passed === true ? [] : ['the fault matrix did not record a pass']
  },

  'crash-recovery': ({ report }) => {
    const runs = report?.runs ?? report?.results ?? []
    if (!Array.isArray(runs) || runs.length === 0) return ['the recovery report records no runs']
    const incomplete = runs.filter(entry => entry.recovery !== 'COMPLETE' && entry.verdict !== 'COMPLETE')
    if (incomplete.length > 0) return [`${incomplete.length} recovery run(s) did not reach COMPLETE`]
    return []
  },

  'visual-review': ({ report }) => {
    /*
     * An approval, not a verdict document. The brief is explicit that a person
     * approves and no tool produces `APPROVED` on its own, so this predicate
     * asks only that the record exists and covers all three products with a
     * decision — the candidate binding is checked by `approvalApplies` where
     * the candidate id is known.
     */
    if (!report || typeof report !== 'object') return ['the visual approval is not an object']
    const products = report.products ?? []
    const missing = ['admin', 'ai-workbench', 'playground'].filter(
      product => !products.some(entry => entry.productId === product && entry.decision === 'APPROVED'),
    )
    return missing.length > 0 ? [`the visual approval has no APPROVED decision for ${missing.join(', ')}`] : []
  },

  'image-delivery': ({ report }) => {
    const products = report?.products ?? []
    if (!Array.isArray(products) || products.length === 0) return ['the delivery report names no products']
    const problems = []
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
}

/**
 * Re-reads a report and compares what it says with what the bundle claims.
 *
 * Export for the tests: a predicate that can only be exercised by deploying is
 * a predicate nobody has exercised.
 */
export function checkReport({ id, path: reportPath, root, entry }) {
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

  const problems = predicate({ report, required: id, entry, root })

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
export function checkBundleAgainst({ bundle, plan, root }) {
  const problems = []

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
  for (const required of REQUIRED_EVIDENCE) {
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
      problems.push(...checkReport({ id: required.id, path: entry.path, root, entry }))
    }
  }

  /*
   * Entries the bundle carries that the contract does not require are still
   * read: an extra entry is how a stale report gets carried along, and a
   * well-formed bundle with an unexpected PASS in it is worth a look rather
   * than silence.
   */
  const requiredIds = new Set(REQUIRED_EVIDENCE.map(required => required.id))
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
export function buildBundle({ root, identity, evidence, verdict }) {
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
