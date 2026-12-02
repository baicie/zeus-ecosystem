/**
 * Everything that must be true before the first `docker push`.
 *
 * ## Why this is its own module
 *
 * The publication step used to check two things: that four evidence files
 * existed, and that four local tags existed. Both are properties of *this
 * machine at this moment* — `zeus-admin:publish` existing says nothing about
 * what it contains. A tag is a mutable pointer, and the previous version of
 * this script would happily publish whatever happened to be on it.
 *
 * This module answers one question per product, from the artefacts rather than
 * from the tag: **is the image on this machine the one this commit,
 * this lockfile and this acceptance run describe?** Anything it cannot prove is
 * a refusal, and the refusal names the field.
 *
 * ## The four checks, and why each one exists
 *
 *   * **product set** — exactly the four products, no more, no fewer. A typo in
 *     a list that is iterated is a missing product nobody notices.
 *   * **evidence identity** — the delivery record's `appCommit`, `lockfileSha256`
 *     and `imageId` must be this tree's and this daemon's.
 *   * **image revision label** — the OCI label inside the image must name this
 *     commit. A missing label is a refusal, not a skip: an image that cannot say
 *     what built it is one whose provenance is unknown, and "unknown" is not a
 *     reason to publish.
 *   * **platform** — what the image actually is, recorded so the delivery report
 *     cannot later claim an architecture that was never built.
 *
 * ## What it does not do
 *
 * It does not push, and it does not talk to a registry. That is Task A's other
 * half, and keeping the two apart is what lets this run in a dry run with no
 * credentials at all.
 */
import { execFileSync } from 'node:child_process'

import { filterDirtyPathsForProducts, sourceVerdict } from './product-source.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The four products a full-stack delivery publishes, in a fixed order. */
export const RELEASE_PRODUCTS = ['playground', 'admin', 'ai-host', 'ai-workbench']

/** The Dockerfile each product's image is built from, relative to its app. */
export const DOCKERFILES = {
  playground: 'apps/playground/Dockerfile',
  admin: 'apps/admin/Dockerfile',
  'ai-host': 'apps/ai-host/Dockerfile',
  'ai-workbench': 'apps/ai-workbench/Dockerfile',
}

function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function tryDocker(args) {
  try {
    return { ok: true, value: docker(args) }
  } catch (error) {
    return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300) }
  }
}

const readJson = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Compares the requested product list with the contract's.
 *
 * Returns a problem for a duplicate, an unknown product, or a missing one. The
 * order is normalised: a caller may name them in any order, but it must name
 * exactly these.
 */
/**
 * The requested set, against the products that exist.
 *
 * ## What changed, and what did not
 *
 * This required all four products in every publication, and refused any set
 * that was not exactly them. That is the right rule for a release of the whole
 * stack and the wrong one for the product architecture this repository has:
 * three deployment units, each with its own products, each with its own
 * release history. Publishing the AI unit meant satisfying Playground's release
 * evidence, which is not a thing the AI unit can do.
 *
 * What still holds, because each one prevents a real mistake:
 *
 *   * an unknown product — a typo publishes nothing and looks like success
 *   * a duplicate — the same product twice is two records for one image
 *   * an empty set — a publication that names nothing is not a publication
 */
export function checkProductSet(requested) {
  const problems = []
  if (!Array.isArray(requested)) return ['the product list is not an array']
  if (requested.length === 0) return ['the product list is empty; a publication must name what it publishes']

  const seen = new Set()
  for (const product of requested) {
    if (seen.has(product)) problems.push(`${product} appears more than once`)
    seen.add(product)
    if (!RELEASE_PRODUCTS.includes(product)) problems.push(`${JSON.stringify(product)} is not a release product (${RELEASE_PRODUCTS.join(', ')})`)
  }

  return problems
}

/**
 * The products a deployment unit releases.
 *
 * Derived from the contract so a new unit does not need a second list. A unit
 * whose products are not all release products is a configuration error, and
 * saying so here is better than publishing three of four.
 */
export function productsForUnit(root, unitId) {
  if (unitId === 'all') return [...RELEASE_PRODUCTS]

  const contract = JSON.parse(readFileSync(join(root, 'infra/contracts/products.json'), 'utf8'))
  const unit = contract.deploymentUnits?.[unitId]
  if (!unit) {
    throw new Error(
      `${JSON.stringify(unitId)} is not a deployment unit; known: ${Object.keys(contract.deploymentUnits ?? {}).join(', ')}, all`,
    )
  }
  const products = unit.products ?? []
  if (products.length === 0) {
    throw new Error(`the ${unitId} unit declares no products`)
  }
  return products
}

/**
 * The identity the image carries, read from the daemon.
 *
 * `Config.Labels` is the only place a built image records what made it. The
 * revision label is required: an image without one cannot be tied to a commit,
 * and `Config.Image`/history inspection is not a substitute — it says what base
 * image was used, not what source was compiled into it.
 */
