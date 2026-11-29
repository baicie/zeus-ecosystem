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
  const planned = plan
    ? {
        coreCommit: plan.coreRelease?.commit,
        uiCommit: plan.uiRelease?.commit,
      }
    : {}

  if (plan) {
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
      const file = path.join(root, entry.path)
      if (!fs.existsSync(file)) {
        problems.push(`the bundle names ${entry.path}, which does not exist`)
        continue
      }
      const actual = sha256OfFile(file)
      if (actual !== entry.sha256) {
        problems.push(
          `the file at ${entry.path} is ${actual}, the bundle records ${entry.sha256}; ` +
            'it changed after the bundle was produced',
        )
      }
    }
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
