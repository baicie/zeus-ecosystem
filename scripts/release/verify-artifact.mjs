/**
 * Proving a published artifact is the one that was accepted.
 *
 * ## Why PUSH and REUSE need the same check
 *
 * A push that reported success and a tag that already existed are different
 * histories and the same question: *is the thing in the registry the bytes that
 * were accepted here?* The publish path answered it for PUSH by pulling the
 * digest back, and for REUSE it answered `false` — which the evidence predicate
 * reads as "not verified", so a retry after a partial failure could never
 * produce a complete bundle. The fix is not to relax the predicate; it is to
 * run the same verification on both paths, because on both paths there is a
 * digest to pull.
 *
 * ## What verification is
 *
 *   * the registry's manifest digest for the tag, read from the registry
 *   * pulled by that digest, not by the tag
 *   * the pulled image's id equals the local one that was accepted
 *   * the platform matches
 *   * the revision label names this commit
 *
 * Each of those is a way the registry can hold something other than what was
 * built, and a tag being present says nothing about any of them.
 */
import { execFileSync } from 'node:child_process'

import { sourceVerdict } from './product-source.mjs'

function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const SHA256 = /^sha256:[0-9a-f]{64}$/

/**
 * Verifies a published artifact against the local build it claims to be.
 *
 * `repository` is the repository without a tag; `manifestDigest` comes from the
 * registry (the `Docker-Content-Digest` header, via `registry-tag-state`), and
 * `expectedImageId` is the local config digest the acceptance evidence recorded.
 */
export function verifyPublishedArtifact({
  repository,
  manifestDigest,
  expectedImageId,
  expectedPlatform,
  expectedRevision,
  productId,
  /*
   * When the caller knows the repository root, the revision check accepts a
   * build from a commit that changed no product build input. Without it the
   * check is exact, which is right for a caller that has no tree to consult.
   */
  root,
  docker: injected,
}) {
  /*
   * The daemon is injectable so the cases a broken publication produces — the
   * pull returns another image, the pull is denied, the platform differs — can
   * be driven without publishing anything.
   */
  const run = injected ?? (args => docker(args))
  const attempt = args => {
    try {
      return { ok: true, value: run(args) }
    } catch (error) {
      return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300) }
    }
  }

  const problems = []

  if (!SHA256.test(String(manifestDigest))) {
    problems.push(`the manifest digest ${JSON.stringify(manifestDigest)} is not a registry digest`)
  }
  if (!SHA256.test(String(expectedImageId))) {
    problems.push(`the expected image id ${JSON.stringify(expectedImageId)} is not a config digest`)
  }
  if (problems.length > 0) return { ok: false, problems }

  const reference = `${repository}@${manifestDigest}`

  /*
   * A pull by digest, not by tag.
   *
   * A tag can move between the registry's answer above and this call; a digest
   * cannot. Pulling by tag and inspecting would prove the tag resolves to
   * something pullable, which is a weaker claim than the one being made.
   */
  /*
   * The pull names the platform when the caller knows it.
   *
   * `docker pull` with no `--platform` resolves for the *host* the pull runs
   * on. Publishing from an Apple-silicon machine to an amd64 deployment
   * therefore failed verification with `no matching manifest for linux/arm64/v8
   * in the manifest list entries` — a correct refusal for the wrong reason: the
   * image was fine, and what could not be pulled was its arm64 sibling, because
   * there is none.
   *
   * With the platform named, the pull asks the registry for the image this
   * release is about, which is what the rest of the checks then inspect.
   */
  const platformArgs = typeof expectedPlatform === 'string' && expectedPlatform !== ''
    ? ['--platform', expectedPlatform]
    : []
  const pulled = attempt(['pull', ...platformArgs, reference])
  if (!pulled.ok) {
    return { ok: false, problems: [`${reference} cannot be pulled${platformArgs.length ? ` for ${expectedPlatform}` : ''}: ${pulled.why}`] }
  }

  const inspect = attempt(['image', 'inspect', reference, '--format', '{{json .}}'])
  if (!inspect.ok) {
    return { ok: false, problems: [`${reference} was pulled but cannot be inspected: ${inspect.why}`] }
  }

  const image = JSON.parse(inspect.value)
  const configDigest = image?.Id
  const platform = `${image?.Os ?? 'unknown'}/${image?.Architecture ?? 'unknown'}`
  const revision = image?.Config?.Labels?.['org.opencontainers.image.revision']

  /*
   * The pulled image's id is the local config digest.
   *
   * This is the identity that matters: the acceptance evidence recorded
   * `imageId`, and if the registry's bytes produce a different config, then
   * whatever was accepted locally is not what a deployment would run.
   */
  if (configDigest !== expectedImageId) {
    problems.push(
      `${reference} pulls to ${String(configDigest).slice(7, 19)}, the accepted build is ${expectedImageId.slice(7, 19)}`,
    )
  }

  if (typeof expectedPlatform === 'string' && platform !== expectedPlatform) {
    problems.push(`${reference} is ${platform}, the accepted platform is ${expectedPlatform}`)
  }

  if (typeof expectedRevision === 'string' && revision !== expectedRevision) {
    /*
     * A build from an equivalent commit is the same product.
     *
     * The revision label records the commit the build ran at. A release that
     * fixes a script and commits it does not change what the image contains,
     * and refusing the image would mean rebuilding four images for every
     * tooling change — which is the loop `product-source.mjs` exists to break
     * everywhere else. Here it is the difference between a publish that
     * converges and one that re-opens on every commit.
     *
     * Without `root` the check stays exact: a caller that cannot consult git
     * has no way to know, and guessing in its favour is how a stale image gets
     * published.
     */
    const equivalence = root
      ? sourceVerdict({
          root,
          recorded: String(revision),
          tree: expectedRevision,
          ...(productId ? { product: productId } : {}),
        })
      : { state: 'STALE' }

    if (equivalence.state !== 'EQUIVALENT') {
      problems.push(
        `${reference} carries revision ${String(revision).slice(0, 12)}, the candidate is ${expectedRevision.slice(0, 12)}` +
          (equivalence.changed?.length > 0 ? ` (${equivalence.changed.length} build input(s) changed)` : ''),
      )
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    repository,
    manifestDigest,
    reference,
    configDigest,
    platform,
    revision,
    pulledByDigest: true,
  }
}
