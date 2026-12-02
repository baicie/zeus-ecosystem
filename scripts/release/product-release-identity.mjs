/**
 * What one product's image is, before and after a registry sees it.
 *
 * ## Why this is separate from the delivery evidence
 *
 * The delivery evidence records what a build produced on one machine: an image
 * ID, a platform, a health result. None of that survives a move to another
 * daemon, and a local image ID is not a registry identity. A release candidate
 * needs a smaller document whose fields mean the same thing on every machine:
 * which source produced the image, which lockfile and build arguments were
 * used, which Core/UI pair it contains, and — once published — the manifest and
 * config digests the registry actually stores.
 *
 * ## Why `sourceInputsSha256` hashes git objects
 *
 * A digest over the working tree changes when an untracked test report appears
 * and does not change when the same bytes are checked out elsewhere. The
 * product build inputs are defined as git blobs at a commit, so the digest is
 * reproducible from the commit alone. If git cannot name those blobs the
 * identity is refused rather than written with a null or a synthetic value.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { requiredEvidenceForUnit } from '../deployment/release-evidence.mjs'

export const PRODUCT_RELEASE_IDENTITY_SCHEMA = 'zeus.ecosystem.product-release-identity/v1'
export const RELEASE_CANDIDATE_IDENTITY_SCHEMA = 'zeus.ecosystem.release-candidate-identity/v1'

/*
 * Re-exported because H2 owns the evidence contract in `release-evidence.mjs`,
 * while the candidate document is assembled here. One list, two readers.
 */
export { requiredEvidenceForUnit }

const FULL_SHA = /^[0-9a-f]{40}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const SHA256 = /^sha256:[0-9a-f]{64}$/
const CORE_IDENTITY = /^core@[^\s+]+\+[0-9a-f]{12}$/
const UI_IDENTITY = /^ui@[^\s+]+\+[0-9a-f]{12}$/

/** The compose template each production unit deploys. */
const COMPOSE_TEMPLATES = {
  ai: ['infra/deployment/production/ai/compose.yml'],
  admin: ['infra/deployment/production/admin/compose.yml'],
  playground: [
    'infra/deployment/production/playground/compose.yml',
    'infra/deployment/production/playground/compose.legacy-nginx.yml',
  ],
}