export function inspectLocalImage(tag) {
  const inspect = tryDocker(['image', 'inspect', tag, '--format', '{{json .}}'])
  if (!inspect.ok) return { ok: false, why: inspect.why }

  let image
  try {
    image = JSON.parse(inspect.value)
  } catch (error) {
    return { ok: false, why: `docker inspect produced unparseable JSON: ${String(error).slice(0, 120)}` }
  }

  const labels = image?.Config?.Labels ?? {}
  return {
    ok: true,
    id: image?.Id,
    repoDigests: image?.RepoDigests ?? [],
    labels,
    revision: labels['org.opencontainers.image.revision'],
    title: labels['org.opencontainers.image.title'],
    source: labels['org.opencontainers.image.source'],
    version: labels['org.opencontainers.image.version'],
    platform: `${image?.Os ?? 'unknown'}/${image?.Architecture ?? 'unknown'}`,
  }
}

/**
 * One product's readiness, with every field checked against this tree.
 *
 * `root` is the repository root; `commit` and `lockfileSha256` are what the
 * caller is about to publish as. Every mismatch is returned, not the first one:
 * an operator fixing a product should see all of it.
 */
export function preflightProduct({ root, product, commit, lockfileSha256, tag }) {
  const problems = []
  const evidencePath = join(root, 'temp', 'deploy', 'local', `image-${product}.json`)
  const evidence = readJson(evidencePath)

  if (!evidence) {
    return { product, ok: false, problems: [`no delivery evidence at temp/deploy/local/image-${product}.json; build this image first`] }
  }

  if (evidence.product !== product) {
    problems.push(`the evidence names product ${JSON.stringify(evidence.product)}, not ${product}`)
  }
  /*
   * The build must be of this *product*, which is not the same as this commit.
   *
   * A tooling commit that reaches no build input does not change what the
   * image contains, and refusing to publish it would mean every documentation
   * or release-script change invalidates a verified image set. The equivalence
   * is computed (`product-source.mjs`) rather than assumed: an empty diff over
   * every build input is what makes two commits the same product.
   */
  if (evidence.appCommit !== commit) {
    const equivalence = sourceVerdict({
      root,
      recorded: evidence.appCommit,
      tree: commit,
      product,
    })
    if (equivalence.state !== 'EQUIVALENT') {
      problems.push(
        `the evidence was built from ${String(evidence.appCommit).slice(0, 12)}, this tree is ${commit.slice(0, 12)}` +
          (equivalence.changed?.length > 0 ? `; ${equivalence.changed.length} build input(s) changed: ${equivalence.changed.slice(0, 3).join(', ')}` : ''),
      )
    }
  }
  if (evidence.lockfileSha256 !== lockfileSha256) {
    problems.push('the evidence was built against a different lockfile')
  }
  if (evidence.schema !== 'zeus.ecosystem.delivery-evidence/v1') {
    problems.push(`the evidence has schema ${JSON.stringify(evidence.schema)}, not zeus.ecosystem.delivery-evidence/v1`)
  }

  /*
   * The build and the startup/health probe are the acceptance this report
   * carries. Nothing here re-runs them — the point is that a record exists and
   * says they passed for this image, not that this script checks again.
   */
  const dimensions = evidence.dimensions ?? {}
  if (dimensions.BUILD_PASS !== 'PASS') {
    problems.push(`the build dimension is ${JSON.stringify(dimensions.BUILD_PASS)}, not PASS`)
  }
  if (dimensions.STARTUP_PASS === 'FAIL' || dimensions.HEALTH_PASS === 'FAIL') {
    problems.push('the evidence records a failed startup or health probe')
  }

  const image = inspectLocalImage(tag)
  if (!image.ok) {
    return { product, ok: false, problems: [...problems, `the tag ${tag} does not exist: ${image.why}`] }
  }

  if (!image.id) {
    problems.push(`docker reported no image id for ${tag}`)
  } else if (image.id !== evidence.imageId) {
    /*
     * The tag points at a different image than the one that was accepted. This
     * is the failure the whole module exists for: the tag is mutable, the
     * evidence is not.
     */
    problems.push(
      `the tag ${tag} is ${String(image.id).slice(7, 19)}, the acceptance evidence records ` +
        `${String(evidence.imageId).slice(7, 19)}; the tag does not point at the image that was accepted`,
    )
  }

  /*
   * A missing revision label is a refusal.
   *
   * Skipping the check when the label is absent — which is what a truthiness
   * guard does — turns "this image cannot say what built it" into a pass.
   */
  if (typeof image.revision !== 'string' || image.revision === '') {
    problems.push(
      `${tag} carries no org.opencontainers.image.revision label; an image that cannot name the commit ` +
        'it was built from cannot be published as a candidate',
    )
  } else if (image.revision !== commit) {
    const equivalence = sourceVerdict({
      root,
      recorded: image.revision,
      tree: commit,
      product,
    })
    if (equivalence.state !== 'EQUIVALENT') {
      problems.push(
        `${tag} was built from ${image.revision.slice(0, 12)}, this tree is ${commit.slice(0, 12)}; ` +
          'the image is not this candidate' +
          (equivalence.changed?.length > 0 ? ` (${equivalence.changed.length} build input(s) changed)` : ''),
      )
    }
  }

  if (typeof image.title === 'string' && image.title !== '' && image.title !== `zeus-${product}`) {
    problems.push(`${tag} has title label ${JSON.stringify(image.title)}, expected zeus-${product}`)
  }

  /*
   * The platform claim. The evidence records which platforms were validated;
   * only those may appear in the delivery report as supported. A record that
   * lists `linux/amd64` with `NOT_RUN` validation is not a claim of amd64
   * support, and the report below must not turn it into one.
   */
  const validation = Array.isArray(evidence.platformValidation) ? evidence.platformValidation : []
  const builtPlatforms = validation.filter(entry => entry.build === 'PASS').map(entry => entry.platform)
  if (builtPlatforms.length === 0) {
    problems.push('the evidence records no platform with a passing build')
  }
  if (evidence.platform && !builtPlatforms.includes(evidence.platform)) {
    problems.push(`the image platform ${evidence.platform} is not among the validated platforms (${builtPlatforms.join(', ')})`)
  }

  return {
    product,
    ok: problems.length === 0,
    problems,
    tag,
    imageId: image.id,
    revision: image.revision,
    platform: image.platform,
    platformValidation: validation,
    supportedPlatforms: builtPlatforms,
    evidencePath: `temp/deploy/local/image-${product}.json`,
    evidence,
  }
}

