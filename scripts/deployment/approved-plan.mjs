/**
 * The approved deployment plan: the only thing production may execute.
 *
 * ## The gap this closes
 *
 * `deploy:production` verified its layout hash, its secrets file and its image
 * digests — and then accepted **any** image set on the command line. Every
 * individual check was real, and together they proved the wrong thing: that the
 * images you typed were deployable, not that they were the images that had been
 * reviewed.
 *
 * A plan turns that around. It is written before the deployment, reviewed, and
 * hashed; the execute step reads it and deploys what it names. An image passed
 * on the command line is then either identical to the plan or a refusal.
 *
 * ## What a plan must carry
 *
 * The identity of the release (Core and UI commits and versions), the four
 * images by manifest digest, the topology by hash, and the evidence the
 * candidate was accepted against. All of it is checked at execution time
 * against what is actually on disk and in the registry — a plan is a claim, not
 * an authorization, and the difference is that the claim is re-verified.
 *
 * There is deliberately no `createdAt`-based freshness rule. A plan is bound to
 * a release identity and a candidate; "too old" is a proxy for "the tree moved"
 * and the tree moving is what the hashes detect directly.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'

export const PLAN_SCHEMA = 'zeus.ecosystem.approved-deployment-plan/v1'

const FULL_SHA = /^[0-9a-f]{40}$/
/** A repository-qualified manifest digest — the only form a rollback can use. */
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/
const SHA256 = /^sha256:[0-9a-f]{64}$/

export function sha256OfFile(file) {
  return `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`
}

/**
 * Validates a plan's shape and returns every problem at once.
 *
 * The caller sees only these strings, so each one names the field and what was
 * wrong with it rather than a stack trace from the first failure.
 */
export function validateApprovedPlan(plan) {
  const errors = []
  if (!plan || typeof plan !== 'object') return { errors: ['the plan is not an object'] }

  if (plan.schema !== PLAN_SCHEMA) {
    errors.push(`schema must be ${PLAN_SCHEMA}, got ${JSON.stringify(plan.schema)}`)
  }
  for (const field of ['candidateId', 'ecosystemCommit', 'deploymentUnit']) {
    if (typeof plan[field] !== 'string' || plan[field] === '') {
      errors.push(`${field} must be a non-empty string`)
    }
  }
  if (typeof plan.ecosystemCommit === 'string' && !FULL_SHA.test(plan.ecosystemCommit)) {
    errors.push('ecosystemCommit must be a full 40-character commit')
  }
  for (const side of ['coreRelease', 'uiRelease']) {
    const release = plan[side]
    if (!release || typeof release !== 'object') {
      errors.push(`${side} is missing`)
      continue
    }
    if (typeof release.version !== 'string' || release.version === '') {
      errors.push(`${side}.version must be a non-empty string`)
    }
    if (typeof release.commit !== 'string' || !FULL_SHA.test(release.commit)) {
      errors.push(`${side}.commit must be a full 40-character commit`)
    }
  }

  for (const field of ['layoutSha256', 'composeSha256', 'releaseEvidenceSha256']) {
    if (typeof plan[field] !== 'string' || !SHA256.test(plan[field])) {
      errors.push(`${field} must be sha256:<64 hex>`)
    }
  }

  if (!Array.isArray(plan.services) || plan.services.length === 0) {
    errors.push('services must be a non-empty array')
  } else {
    const seen = new Set()
    for (const [index, service] of plan.services.entries()) {
      const at = `services[${index}]`
      if (!service || typeof service !== 'object') {
        errors.push(`${at} is not an object`)
        continue
      }
      if (typeof service.productId !== 'string' || service.productId === '') {
        errors.push(`${at}.productId must be a non-empty string`)
      } else if (seen.has(service.productId)) {
        /*
         * A duplicated product is not harmless: the execution step builds a
         * map keyed by product, and the second entry would silently win.
         */
        errors.push(`${at}.productId ${service.productId} appears more than once`)
      } else {
        seen.add(service.productId)
      }
      if (typeof service.image !== 'string' || !PINNED_IMAGE.test(service.image)) {
        errors.push(`${at}.image must be repository@sha256:<64 hex>; a tag cannot name a rollback target`)
      }
      if (typeof service.platform !== 'string' || !/^[a-z0-9]+\/[a-z0-9]+$/.test(service.platform)) {
        errors.push(`${at}.platform must be os/arch`)
      }
    }
  }

  if (!plan.expectedCurrentImages || typeof plan.expectedCurrentImages !== 'object') {
    errors.push('expectedCurrentImages must be an object')
  } else {
    for (const [product, image] of Object.entries(plan.expectedCurrentImages)) {
      /*
       * Two accepted shapes, and the second exists because the first cannot be
       * checked against a running container.
       *
       * A string is `repository@sha256:<manifest digest>` — the pullable,
       * immutable reference a rollback uses. What a container reports is its
       * *config* digest, and on some daemons that value is the manifest digest
       * while on others it is not, so a string can only be compared to a
       * container by asking the registry what it resolves to.
       *
       * The object form records both, plus the platform, so the comparison is
       * a direct one and the plan says which number means what.
       */
      if (typeof image === 'string') {
        if (!PINNED_IMAGE.test(image)) {
          errors.push(`expectedCurrentImages.${product} must be repository@sha256:<64 hex>`)
        }
        continue
      }

      if (!image || typeof image !== 'object') {
        errors.push(`expectedCurrentImages.${product} must be a reference string or an identity object`)
        continue
      }

      for (const field of ['reference', 'manifestDigest', 'configDigest']) {
        const value = image[field]
        const pattern = field === 'reference' ? PINNED_IMAGE : /^sha256:[0-9a-f]{64}$/
        if (typeof value !== 'string' || !pattern.test(value)) {
          errors.push(
            field === 'reference'
              ? `expectedCurrentImages.${product}.reference must be repository@sha256:<64 hex>`
              : `expectedCurrentImages.${product}.${field} must be sha256:<64 hex>`,
          )
        }
      }
      if (typeof image.platform !== 'string' || !/^[a-z0-9]+\/[a-z0-9]+$/.test(image.platform)) {
        errors.push(`expectedCurrentImages.${product}.platform must be os/arch`)
      }
      if (image.reference !== undefined && image.manifestDigest !== undefined) {
        /* The reference has to name the manifest it claims to pin. */
        if (!String(image.reference).endsWith(`@${image.manifestDigest}`)) {
          errors.push(
            `expectedCurrentImages.${product}.reference does not end with @${String(image.manifestDigest).slice(0, 19)}…`,
          )
        }
      }
    }
  }

  return { errors }
}

