/**
 * The publication itself: preflight, then one product at a time, resumably.
 *
 * ## What changed and why
 *
 * The shell version had three defects, all of which only show up on the first
 * real publication — which is exactly the one nobody can rehearse against GHCR
 * without authorization:
 *
 *   1. **No `ABSENT`.** `docker manifest inspect` failing was reported as
 *      `UNKNOWN`, so a tag that simply does not exist yet was refused. Every new
 *      candidate tag is absent by definition, so the script could never publish
 *      anything for the first time.
 *   2. **The digest was a hash of formatted JSON.** The registry's digest is the
 *      one it computed over the stored bytes; `shasum` over a re-indented copy
 *      agrees only by luck.
 *   3. **The dry run returned before asking the registry.** So the one thing a
 *      dry run exists to discover — "will the first push collide with something"
 *      — was the one thing it could not report.
 *
 * The shell script remains the documented entry point and does nothing but run
 * this file; the logic lives here because it is JSON, HTTP and state, and
 * assembling that with `printf` was the source of the third defect above.
 *
 * ## Resumability
 *
 * A publication is four independent pushes. If the fourth fails, the first
 * three are published and their digests are real; re-running must read what the
 * registry says and continue, not republish. The report is written after every
 * product, atomically, so a kill in the middle leaves a true statement about
 * what happened rather than nothing.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { RELEASE_PRODUCTS, preflightRelease, productsForUnit } from './publish-preflight.mjs'
import {
  buildArgsSha256,
  buildReleaseCandidateIdentity,
  candidateReportProblems,
  productIdentityProblemsAgainstEvidence,
  sourceInputsSha256,
} from './product-release-identity.mjs'
import {
  archiveConfig,
  archiveRepository,
  primaryConfig,
  primaryRepository,
  registryStatus,
} from './registry-config.mjs'
import { registryTagState } from './registry-tag-state.mjs'
import { verifyPublishedArtifact } from './verify-artifact.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const REPORT = join(root, 'temp/release/image-delivery.json')
const DRY_RUN_REPORT = join(root, 'temp/release/image-delivery.dry-run.json')

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function tryDocker(args) {
  try {
    return { ok: true, value: docker(args) }
  } catch (error) {
    return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300) }
  }
}

/**
 * Writes the report by rename.
 *
 * A half-written JSON file is not a report, and the next run would read it as
 * one. `rename` within a directory is atomic on every filesystem this runs on.
 */