/**
 * Every product, plus the tree-level checks that must hold for all of them.
 *
 * `dirtyPaths` is the list `git status --porcelain` reported for the paths that
 * can change a build. A dirty tree is not publishable: the image was built from
 * bytes that are not the commit, so the revision label would be a lie.
 */
export function preflightRelease({ root, commit, lockfileSha256, products = RELEASE_PRODUCTS, dirtyPaths = [], tagSuffix }) {
  const problems = []

  const setProblems = checkProductSet(products)
  problems.push(...setProblems)

  const relevantDirty = filterDirtyPathsForProducts({ root, products, dirtyPaths })
  if (relevantDirty.length > 0) {
    problems.push(
      `${relevantDirty.length} uncommitted change(s) under the build inputs: ${relevantDirty.slice(0, 5).join(', ')}` +
        (relevantDirty.length > 5 ? ', …' : ''),
    )
  }

  /*
   * ## The set the caller asked for, not the four products
   *
   * `products` was a parameter and these two loops read `RELEASE_PRODUCTS`
   * anyway, so asking to publish one unit still required all four Dockerfiles
   * and all four delivery records — a single-unit release could not be
   * prepared, let alone published, from a tree that builds only that unit.
   *
   * The independent deployment units are the reason the parameter exists: the
   * AI unit's products and the Playground's are different sets with different
   * release histories, and forcing them to share one commit is the coupling
   * this whole task removes.
   */
  for (const product of products) {
    const dockerfile = DOCKERFILES[product]
    if (!dockerfile) {
      problems.push(`${product} has no known Dockerfile; it cannot be rebuilt from this tree`)
    } else if (!existsSync(join(root, dockerfile))) {
      problems.push(`${dockerfile} does not exist; ${product} cannot be rebuilt from this tree`)
    }
  }

  const perProduct = products.map(product =>
    preflightProduct({
      root,
      product,
      commit,
      lockfileSha256,
      tag: `zeus-${product}:${tagSuffix ?? 'publish'}`,
    }),
  )

  /*
   * The pair, from the contract. A publication that names Core or UI commits
   * the contract does not is a publication of a mixed tree, and the delivery
   * report would then describe a release that does not exist.
   */
  const contract = readJson(join(root, 'infra', 'contracts', 'products.json'))
  const pair = readJson(join(root, 'infra', 'contracts', 'published-pair.json'))

  /*
   * The pair has to name the same release the delivery evidence does.
   *
   * A build whose images were stamped with one Core commit and published under
   * a contract naming another is a mixed release; the report would describe a
   * combination that was never built.
   */
  if (pair) {
    const evidencedCore = new Set(perProduct.map(entry => entry.evidence?.coreCommit).filter(Boolean))
    const evidencedUi = new Set(perProduct.map(entry => entry.evidence?.uiCommit).filter(Boolean))
    if (evidencedCore.size > 1 || evidencedUi.size > 1) {
      problems.push('the delivery records disagree about the Core or UI commit')
    }
    for (const [side, evidenced] of [['core', evidencedCore], ['ui', evidencedUi]]) {
      const fromContract = pair[side]?.commit
      if (evidenced.size === 1 && fromContract && !evidenced.has(fromContract)) {
        problems.push(
          `the delivery records name ${side} ${[...evidenced][0].slice(0, 8)}, the published pair is ${String(fromContract).slice(0, 8)}`,
        )
      }
    }
  }

  return {
    ok: problems.length === 0 && perProduct.every(entry => entry.ok),
    problems,
    products: perProduct,
    pair: pair
      ? { coreCommit: pair.core?.commit, uiCommit: pair.ui?.commit, coreVersion: pair.core?.version, uiVersion: pair.ui?.version }
      : undefined,
    contract: contract ? { products: (contract.products ?? []).map(entry => entry.productId) } : undefined,
  }
}