export function readApprovedPlan(file, bytes = fs.readFileSync(file)) {
  const plan = JSON.parse(bytes)
  const { errors } = validateApprovedPlan(plan)
  if (errors.length > 0) {
    throw new Error(`approved plan ${file} is invalid: ${errors.join('; ')}`)
  }
  return plan
}

/**
 * Compares a plan against the environment it is about to be executed in.
 *
 * Returns a list of problems. An empty list means the plan describes this
 * release, this topology, and these images.
 */
export function checkPlanAgainst({ plan, pair, layoutSha256, composeSha256 }) {
  const problems = []
  /*
   * The published pair is read as it is stored: `{ core: { version, commit },
   * ui: { … } }`. An earlier version of this function expected flattened
   * `pair.coreCommit` fields, and the negative tests caught it as a
   * `Cannot read properties of undefined (reading 'slice')` — which is what a
   * comparison against `undefined` looks like when it is written as a
   * mismatch message.
   */
  const expected = {
    coreCommit: pair?.core?.commit,
    coreVersion: pair?.core?.version,
    uiCommit: pair?.ui?.commit,
    uiVersion: pair?.ui?.version,
  }
  const short = value => (typeof value === 'string' ? value.slice(0, 8) : '<missing>')

  if (plan.coreRelease.commit !== expected.coreCommit) {
    problems.push(
      `the plan names Core ${short(plan.coreRelease.commit)}, the tree is at ${short(expected.coreCommit)}`,
    )
  }
  if (plan.uiRelease.commit !== expected.uiCommit) {
    problems.push(
      `the plan names UI ${short(plan.uiRelease.commit)}, the tree is at ${short(expected.uiCommit)}`,
    )
  }
  if (plan.coreRelease.version !== expected.coreVersion) {
    problems.push(
      `the plan names Core ${plan.coreRelease.version}, the contract says ${String(expected.coreVersion)}`,
    )
  }
  if (plan.uiRelease.version !== expected.uiVersion) {
    problems.push(
      `the plan names UI ${plan.uiRelease.version}, the contract says ${String(expected.uiVersion)}`,
    )
  }
  if (layoutSha256 && plan.layoutSha256 !== layoutSha256) {
    problems.push(
      `the plan was approved for layout ${plan.layoutSha256}, the file is ${layoutSha256}`,
    )
  }
  if (composeSha256 && plan.composeSha256 !== composeSha256) {
    problems.push(
      `the plan was approved for compose ${plan.composeSha256}, the file is ${composeSha256}`,
    )
  }
  return problems
}

/**
 * The images a plan names, in the shape the transaction's own keys use.
 *
 * `products.json` spells two of them `ai-host` and `ai-workbench`; the
 * transaction addresses them as `aiHost` and `workbench`. The mapping is here
 * because that is where the plan's vocabulary meets the engine's.
 */
export const TRANSACTION_KEYS = {
  playground: 'playground',
  admin: 'admin',
  'ai-host': 'aiHost',
  'ai-workbench': 'workbench',
}

export function planImages(plan) {
  const images = {}
  for (const service of plan.services) {
    const key = TRANSACTION_KEYS[service.productId]
    if (!key) {
      throw new Error(
        `the plan names ${service.productId}, which is not one of ` +
          `${Object.keys(TRANSACTION_KEYS).join(', ')}`,
      )
    }
    images[key] = service.image
  }
  return images
}