function readJson(file) {
  if (!existsSync(file)) throw new Error(`${file} is missing`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
}

function sha256Text(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function normalizePlatform(platform) {
  if (typeof platform === 'string') {
    const slash = platform.indexOf('/')
    if (slash > 0 && slash < platform.length - 1) {
      return { os: platform.slice(0, slash), arch: platform.slice(slash + 1) }
    }
  }

  if (platform && typeof platform === 'object') {
    const os = platform.os
    const arch = platform.arch
    if (typeof os === 'string' && os !== '' && typeof arch === 'string' && arch !== '') {
      return { os, arch }
    }
  }

  throw new Error('platform must be a non-empty os/arch string or object, for example linux/amd64')
}

function releaseIdentity(side, pair) {
  const entry = pair?.[side]
  const version = entry?.version
  const commit = entry?.commit

  if (typeof version !== 'string' || version === '') {
    throw new Error(`published-pair.json has no ${side}.version; the release identity cannot be named`)
  }
  if (typeof commit !== 'string' || !FULL_SHA.test(commit)) {
    throw new Error(`published-pair.json has no full ${side}.commit; the release identity cannot be named`)
  }

  return `${side}@${version}+${commit.slice(0, 12)}`
}

/**
 * The git blobs that decide one product build, sorted by path.
 *
 * The app directory, its Dockerfile, the pair contract, the lockfile and the
 * root package.json are the inputs named by the release brief. The Dockerfile
 * may live inside the app directory; duplicates are collapsed by path so a
 * file cannot contribute twice.
 */
export function sourceInputBlobs({ root = process.cwd(), productId, sourceCommit, dockerfile }) {
  const top = resolve(root)

  if (typeof productId !== 'string' || productId === '') {
    throw new Error('productId is required to compute sourceInputsSha256')
  }
  if (typeof sourceCommit !== 'string' || !FULL_SHA.test(sourceCommit)) {
    throw new Error('sourceCommit must be a full 40-character commit to compute sourceInputsSha256')
  }

  try {
    git(top, ['cat-file', '-e', `${sourceCommit}^{commit}`])
  } catch {
    throw new Error(`git has no commit ${sourceCommit}; sourceInputsSha256 cannot be computed`)
  }

  const paths = [
    ...new Set([
      `apps/${productId}`,
      dockerfile ?? `apps/${productId}/Dockerfile`,
      'infra/contracts/published-pair.json',
      'pnpm-lock.yaml',
      'package.json',
    ]),
  ]

  const blobs = new Map()
  const missing = []

  for (const path of paths) {
    let output
    try {
      output = git(top, ['ls-tree', '-r', '-z', sourceCommit, '--', path])
    } catch (error) {
      throw new Error(
        `git could not read ${path} at ${sourceCommit}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    const entries = output.split('\0').filter(Boolean)
    if (entries.length === 0) {
      missing.push(path)
      continue
    }

    for (const entry of entries) {
      const match = /^(\d+) ([a-z]+) ([0-9a-f]{40,64})\t(.+)$/.exec(entry)
      if (!match) {
        throw new Error(`git returned an unreadable tree entry for ${path} at ${sourceCommit}`)
      }

      const [, mode, type, object, objectPath] = match
      if (type !== 'blob') {
        throw new Error(`${objectPath} is a ${type}, not a blob; sourceInputsSha256 covers files only`)
      }
      if (blobs.has(objectPath) && blobs.get(objectPath).object !== object) {
        throw new Error(`git returned two different blobs for ${objectPath}`)
      }
      blobs.set(objectPath, { mode, type, object })
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `git has no blobs for ${missing.join(', ')} at ${sourceCommit}; sourceInputsSha256 cannot be computed`,
    )
  }
  if (blobs.size === 0) {
    throw new Error(`git has no blobs for product ${productId} at ${sourceCommit}`)
  }

  return [...blobs.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
}

/** A reproducible digest over the product's git blobs at `sourceCommit`. */
export function sourceInputsSha256(options) {
  const entries = sourceInputBlobs(options)
  const material = entries
    .map(([path, entry]) => `${entry.mode} ${entry.type} ${entry.object}\t${path}`)
    .join('\n')

  return sha256Text(`${material}\n`)
}

/**
 * A deterministic digest over build arguments.
 *
 * Key order is not part of a build: the same values passed in a different
 * object order describe the same image. The empty object has a stable hash
 * rather than a special "none" value so every product has the field.
 */
export function buildArgsSha256(buildArgs = {}) {
  if (buildArgs === null || typeof buildArgs !== 'object' || Array.isArray(buildArgs)) {
    throw new Error('buildArgs must be an object')
  }

  const sorted = Object.keys(buildArgs)
    .sort()
    .map(key => [key, String(buildArgs[key])])

  return sha256Text(JSON.stringify(Object.fromEntries(sorted)))
}

/** Reads one product declaration from the contracts. */
export function readProduct(root, productId) {
  const contract = readJson(join(resolve(root), 'infra/contracts/products.json'))
  const product = (contract.products ?? []).find(entry => entry.productId === productId)

  if (!product) throw new Error(`unknown product ${productId}`)
  return product
}

/**
 * Builds the complete, validated identity for one product.
 *
 * `lockfileDigest` is passed in by the build path because the delivery
 * evidence already records it; callers that only have a tree may omit it and
 * the file is hashed here.
 */
export function buildProductReleaseIdentity(options = {}) {
  const {
    root = process.cwd(),
    productId,
    sourceCommit,
    platform,
    buildArgs = {},
    manifestDigest = null,
    configDigest = null,
    lockfileDigest,
    pair: providedPair,
    products: providedProducts,
  } = options

  const top = resolve(root)
  const declaration = providedProducts ?? readJson(join(top, 'infra/contracts/products.json'))
  const product = (declaration.products ?? []).find(entry => entry.productId === productId)

  if (!product) throw new Error(`unknown product ${productId}`)

  const lockfile = join(top, 'pnpm-lock.yaml')
  if (!existsSync(lockfile)) throw new Error(`${lockfile} is missing`)

  const lockfileSha256 = lockfileDigest ?? createHash('sha256').update(readFileSync(lockfile)).digest('hex')
  if (typeof lockfileSha256 !== 'string' || !SHA256_HEX.test(lockfileSha256)) {
    throw new Error('lockfileSha256 must be 64 hexadecimal characters')
  }

  const pair = providedPair ?? readJson(join(top, 'infra/contracts/published-pair.json'))
  const normalizedPlatform = normalizePlatform(platform)
  const dockerfile = product.dockerfile ?? `apps/${productId}/Dockerfile`

  const identity = {
    schema: PRODUCT_RELEASE_IDENTITY_SCHEMA,
    productId,
    sourceCommit,
    sourceInputsSha256: sourceInputsSha256({
      root: top,
      productId,
      sourceCommit,
      dockerfile,
    }),
    lockfileSha256,
    platform: normalizedPlatform,
    manifestDigest: manifestDigest ?? null,
    configDigest: configDigest ?? null,
    buildArgsSha256: buildArgsSha256(buildArgs),
    coreReleaseIdentity: releaseIdentity('core', pair),
    uiReleaseIdentity: releaseIdentity('ui', pair),
  }

  const validation = validateProductReleaseIdentity(identity)
  if (!validation.ok) {
    throw new Error(`the product release identity is invalid: ${validation.problems.join('; ')}`)
  }

  return identity
}

/** Validates one ProductReleaseIdentity, returning every problem at once. */
export function validateProductReleaseIdentity(identity) {
  const problems = []

  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { ok: false, problems: ['the product release identity is not an object'] }
  }

  if (identity.schema !== PRODUCT_RELEASE_IDENTITY_SCHEMA) {
    problems.push(
      `schema must be ${PRODUCT_RELEASE_IDENTITY_SCHEMA}, got ${JSON.stringify(identity.schema)}`,
    )
  }
  if (typeof identity.productId !== 'string' || identity.productId === '') {
    problems.push('productId must be a non-empty string')
  }
  if (typeof identity.sourceCommit !== 'string' || !FULL_SHA.test(identity.sourceCommit)) {
    problems.push('sourceCommit must be a full 40-character commit')
  }
  if (typeof identity.sourceInputsSha256 !== 'string' || !SHA256.test(identity.sourceInputsSha256)) {
    problems.push('sourceInputsSha256 must be sha256:<64 hex>')
  }
  if (typeof identity.lockfileSha256 !== 'string' || !SHA256_HEX.test(identity.lockfileSha256)) {
    problems.push('lockfileSha256 must be 64 hexadecimal characters')
  }

  if (!identity.platform || typeof identity.platform !== 'object' || Array.isArray(identity.platform)) {
    problems.push('platform must be an object with os and arch')
  } else {
    if (typeof identity.platform.os !== 'string' || identity.platform.os === '') {
      problems.push('platform.os must be a non-empty string')
    }
    if (typeof identity.platform.arch !== 'string' || identity.platform.arch === '') {
      problems.push('platform.arch must be a non-empty string')
    }
  }

  if (identity.manifestDigest !== null && !SHA256.test(identity.manifestDigest)) {
    problems.push('manifestDigest must be null or sha256:<64 hex>')
  }
  if (identity.configDigest !== null && !SHA256.test(identity.configDigest)) {
    problems.push('configDigest must be null or sha256:<64 hex>')
  }
  if (typeof identity.buildArgsSha256 !== 'string' || !SHA256.test(identity.buildArgsSha256)) {
    problems.push('buildArgsSha256 must be sha256:<64 hex>')
  }
  if (typeof identity.coreReleaseIdentity !== 'string' || !CORE_IDENTITY.test(identity.coreReleaseIdentity)) {
    problems.push('coreReleaseIdentity must be core@<version>+<12 hex>')
  }
  if (typeof identity.uiReleaseIdentity !== 'string' || !UI_IDENTITY.test(identity.uiReleaseIdentity)) {
    problems.push('uiReleaseIdentity must be ui@<version>+<12 hex>')
  }

  return { ok: problems.length === 0, problems }
}

/**
 * Which deployment units and products a requested publication covers.
 *
 * A unit's products are a deployment contract: publishing one product of a
 * multi-product unit cannot be called publishing that unit. Products outside
 * every unit — `ai-host` is the reference implementation — are required only
 * when they are requested explicitly.
 */
export function releaseScope(root, requestedProducts) {
  const top = resolve(root)
  const contract = readJson(join(top, 'infra/contracts/products.json'))
  const declared = contract.products ?? []
  const byId = new Map(declared.map(product => [product.productId, product]))

  if (!Array.isArray(requestedProducts) || requestedProducts.length === 0) {
    throw new Error('requestedProducts must be a non-empty array')
  }

  const requested = new Set()
  for (const productId of requestedProducts) {
    if (typeof productId !== 'string' || productId === '') {
      throw new Error('requestedProducts must contain non-empty product ids')
    }
    if (requested.has(productId)) throw new Error(`product ${productId} appears more than once`)
    if (!byId.has(productId)) throw new Error(`unknown product ${productId}`)
    requested.add(productId)
  }

  const deploymentUnits = Object.entries(contract.deploymentUnits ?? {})
    .filter(([, unit]) => (unit.products ?? []).some(productId => requested.has(productId)))
    .map(([unitId]) => unitId)

  const required = new Set()
  for (const unitId of deploymentUnits) {
    for (const productId of contract.deploymentUnits[unitId].products ?? []) {
      required.add(productId)
    }
  }
  for (const productId of requestedProducts) {
    if (byId.get(productId)?.deploymentUnit == null) required.add(productId)
  }

  const requiredProducts = declared
    .map(product => product.productId)
    .filter(productId => required.has(productId))

  return { deploymentUnits, requiredProducts }
}

/**
 * The products one deployment unit publishes.
 *
 * `ai-host` is not a deployment unit — it is a reference product with
 * `deploymentUnit: null` — but the evidence stage accepts it as a release
 * profile, so it is named here instead of being inferred from the absence of a
 * unit entry.
 */
export function productsForDeploymentUnit(root, unitId) {
  if (unitId === 'ai-host') return ['ai-host']

  const contract = readJson(join(resolve(root), 'infra/contracts/products.json'))
  const unit = contract.deploymentUnits?.[unitId]
  if (!unit) {
    throw new Error(
      `unknown deployment unit ${JSON.stringify(unitId)}; ` +
        `known: ${Object.keys(contract.deploymentUnits ?? {}).join(', ')}, ai-host`,
    )
  }
  const products = unit.products ?? []
  if (products.length === 0) {
    throw new Error(`deployment unit ${unitId} declares no products`)
  }
  return [...products]
}

/** The union of several units' requirements, in first-seen order. */
export function requiredEvidenceForUnits(unitIds, options = {}) {
  const merged = []
  const seen = new Set()

  for (const unitId of unitIds) {
    for (const requirement of requiredEvidenceForUnit(unitId, options)) {
      if (seen.has(requirement.id)) continue
      seen.add(requirement.id)
      merged.push(requirement)
    }
  }

  return merged
}

function composeTemplatesForUnit(unitId) {
  const files = COMPOSE_TEMPLATES[unitId]
  if (!files) throw new Error(`no production compose template is known for unit ${unitId}`)
  return [...files]
}

function hashFiles(root, relativePaths) {
  const sorted = [...relativePaths].sort()
  const material = []

  for (const relativePath of sorted) {
    const file = join(root, relativePath)
    if (!existsSync(file)) {
      throw new Error(`${relativePath} is missing; the deployment topology digest cannot be computed`)
    }
    material.push(
      `${relativePath}\n${createHash('sha256').update(readFileSync(file)).digest('hex')}`,
    )
  }

  return sha256Text(`${material.join('\n')}\n`)
}

/**
 * A digest over the production topology and the compose templates it selects.
 *
 * `composeSha256` below keeps each unit's file set addressable; this digest
 * binds the whole selection to the candidate so a topology edit cannot leave
 * an old candidate looking current.
 */
export function topologySha256(root, unitIds = []) {
  const files = ['infra/deployment/production/topology.json']
  for (const unitId of unitIds) files.push(...composeTemplatesForUnit(unitId))
  return hashFiles(resolve(root), files)
}

/** One digest per unit over the compose files that unit deploys. */
export function composeSha256(root, unitIds = []) {
  const result = {}
  for (const unitId of [...unitIds].sort()) {
    result[unitId] = hashFiles(resolve(root), composeTemplatesForUnit(unitId))
  }
  return result
}

/**
 * Builds the explicit candidate document a publication report carries.
 *
 * Every required product must have its own valid identity. A missing identity
 * is a refusal: the report would otherwise name a candidate whose image it
 * cannot describe.
 */
export function buildReleaseCandidateIdentity(options = {}) {
  const {
    root = process.cwd(),
    requestedProducts,
    products = [],
    toolingCommit,
    deploymentUnits: providedUnits,
    requiredProducts: providedRequired,
    topologySha256: providedTopology,
    composeSha256: providedCompose,
    requiredEvidence: providedEvidence,
  } = options

  const top = resolve(root)
  const scope = releaseScope(top, requestedProducts)
  const deploymentUnits = providedUnits ?? scope.deploymentUnits
  const requiredProducts = providedRequired ?? scope.requiredProducts

  if (typeof toolingCommit !== 'string' || !FULL_SHA.test(toolingCommit)) {
    throw new Error('toolingCommit must be a full 40-character commit')
  }
  if (!Array.isArray(products)) throw new Error('products must be an array')

  const problems = []
  const byId = new Map()

  for (const identity of products) {
    const validation = validateProductReleaseIdentity(identity)
    problems.push(...validation.problems)
    if (identity && typeof identity === 'object') {
      const productId = identity.productId
      if (byId.has(productId)) problems.push(`product identity for ${productId} appears more than once`)
      byId.set(productId, identity)
    }
  }

  for (const productId of requiredProducts) {
    if (!byId.has(productId)) problems.push(`missing product identity for ${productId}`)
  }
  for (const productId of byId.keys()) {
    if (!requiredProducts.includes(productId)) {
      problems.push(`product identity for ${productId} is not required by the selected units`)
    }
  }

  if (problems.length > 0) {
    throw new Error(`cannot build the release candidate identity: ${problems.join('; ')}`)
  }

  const candidate = {
    schema: RELEASE_CANDIDATE_IDENTITY_SCHEMA,
    deploymentUnits: [...deploymentUnits],
    requestedProducts: [...requestedProducts],
    requiredProducts: [...requiredProducts],
    products: requiredProducts.map(productId => byId.get(productId)),
    toolingCommit,
    topologySha256: providedTopology ?? topologySha256(top, deploymentUnits),
    composeSha256: providedCompose ?? composeSha256(top, deploymentUnits),
    requiredEvidence: providedEvidence ?? requiredEvidenceForUnits(deploymentUnits, { root: top }),
  }

  const validation = validateReleaseCandidateIdentity(candidate)
  if (!validation.ok) {
    throw new Error(`the release candidate identity is invalid: ${validation.problems.join('; ')}`)
  }

  return candidate
}

/** Validates a release candidate document, returning every problem at once. */
export function validateReleaseCandidateIdentity(identity) {
  const problems = []

  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { ok: false, problems: ['the release candidate identity is not an object'] }
  }
  if (identity.schema !== RELEASE_CANDIDATE_IDENTITY_SCHEMA) {
    problems.push(
      `schema must be ${RELEASE_CANDIDATE_IDENTITY_SCHEMA}, got ${JSON.stringify(identity.schema)}`,
    )
  }
  if (typeof identity.toolingCommit !== 'string' || !FULL_SHA.test(identity.toolingCommit)) {
    problems.push('toolingCommit must be a full 40-character commit')
  }
  if (typeof identity.topologySha256 !== 'string' || !SHA256.test(identity.topologySha256)) {
    problems.push('topologySha256 must be sha256:<64 hex>')
  }

  const stringArray = (value, field, { allowEmpty = false } = {}) => {
    if (!Array.isArray(value)) {
      problems.push(`${field} must be an array`)
      return []
    }
    if (!allowEmpty && value.length === 0) problems.push(`${field} must not be empty`)
    const seen = new Set()
    for (const entry of value) {
      if (typeof entry !== 'string' || entry === '') problems.push(`${field} must contain non-empty strings`)
      if (seen.has(entry)) problems.push(`${field} contains ${entry} more than once`)
      seen.add(entry)
    }
    return value
  }

  const deploymentUnits = stringArray(identity.deploymentUnits, 'deploymentUnits', { allowEmpty: true })
  const requestedProducts = stringArray(identity.requestedProducts, 'requestedProducts')
  const requiredProducts = stringArray(identity.requiredProducts, 'requiredProducts')

  if (!identity.composeSha256 || typeof identity.composeSha256 !== 'object' || Array.isArray(identity.composeSha256)) {
    problems.push('composeSha256 must be an object keyed by deployment unit')
  } else {
    const composeUnits = Object.keys(identity.composeSha256).sort()
    if (composeUnits.join('\0') !== [...deploymentUnits].sort().join('\0')) {
      problems.push('composeSha256 must name exactly the selected deployment units')
    }
    for (const [unitId, digest] of Object.entries(identity.composeSha256)) {
      if (typeof digest !== 'string' || !SHA256.test(digest)) {
        problems.push(`composeSha256.${unitId} must be sha256:<64 hex>`)
      }
    }
  }

  if (!Array.isArray(identity.requiredEvidence)) {
    problems.push('requiredEvidence must be an array')
  } else {
    for (const [index, requirement] of identity.requiredEvidence.entries()) {
      if (!requirement || typeof requirement !== 'object') {
        problems.push(`requiredEvidence[${index}] is not an object`)
        continue
      }
      if (typeof requirement.id !== 'string' || requirement.id === '') {
        problems.push(`requiredEvidence[${index}].id must be a non-empty string`)
      }
      if (typeof requirement.kind !== 'string' || requirement.kind === '') {
        problems.push(`requiredEvidence[${index}].kind must be a non-empty string`)
      }
    }
  }

  if (!Array.isArray(identity.products)) {
    problems.push('products must be an array')
  } else {
    const seen = new Set()
    for (const [index, product] of identity.products.entries()) {
      const validation = validateProductReleaseIdentity(product)
      problems.push(...validation.problems.map(problem => `products[${index}]: ${problem}`))
      if (product && typeof product === 'object') {
        if (seen.has(product.productId)) problems.push(`products contains ${product.productId} more than once`)
        seen.add(product.productId)
      }
    }
    const required = new Set(requiredProducts)
    for (const productId of required) {
      if (!seen.has(productId)) problems.push(`products has no identity for required product ${productId}`)
    }
    for (const productId of seen) {
      if (!required.has(productId)) problems.push(`products has an identity for ${productId}, which is not required`)
    }
  }

  return { ok: problems.length === 0, problems }
}

/**
 * Compares one product identity with the delivery evidence it came from.
 *
 * `configDigest` may be null on a local build. When it is present it is the
 * config blob the image was pushed with; it must be the same image the
 * preflight inspected, not merely another image from the same product.
 */
export function productIdentityProblemsAgainstEvidence(
  identity,
  {
    productId,
    appCommit,
    lockfileSha256,
    platform,
    imageId,
    pair,
  } = {},
) {
  const problems = [...validateProductReleaseIdentity(identity).problems]
  if (!identity || typeof identity !== 'object') return problems

  if (identity.productId !== productId) {
    problems.push(`identity names product ${JSON.stringify(identity.productId)}, expected ${JSON.stringify(productId)}`)
  }
  if (typeof appCommit === 'string' && identity.sourceCommit !== appCommit) {
    problems.push(`identity sourceCommit is ${identity.sourceCommit}, evidence appCommit is ${appCommit}`)
  }
  if (typeof lockfileSha256 === 'string' && identity.lockfileSha256 !== lockfileSha256) {
    problems.push('identity was built against a different lockfile')
  }
  if (typeof platform === 'string') {
    const measured = `${identity.platform?.os}/${identity.platform?.arch}`
    if (measured !== platform) {
      problems.push(`identity platform is ${measured}, preflight measured ${platform}`)
    }
  }
  if (typeof imageId === 'string' && identity.configDigest !== null && identity.configDigest !== imageId) {
    problems.push(`identity configDigest is ${identity.configDigest}, preflight image id is ${imageId}`)
  }
  if (pair?.coreVersion && pair?.coreCommit) {
    const expected = `core@${pair.coreVersion}+${String(pair.coreCommit).slice(0, 12)}`
    if (identity.coreReleaseIdentity !== expected) {
      problems.push(`identity coreReleaseIdentity is ${identity.coreReleaseIdentity}, expected ${expected}`)
    }
  }
  if (pair?.uiVersion && pair?.uiCommit) {
    const expected = `ui@${pair.uiVersion}+${String(pair.uiCommit).slice(0, 12)}`
    if (identity.uiReleaseIdentity !== expected) {
      problems.push(`identity uiReleaseIdentity is ${identity.uiReleaseIdentity}, expected ${expected}`)
    }
  }

  return problems
}

/**
 * Checks that a candidate document and the delivery rows describe one image
 * set. A row's reference is the repository a deployment will pull from; the
 * tag must belong to it, and every digest the row records must be the one the
 * candidate names.
 */
export function candidateReportProblems({ candidateIdentity, entries }) {
  if (!Array.isArray(entries)) return ['the image delivery entries are not an array']

  const products = Array.isArray(candidateIdentity?.products) ? candidateIdentity.products : []
  const problems = []
  const byId = new Map(products.map(product => [product.productId, product]))

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      problems.push('an image delivery entry is not an object')
      continue
    }
    if (!byId.has(entry.product)) {
      problems.push(`the delivery report names ${entry.product}, which the candidate does not`)
      continue
    }

    const identity = byId.get(entry.product)
    if (typeof entry.reference !== 'string' || entry.reference === '') {
      problems.push(`${entry.product} has no image reference`)
    } else if (typeof entry.tag !== 'string' || !entry.tag.startsWith(`${entry.reference}:`)) {
      problems.push(`${entry.product} tag ${JSON.stringify(entry.tag)} does not belong to ${entry.reference}`)
    }
    if (entry.manifestDigest != null && entry.manifestDigest !== identity.manifestDigest) {
      problems.push(
        `${entry.product} manifestDigest ${entry.manifestDigest} disagrees with the candidate ` +
          `${String(identity.manifestDigest)}`,
      )
    }
    if (entry.configDigest != null && entry.configDigest !== identity.configDigest) {
      problems.push(
        `${entry.product} configDigest ${entry.configDigest} disagrees with the candidate ` +
          `${String(identity.configDigest)}`,
      )
    }
  }

  for (const productId of byId.keys()) {
    if (!entries.some(entry => entry?.product === productId)) {
      problems.push(`the delivery report has no entry for ${productId}`)
    }
  }

  return problems
}