function writeReport(report, path = REPORT) {
  const body = `${JSON.stringify(report, null, 2)}\n`
  const temporary = `${path}.${process.pid}.partial`
  writeFileSync(temporary, body)
  renameSync(temporary, path)
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * The product identities a publication may claim.
 *
 * Each one is read from the delivery evidence preflight already accepted. A
 * missing or inconsistent identity refuses the publication before a report is
 * written: the report would otherwise name a candidate whose image it cannot
 * describe.
 */
export function collectProductIdentities({ root = process.cwd(), preflight, products, lockfileSha256 }) {
  const identities = new Map()
  const problems = []

  for (const productId of products) {
    const accepted = preflight.products.find(entry => entry.product === productId)
    if (!accepted) {
      problems.push(`preflight produced no entry for ${productId}`)
      continue
    }

    const identity = accepted.evidence?.productReleaseIdentity
    if (!identity) {
      problems.push(`the delivery evidence for ${productId} carries no productReleaseIdentity`)
      continue
    }

    problems.push(
      ...productIdentityProblemsAgainstEvidence(identity, {
        productId,
        appCommit: accepted.evidence?.appCommit,
        lockfileSha256,
        platform: accepted.platform,
        imageId: accepted.imageId,
        pair: preflight.pair,
      }).map(problem => `${productId}: ${problem}`),
    )

    /*
     * The two content digests are recomputed here.
     *
     * Validation can only say a digest is well formed. A zero-filled digest is
     * well formed, and so is a digest for another tree. The digest is a claim
     * about the evidence's own source commit and build arguments, so the
     * consumer computes the same values from those inputs and compares.
     */
    try {
      const expectedSourceInputs = sourceInputsSha256({
        root,
        productId,
        sourceCommit: identity.sourceCommit,
      })
      if (identity.sourceInputsSha256 !== expectedSourceInputs) {
        problems.push(`${productId}: identity sourceInputsSha256 does not match the evidence's source commit`)
      }
    } catch (error) {
      problems.push(
        `${productId}: identity sourceInputsSha256 cannot be recomputed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    const expectedBuildArgs = buildArgsSha256(accepted.evidence?.buildArgs ?? {})
    if (identity.buildArgsSha256 !== expectedBuildArgs) {
      problems.push(`${productId}: identity buildArgsSha256 does not match the evidence's buildArgs`)
    }

    identities.set(productId, identity)
  }

  if (problems.length > 0) throw new Error(problems.join('; '))
  return identities
}

/**
 * Attaches the digests the delivery rows actually recorded.
 *
 * A local build has no manifest digest, so the product identity starts with
 * null. Once a row is written — a dry-run reuse or a real push/reuse — the
 * identity takes that row's digest. If two targets disagree, or the evidence
 * already named a different digest, the candidate is not one image and is
 * refused.
 */
export function identityWithReportEntries(identity, entries) {
  const problems = []
  const manifests = [...new Set(entries.map(entry => entry?.manifestDigest).filter(value => value != null))]
  const configs = [...new Set(entries.map(entry => entry?.configDigest).filter(value => value != null))]

  if (manifests.length > 1) problems.push('the delivery targets disagree about the manifest digest')
  if (configs.length > 1) problems.push('the delivery targets disagree about the config digest')
  if (identity.manifestDigest != null && manifests[0] != null && identity.manifestDigest !== manifests[0]) {
    problems.push(`the evidence manifestDigest ${identity.manifestDigest} disagrees with the delivery ${manifests[0]}`)
  }
  if (identity.configDigest != null && configs[0] != null && identity.configDigest !== configs[0]) {
    problems.push(`the evidence configDigest ${identity.configDigest} disagrees with the delivery ${configs[0]}`)
  }
  if (problems.length > 0) throw new Error(problems.join('; '))

  return {
    ...identity,
    manifestDigest: manifests[0] ?? identity.manifestDigest ?? null,
    configDigest: configs[0] ?? identity.configDigest ?? null,
  }
}

function candidateForReport({ commit, publishProducts, identities }) {
  return buildReleaseCandidateIdentity({
    root,
    requestedProducts: publishProducts,
    products: publishProducts.map(productId => identities.get(productId)).filter(Boolean),
    toolingCommit: commit,
  })
}

/**
 * The registries a release is published to.
 *
 * `targets` is what the plan iterates: the primary always (a release that did
 * not reach it did not ship), the archive when it is enabled. A product is
 * published per target, so "pushed" means every configured target holds it.
 *
 * See `registry-config.mjs` for why the primary is the one deployments use and
 * the archive is optional.
 */
function releaseTargets(environment = process.env) {
  const status = registryStatus(environment)
  const primary = primaryConfig(environment)
  const archive = archiveConfig(environment)

  const targets = []
  if (primary && !primary.invalid) {
    targets.push({ name: 'primary', repository: product => primaryRepository(product, primary) })
  }
  if (archive && !archive.invalid) {
    targets.push({ name: 'archive', repository: product => archiveRepository(product, archive) })
  }
  return { targets, registries: status }
}

/**
 * What to do with one product, decided from the registry's own answer.
 *
 *   ABSENT     → push it
 *   PRESENT, same config digest as the local image → reuse, no push
 *   PRESENT, different → refuse (a published tag is not ours to rewrite)
 *   UNKNOWN    → refuse (the state is not known, and guessing is destructive)
 */
async function planProduct({ product, tagSuffix, target }) {
  const tag = `${target.repository(product)}:${tagSuffix}`
  const localTag = `zeus-${product}:publish`

  const state = await registryTagState(tag)

  if (state.status === 'UNKNOWN') {
    return { product, target: target.name, repository: target.repository(product), tag, localTag, state, action: 'REFUSE', why: state.reason }
  }

  if (state.status === 'ABSENT') {
    return { product, target: target.name, repository: target.repository(product), tag, localTag, state, action: 'PUSH' }
  }

  /*
   * Present. Whether that is a reuse or a conflict is decided by the config
   * digest: the config is the image's immutable content, and a re-push of the
   * same build produces the same one. Comparing tags would prove nothing —
   * the tag is what we are asking about.
   */
  const remoteConfig = await remoteConfigDigest(tag).catch(error => ({ ok: false, why: String(error?.message ?? error) }))
  const localConfig = tryDocker(['image', 'inspect', localTag, '--format', '{{.Id}}'])

  const base = { product, target: target.name, repository: target.repository(product), tag, localTag, state }

  if (!remoteConfig.ok) {
    return {
      ...base,
      action: 'REFUSE',
      why: `the tag exists but its config digest could not be read (${remoteConfig.why}); refusing to guess whether it is the same build`,
    }
  }
  if (!localConfig.ok) {
    return { ...base, action: 'REFUSE', why: `the local tag ${localTag} does not exist` }
  }

  /*
   * The registry's side of the comparison, from the same document.
   *
   * `remoteConfigDigest` already parsed the manifest list, which carries the
   * platform per entry. The revision label is not in it, so the image is pulled
   * by *manifest* digest — not the config digest, which is a different document
   * and not addressable by this path.
   */
  const remoteIdentity = await remoteImageIdentity(base.repository, tag, remoteConfig.platform)
  if (!remoteIdentity.ok) {
    return {
      ...base,
      action: 'REFUSE',
      why: `the tag exists but its labels could not be read (${remoteIdentity.why}); refusing to guess whether it is the same build`,
    }
  }

  const localIdentity = localImageIdentity(localTag)
  const verdict = classifyPresentTag({
    tag,
    remoteIdentity,
    localIdentity,
    remoteConfigDigest: remoteConfig.digest,
    localConfigDigest: localConfig.value,
  })

  return {
    ...base,
    ...verdict,
    remoteConfigDigest: remoteConfig.digest,
    localConfigDigest: localConfig.value,
  }
}

/**
 * Whether a present tag is the same build the local image holds.
 *
 * Revision and platform say "this tag names the same source and
 * architecture"; they do not say "these bytes". A rebuild of the same sources
 * produces a different config digest because the config carries `created`.
 * `verify-artifact.mjs` compares the config digest after pulling, so a REUSE
 * that skipped it could report success in a dry run and fail after publishing.
 * The dry run therefore compares the registry's actual config digest, and a
 * rebuild of an already-published tag is refused rather than reused.
 */
export function classifyPresentTag({
  tag,
  remoteIdentity,
  localIdentity,
  remoteConfigDigest,
  localConfigDigest,
}) {
  const sameRevision =
    typeof remoteIdentity?.revision === 'string' && remoteIdentity.revision === localIdentity?.revision
  const samePlatform = remoteIdentity?.platform === localIdentity?.platform

  if (!sameRevision || !samePlatform) {
    return {
      action: 'REFUSE',
      why:
        `the registry already has ${tag} for revision ${String(remoteIdentity?.revision).slice(0, 12)} ` +
        `(${remoteIdentity?.platform}), the local build is ${String(localIdentity?.revision).slice(0, 12)} ` +
        `(${localIdentity?.platform}); a published tag is not overwritten`,
    }
  }

  if (remoteConfigDigest !== localConfigDigest) {
    return {
      action: 'REFUSE',
      why:
        `the registry already has ${tag} for revision ${String(remoteIdentity.revision).slice(0, 12)} ` +
        `(${remoteIdentity.platform}), but its config digest is ${String(remoteConfigDigest).slice(7, 19)} ` +
        `and the local build is ${String(localConfigDigest).slice(7, 19)}; a rebuild is a different artifact and ` +
        'a published tag is not overwritten',
    }
  }

  return {
    action: 'REUSE',
    why:
      `the registry already holds this build (revision ${String(remoteIdentity.revision).slice(0, 12)}, ` +
      `${remoteIdentity.platform}, config ${String(remoteConfigDigest).slice(7, 19)})`,
  }
}


/**
 * The revision and platform of an image a registry holds.
 *
 * Read by pulling the manifest digest the registry named and inspecting what
 * arrived — the same operation `verify-artifact.mjs` performs, and for the same
 * reason: the labels are the identity, and only the bytes can be asked.
 */
function remoteImageIdentity(repository, tag, platform) {
  /*
   * Pulled by tag *and platform*.
   *
   * The tag is what was asked about, and the platform narrows the manifest list
   * to the entry this product is published as — an index holds the image, its
   * attestation, and possibly several architectures. Pulling by the config
   * digest would not work at all: a config blob is not a manifest and the
   * registry answers HEAD for it with an error, which reads as "the labels could
   * not be read" for an image that is perfectly fine.
   */
  const platformArgs = typeof platform === 'string' && platform !== '' ? ['--platform', platform] : []
  const pulled = tryDocker(['pull', ...platformArgs, tag])
  if (!pulled.ok) return { ok: false, why: pulled.why }

  const inspectTag = platform ? `${tag}` : tag
  const inspected = tryDocker(['image', 'inspect', inspectTag, '--format', '{{json .}}'])
  if (!inspected.ok) return { ok: false, why: inspected.why }

  let image
  try {
    image = JSON.parse(inspected.value)
  } catch (error) {
    return { ok: false, why: `the pulled image could not be read: ${String(error?.message ?? error)}` }
  }

  return {
    ok: true,
    revision: image?.Config?.Labels?.['org.opencontainers.image.revision'],
    platform: `${image?.Os ?? 'unknown'}/${image?.Architecture ?? 'unknown'}`,
  }
}

/** The same two values on the local image the plan would push. */
function localImageIdentity(localTag) {
  const inspected = tryDocker(['image', 'inspect', localTag, '--format', '{{json .}}'])
  if (!inspected.ok) return { revision: undefined, platform: 'unknown/unknown' }

  const image = JSON.parse(inspected.value)
  return {
    revision: image?.Config?.Labels?.['org.opencontainers.image.revision'],
    platform: `${image?.Os ?? 'unknown'}/${image?.Architecture ?? 'unknown'}`,
  }
}

/**
 * The config digest behind a registry manifest, read through the daemon.
 *
 * `docker manifest inspect --verbose` prints the platform manifests, and for a
 * single-platform image the config is in the manifest the registry served. The
 * daemon is used rather than the HTTP client so the registry's own digest — not
 * a reconstructed one — is what comes back.
 */
async function remoteConfigDigest(tag) {
  const result = tryDocker(['manifest', 'inspect', '--verbose', tag])
  if (!result.ok) throw new Error(result.why)

  const parsed = JSON.parse(result.value)
  const entries = Array.isArray(parsed) ? parsed : [parsed]

  for (const entry of entries) {
    /*
     * The config digest is `OCIManifest.config.digest` — not `Descriptor.digest`.
     *
     * `Descriptor.digest` is the *manifest* digest: a hash of the document that
     * names the config and the layers. Comparing it to a local image ID (the
     * config digest) never matches, and the mismatch reads as "the registry
     * already has a different build", which is what made a re-publish of the
     * same images refuse with two hex strings a reader cannot tell apart.
     *
     * A build with provenance attestations pushes an index rather than a bare
     * manifest, so what `--verbose` returns per entry is the platform manifest.
     * Its `config.digest` is the value a local `docker image inspect --format
     * '{{.Id}}'` reports, which is what the comparison is about.
     */
    const config = entry?.OCIManifest?.config?.digest ?? entry?.SchemaV2Manifest?.config?.digest
    if (typeof config === 'string' && /^sha256:[0-9a-f]{64}$/.test(config)) {
      /*
       * Skip the attestation entry: buildkit pushes it as a second manifest
       * whose config is not an image, and its presence would make the answer
       * depend on the order the registry lists them.
       */
      if (entry?.Descriptor?.platform?.architecture === 'unknown') continue
      return {
        ok: true,
        digest: config,
        platform: `${entry.Descriptor.platform.os}/${entry.Descriptor.platform.architecture}`,
      }
    }
  }
  return { ok: false, why: 'the manifest carries no config digest' }
}

/**
 * Pushes one image and reads back the registry's manifest digest.
 *
 * `docker push` succeeds for an unchanged manifest with `Layer already exists`;
 * what matters afterwards is the `RepoDigest`, which is the registry's answer.
 * The digest is then pulled back by digest, because a push that only half-landed
 * still prints success.
 */
export function pushProduct({ product, tag, repository, platform }) {
  const localTag = `zeus-${product}:publish`

  const tagged = tryDocker(['tag', localTag, tag])
  if (!tagged.ok) return { ok: false, why: `docker tag failed: ${tagged.why}` }

  const push = tryDocker(['push', tag])
  if (!push.ok) return { ok: false, why: `docker push failed: ${push.why}` }

  const inspect = tryDocker(['image', 'inspect', tag, '--format', '{{index .RepoDigests 0}}'])
  if (!inspect.ok || !inspect.value.includes('@sha256:')) {
    return { ok: false, why: 'the daemon recorded no RepoDigest after the push' }
  }

  /*
   * The repository comes from the plan, not from the pushed tag.
   *
   * `RepoDigests` can carry several entries once an image is tagged for more
   * than one registry, so reading the repository back out of the first one
   * would verify whichever registry the daemon happened to list — which is not
   * necessarily the one this product is being published to.
   */
  const digest = inspect.value.slice(inspect.value.indexOf('@') + 1)

  /*
   * The pull-back asks for the platform this release is about.
   *
   * A bare `docker pull` resolves for the host running it, so publishing amd64
   * from an arm64 machine reported `no matching manifest for linux/arm64/v8`
   * after a push that had succeeded — the image was there, and what was asked
   * for was an architecture it does not have.
   */
  const platformArgs = typeof platform === 'string' && platform !== '' ? ['--platform', platform] : []
  const pulled = tryDocker(['pull', ...platformArgs, `${repository}@${digest}`])
  if (!pulled.ok) {
    return { ok: false, why: `pushed, but ${repository}@${digest} cannot be pulled back: ${pulled.why}`, digest }
  }

  const config = tryDocker(['image', 'inspect', `${repository}@${digest}`, '--format', '{{.Id}}'])
  return { ok: true, digest, configDigest: config.ok ? config.value : undefined }
}

/**
 * The products a command line names.
 *
 * `--all` used to be an unparsed flag: it did nothing, the default happened to
 * be the full set, and combining it with `--unit` silently ignored it.
 * `productsForUnit` advertised `all` as a unit but refused it. Both spellings
 * now mean the full release set, and a contradictory command is refused
 * instead of resolved by argument order.
 */
export function resolvePublicationSelection({ args, root }) {
  const value = flag => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }
  const all = args.includes('--all')
  const hasUnit = args.includes('--unit')
  const unit = value('--unit')
  const hasProducts = args.includes('--products')
  const explicit = hasProducts ? value('--products') : undefined

  if (all && (hasUnit || hasProducts)) {
    throw new Error('--all cannot be combined with --unit or --products')
  }
  if (hasUnit && hasProducts) {
    throw new Error('--unit and --products name the same thing; pass one')
  }
  if (hasUnit && (unit === undefined || unit.startsWith('--'))) {
    throw new Error('--unit needs a deployment unit name')
  }
  if (hasProducts && (explicit === undefined || explicit.startsWith('--'))) {
    throw new Error('--products needs a comma-separated product list')
  }

  if (all) return [...RELEASE_PRODUCTS]
  if (hasUnit) return productsForUnit(root, unit)
  if (hasProducts) return explicit.split(',').map(name => name.trim()).filter(Boolean)
  return [...RELEASE_PRODUCTS]
}

async function main() {
  const args = process.argv.slice(2)
  const value = flag => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }
  const confirm = value('--confirm')
  const dryRun = args.includes('--dry-run')

  /*
   * ## The publication names its own set
   *
   * These products are released by deployment unit, and the units have
   * independent release histories: the AI unit's products are not the
   * Playground's, and neither is published on the other's schedule.
   *
   * `--unit ai` publishes what that unit runs; `--all` publishes every product
   * the contract declares; a product list names them explicitly. The set is
   * resolved once and used everywhere below — the preflight, the registry
   * plan, the report and the final count all read it, so a publication cannot
   * cover one set and report another.
   */
  let publishProducts
  try {
    publishProducts = resolvePublicationSelection({ args, root })
  } catch (error) {
    console.error(`REFUSED: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (!confirm) {
    console.error('REFUSED: publishing needs --confirm <candidate-sha>: a push is a publication, not a build step')
    return 2
  }

  const commit = git('rev-parse', 'HEAD')
  /*
   * A prefix is enough, in either direction.
   *
   * `git rev-parse HEAD` is 40 characters; the tag and every report use the
   * first 12. Requiring the full hash made `--confirm 9627001e` — the form the
   * tag itself carries, and the form a person copies from `git log --oneline` —
   * fail with "does not name this tree". Accepting a prefix that names this
   * commit is not a loosened check: it still refuses anything that is not this
   * tree, which is the property the flag exists for.
   */
  const namesThisTree =
    confirm.length >= 7 && (commit.startsWith(confirm) || confirm.startsWith(commit))
  if (!namesThisTree) {
    console.error(`REFUSED: --confirm ${confirm} does not name this tree (${commit})`)
    return 2
  }

  const lockfileSha256 = sha256File(join(root, 'pnpm-lock.yaml'))
  const dirty = git(
    'status',
    '--porcelain',
    '--',
    'apps',
    'packages',
    'infra',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'package.json',
    '.npmrc',
  )
    .split('\n')
    .filter(Boolean)

  console.log(`source commit: ${commit}`)
  console.log(`lockfile:      ${lockfileSha256.slice(0, 16)}…`)
  console.log(`dry run:       ${dryRun}`)
  console.log('')

  /* ---- 1. every product, before any of them is pushed ------------------- */
  const preflight = preflightRelease({
    root,
    commit,
    lockfileSha256,
    products: publishProducts,
    dirtyPaths: dirty,
  })

  if (!preflight.ok) {
    console.error('REFUSED: the release is not publishable')
    for (const problem of preflight.problems) console.error(`  tree: ${problem}`)
    for (const entry of preflight.products) {
      for (const problem of entry.problems) console.error(`  ${entry.product}: ${problem}`)
    }
    return 2
  }

  console.log(
    `preflight: ${publishProducts.length} product(s) match this commit, lockfile and acceptance evidence`,
  )

  /*
   * The candidate cannot be assembled from a plan alone: each product's
   * source identity comes from the delivery evidence preflight just accepted.
   * Refusing here keeps a report from being written about images whose
   * identity the build never recorded.
   */
  let productIdentities
  try {
    productIdentities = collectProductIdentities({
      preflight,
      products: publishProducts,
      lockfileSha256,
    })
  } catch (error) {
    console.error(`REFUSED: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  /* ---- 2. what the registry says, for every product, before pushing any -- */
  /*
   * Every product on every configured target, before the first push.
   *
   * Every target is planned the same way: a tag that already holds a different
   * build refuses, and the same build reuses. That is what makes a second
   * `publish` after a partial failure converge instead of overwriting — the
   * archive is not a "just push again" escape hatch.
   */
  const registryState = registryStatus()

  /*
   * A configuration that cannot name repositories is refused before planning.
   *
   * `registryStatus` reports `invalid` for half a configuration or a namespace
   * that is really a repository, and both would otherwise produce tags that
   * push successfully and cannot be pulled by name.
   */
  for (const [name, state] of Object.entries(registryState)) {
    if (state.invalid) {
      console.error(`REFUSED: the ${name} registry configuration is unusable: ${state.why}`)
      return 2
    }
  }

  /*
   * No primary, no publish.
   *
   * The archive is a filing decision; the primary is where deployments resolve
   * from. Publishing to the archive alone would produce a release that looks
   * complete and that a deployment cannot pull without an override.
   */
  if (!registryState.primary.configured) {
    console.error(
      'REFUSED: no primary registry is configured; set ZEUS_PRIMARY_REGISTRY_HOST and ' +
        'ZEUS_PRIMARY_NAMESPACE. The archive alone is not a release.',
    )
    return 2
  }

  const { targets, registries } = releaseTargets()
  const productSourceCommit = product =>
    preflight.products.find(entry => entry.product === product)?.evidence?.appCommit ?? commit
  const plans = []
  for (const target of targets) {
    for (const product of publishProducts) {
      const sourceCommit = productSourceCommit(product)
      plans.push(
        await planProduct({
          product,
          tagSuffix: sourceCommit.slice(0, 12),
          target,
        }),
      )
    }
  }

  /*
   * Every refusal is reported before the first push. Publishing three products
   * and then discovering the fourth collides leaves a registry holding half a
   * release, which is worse than a release that was never started.
   */
  const refused = plans.filter(plan => plan.action === 'REFUSE')
  for (const plan of plans) {
    const label = plan.action === 'PUSH' ? 'would push' : plan.action === 'REUSE' ? 'reuse     ' : 'REFUSE    '
    console.log(`  ${label} ${plan.tag}`)
    if (plan.why) console.log(`             ${plan.why}`)
  }

  if (refused.length > 0) {
    console.error('')
    console.error(`REFUSED: ${refused.length} product(s) cannot be published; nothing was pushed`)
    return 2
  }

  if (dryRun) {
    const entries = plans.map(plan => ({
      product: plan.product,
      target: plan.target,
      reference: plan.repository,
      tag: plan.tag,
      sourceCommit: productSourceCommit(plan.product),
      lockfileSha256,
      status: plan.action === 'PUSH' ? 'NOT_STARTED' : 'REUSED',
      manifestDigest: plan.state.manifestDigest ?? null,
      configDigest: plan.action === 'REUSE' ? plan.remoteConfigDigest ?? null : null,
      platform: preflight.products.find(entry => entry.product === plan.product)?.platform,
      supportedPlatforms: preflight.products.find(entry => entry.product === plan.product)?.supportedPlatforms,
      pulledByDigest: false,
      registryState: plan.state.status,
      action: plan.action,
    }))

    let candidateIdentity
    try {
      const identities = new Map(productIdentities)
      for (const productId of publishProducts) {
        identities.set(
          productId,
          identityWithReportEntries(
            identities.get(productId),
            entries.filter(entry => entry.product === productId),
          ),
        )
      }

      candidateIdentity = candidateForReport({ commit, publishProducts, identities })
      const problems = candidateReportProblems({ candidateIdentity, entries })
      if (problems.length > 0) throw new Error(problems.join('; '))
    } catch (error) {
      console.error(`REFUSED: ${error instanceof Error ? error.message : String(error)}`)
      return 2
    }

    const report = {
      schema: 'zeus.ecosystem.image-delivery/v1',
      sourceCommit: commit,
      lockfileSha256,
      confirmedAt: new Date().toISOString(),
      dryRun: true,
      conclusion: 'DRY_RUN',
      candidateIdentity,
      registries,
      products: entries,
    }
    writeReport(report, DRY_RUN_REPORT)
    console.log('')
    console.log(`DRY RUN — nothing pushed. report: temp/release/image-delivery.dry-run.json`)
    return 0
  }

  /* ---- 3. publish, one product at a time, reporting after each ---------- */
  const report = {
    schema: 'zeus.ecosystem.image-delivery/v1',
    sourceCommit: commit,
    lockfileSha256,
    confirmedAt: new Date().toISOString(),
    dryRun: false,
    registries,
    products: [],
  }
  const identities = new Map(productIdentities)
  try {
    report.candidateIdentity = candidateForReport({ commit, publishProducts, identities })
  } catch (error) {
    console.error(`REFUSED: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  for (const plan of plans) {
    const entry = {
      product: plan.product,
      target: plan.target,
      reference: plan.repository,
      tag: plan.tag,
      sourceCommit: productSourceCommit(plan.product),
      lockfileSha256,
      platform: preflight.products.find(candidate => candidate.product === plan.product)?.platform,
      supportedPlatforms: preflight.products.find(candidate => candidate.product === plan.product)?.supportedPlatforms,
      registryStateBefore: plan.state.status,
    }

    /*
     * A reused artifact is verified exactly like a pushed one.
     *
     * The old path recorded `pulledByDigest: false` for REUSE, and the evidence
     * predicate requires `true` — so a retry after a partial failure could
     * reuse three correct images and still never produce a complete bundle. The
     * predicate was right: "the tag exists" is not "the bytes are the accepted
     * ones". Relaxing it would have made every reuse an unverified claim; the
     * fix is to perform the same pull-by-digest on both paths, because on both
     * paths there is a digest to pull.
     */
    const pushed =
      plan.action === 'REUSE'
        ? { ok: true, digest: plan.state.manifestDigest, configDigest: plan.remoteConfigDigest }
        : pushProduct({ ...plan, platform: entry.platform })

    if (!pushed.ok) {
      report.products.push({ ...entry, status: 'FAILED', manifestDigest: null, detail: pushed.why })
      writeReport({ ...report, conclusion: 'INCOMPLETE' })
      console.error(`FAILED  ${plan.tag} — ${pushed.why}`)
      /*
       * Stop at the first failure. Continuing would publish a product the
       * operator has not seen a failure for, and the report already records
       * what succeeded.
       */
      break
    }

    const accepted = preflight.products.find(candidate => candidate.product === plan.product)
    const verification = verifyPublishedArtifact({
      root,
      repository: plan.repository,
      manifestDigest: pushed.digest,
      expectedImageId: accepted?.imageId,
      expectedPlatform: accepted?.platform,
      expectedRevision: accepted?.evidence?.appCommit ?? commit,
      productId: plan.product,
    })

    if (!verification.ok) {
      report.products.push({
        ...entry,
        status: 'FAILED',
        manifestDigest: pushed.digest,
        detail: verification.problems.join('; '),
      })
      writeReport({ ...report, conclusion: 'INCOMPLETE' })
      console.error(`FAILED  ${plan.tag} — ${verification.problems.join('; ')}`)
      break
    }

    const delivered = {
      ...entry,
      status: plan.action === 'REUSE' ? 'REUSED' : 'PUSHED',
      manifestDigest: verification.manifestDigest,
      configDigest: verification.configDigest,
      platform: verification.platform,
      pulledByDigest: verification.pulledByDigest,
      registryStateBefore: plan.state.status,
    }

    try {
      identities.set(
        plan.product,
        identityWithReportEntries(identities.get(plan.product), [delivered]),
      )
      report.candidateIdentity = candidateForReport({ commit, publishProducts, identities })
    } catch (error) {
      report.products.push({
        ...entry,
        status: 'FAILED',
        manifestDigest: verification.manifestDigest,
        configDigest: verification.configDigest,
        detail: `candidate identity: ${error instanceof Error ? error.message : String(error)}`,
      })
      writeReport({ ...report, conclusion: 'INCOMPLETE' })
      console.error(`FAILED  ${plan.tag} — candidate identity: ${error instanceof Error ? error.message : String(error)}`)
      break
    }

    report.products.push(delivered)
    writeReport({ ...report, conclusion: 'INCOMPLETE' })
    console.log(
      `${plan.action === 'REUSE' ? 'REUSED' : 'PUSHED'}  ${verification.reference}  (${verification.platform}, config ${String(verification.configDigest).slice(7, 19)})`,
    )
  }

  /*
   * Complete means every configured target holds every product.
   *
   * A mirror that is configured but did not receive the image is an incomplete
   * release, not a warning: the deployment host that needs it cannot pull, and
   * a report saying PUSHED while half the addresses 404 is the kind of
   * partial success that gets discovered during an incident.
   */
  /*
   * Every product this publication named, at every target it publishes to.
   * Reading the contract's full list here made a single-unit publication
   * report INCOMPLETE however completely it succeeded.
   */
  const expected = publishProducts.length * targets.length
  const complete =
    report.products.length === expected &&
    report.products.every(entry => entry.status === 'PUSHED' || entry.status === 'REUSED')

  let candidateIdentity
  if (complete) {
    try {
      candidateIdentity = candidateForReport({ commit, publishProducts, identities })
      const problems = candidateReportProblems({ candidateIdentity, entries: report.products })
      for (const product of candidateIdentity.products) {
        if (typeof product.manifestDigest !== 'string') {
          problems.push(`${product.productId} has no manifest digest in the completed candidate`)
        }
        if (typeof product.configDigest !== 'string') {
          problems.push(`${product.productId} has no config digest in the completed candidate`)
        }
      }
      if (problems.length > 0) throw new Error(problems.join('; '))
    } catch (error) {
      console.error(`REFUSED: ${error instanceof Error ? error.message : String(error)}`)
      writeReport({ ...report, conclusion: 'INCOMPLETE' })
      return 1
    }
  }

  const final = {
    ...report,
    ...(candidateIdentity ? { candidateIdentity } : {}),
    conclusion: complete ? 'PUSHED' : 'INCOMPLETE',
  }
  writeReport(final)

  console.log('')
  console.log(`report: temp/release/image-delivery.json  (${final.conclusion})`)
  if (!complete) {
    console.log('Re-run the same command to continue: published products are reused, not republished.')
    return 1
  }
  console.log('')
  console.log('Deployments use the manifestDigest above, never the tag.')
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
