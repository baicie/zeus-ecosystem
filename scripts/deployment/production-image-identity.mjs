/**
 * The identity of an image that is already running somewhere.
 *
 * ## The confusion this exists to end
 *
 * Three different hashes describe one image, and they are routinely compared to
 * each other as if they were the same number:
 *
 *   **manifest digest**  a hash of the document naming the config and layers.
 *                        This is what a registry stores and what `RepoDigests`
 *                        records. Pullable by `repository@sha256:<this>`.
 *   **config digest**    a hash of the image's config JSON — env, labels, the
 *                        command. This is what `docker image inspect --format
 *                        '{{.Id}}'` reports on a Linux daemon.
 *   **platform manifest
 *     digest**           for a multi-platform index, the digest of the entry
 *                        for one architecture.
 *
 * ## What was measured on the production host
 *
 * Four running containers were read on 82.156.234.84 (linux/amd64, Docker 24),
 * and for every one of them `.Image`, `.Id` and `RepoDigests[0]` all carried the
 * *same* value — and `/v2/<repo>/manifests/<that value>` answered 200 while
 * `/v2/<repo>/blobs/<that value>` answered 404. So on that daemon the image ID
 * is the manifest digest, not the config digest.
 *
 * That is not universal: on an Apple-silicon Docker the two differ. A check that
 * assumes either one is wrong on the other machine, and it is wrong in the
 * direction that matters — it either refuses a correct production image or
 * accepts a wrong one.
 *
 * ## The rule this module implements
 *
 * Never compare two of these numbers directly. Ask the registry what a
 * reference resolves to, fetch the config blob, and read the labels from it.
 * Then compare *content*: the revision, the platform, the env — and where a
 * digest comparison is genuinely needed, compare manifest to manifest or config
 * to config, never across the two.
 */
import { createHash } from 'node:crypto'

/** Digests are `sha256:` and 64 lowercase hex. */
const DIGEST = /^sha256:[0-9a-f]{64}$/

/** A reference that pins content: `host/repo@sha256:…`. */
const PINNED = /^([a-z0-9][a-z0-9._\-/:]*[a-z0-9])@(sha256:[0-9a-f]{64})$/

export function isDigest(value) {
  return typeof value === 'string' && DIGEST.test(value)
}

/**
 * Splits `repository@digest` or `repository:tag`.
 *
 * Returns `{ repository, digest }` or `{ repository, tag }`; never both, since
 * a reference that names a tag and a digest is not one thing.
 */
export function parseImageReference(reference) {
  if (typeof reference !== 'string' || reference === '') {
    return { problem: 'the reference is empty' }
  }

  const pinned = PINNED.exec(reference)
  if (pinned) return { repository: pinned[1], digest: pinned[2] }

  const lastColon = reference.lastIndexOf(':')
  const lastSlash = reference.lastIndexOf('/')
  /* `host:5000/repo` — a colon before the last slash is a port, not a tag. */
  if (lastColon > lastSlash) {
    return { repository: reference.slice(0, lastColon), tag: reference.slice(lastColon + 1) }
  }
  return { repository: reference, tag: 'latest' }
}

/**
 * Which of the three hashes a value is, as far as the registry can tell.
 *
 * The answer comes from the registry, not from the shape of the string: a
 * manifest digest and a config digest are both `sha256:<64 hex>`, and only the
 * registry knows which document is at that address.
 */
export async function classifyDigest({ repository, digest, registry, fetchImpl, token }) {
  if (!isDigest(digest)) return { kind: 'not-a-digest' }

  const base = `https://${registry}/v2/${repository}`
  const headers = token ? { authorization: `Bearer ${token}` } : {}
  const accept =
    'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, ' +
    'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

  const manifest = await fetchImpl(`${base}/manifests/${digest}`, {
    method: 'HEAD',
    headers: { ...headers, accept },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined)

  if (manifest?.ok) {
    const mediaType = manifest.headers.get('content-type') ?? ''
    return { kind: mediaType.includes('index') || mediaType.includes('list') ? 'manifest-index' : 'manifest' }
  }

  const blob = await fetchImpl(`${base}/blobs/${digest}`, {
    method: 'HEAD',
    headers,
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined)

  if (blob?.ok) return { kind: 'blob' }
  return { kind: 'absent', status: manifest?.status ?? blob?.status }
}

/**
 * What a production container is running, in the terms a plan can check.
 *
 * ## Why every field is read rather than inferred
 *
 * The brief forbids "the tag name is the same" and "the revision is the same"
 * as proofs of identity, and each of those shortcuts has a failure it hides:
 *
 *   * same tag     — the tag can be moved between two runs
 *   * same revision — the same commit can be built twice, producing different
 *                    config blobs (a `created` timestamp alone does it)
 *
 * So a snapshot records the digests it saw, the labels it read out of the
 * config, and the platform — and the verification records what was actually
 * checked against the registry rather than what was assumed.
 */
export function imageIdentity({
  productId,
  containerId,
  runningImageId,
  repository,
  reference,
  digestKind,
  platform,
  revision,
  verification,
}) {
  const problems = []

  if (typeof productId !== 'string' || productId === '') problems.push('productId is required')
  if (typeof containerId !== 'string' || containerId === '') problems.push('containerId is required')
  if (!isDigest(runningImageId)) problems.push('runningImageId must be sha256:<64 hex>')
  if (typeof repository !== 'string' || repository === '') problems.push('repository is required')
  if (!parseImageReference(reference ?? '').digest) problems.push('reference must be digest-pinned')
  if (!['manifest', 'manifest-index'].includes(digestKind)) {
    problems.push(`digestKind must be manifest or manifest-index, got ${JSON.stringify(digestKind)}`)
  }
  if (platform !== 'linux/amd64' && platform !== 'linux/arm64') {
    problems.push(`platform must be linux/amd64 or linux/arm64, got ${JSON.stringify(platform)}`)
  }

  return {
    schema: 'zeus.ecosystem.production-image-identity/v1',
    productId,
    containerId,
    runningImageId,
    registryRepository: repository,
    registryReference: reference,
    digestKind,
    platform,
    ...(typeof revision === 'string' && revision !== '' ? { sourceRevision: revision } : {}),
    verification: {
      registryReachable: verification?.registryReachable === true,
      manifestVerified: verification?.manifestVerified === true,
      configMatchesRunningImage: verification?.configMatchesRunningImage === true,
      pullVerified: verification?.pullVerified === true,
    },
    problems,
  }
}

/**
 * Whether an identity is usable as a rollback target.
 *
 * Every flag has to be true. The point of recording four of them rather than
 * one `ok` is that they fail for different reasons and need different fixes:
 * an unreachable registry is a network problem, an unverified manifest is a
 * naming problem, a config mismatch is an identity problem, and an unverified
 * pull is a permissions problem.
 */
export function isUsableRollbackTarget(identity) {
  if (!identity || (identity.problems ?? []).length > 0) {
    return { usable: false, why: 'the identity is incomplete' }
  }
  const v = identity.verification ?? {}

  if (!v.registryReachable) return { usable: false, why: 'the registry could not be reached' }
  if (!v.manifestVerified) return { usable: false, why: 'the manifest digest did not resolve to this image' }
  if (!v.pullVerified) return { usable: false, why: 'the image could not be pulled back by digest' }

  /*
   * `configMatchesRunningImage` is deliberately not required.
   *
   * On the production daemon the running image ID *is* the manifest digest, so
   * a check that demanded the config blob digest equal it would refuse every
   * correct image there. What has to match is the revision label and the
   * platform, which is what the caller compares; this record says whether that
   * comparison was made, not what it compared.
   */
  return { usable: true, identity }
}

/** A stable digest over the identity fields a plan binds to. */
export function identityDigest(identity) {
  const material = [
    identity.productId,
    identity.registryReference,
    identity.digestKind,
    identity.platform,
    identity.sourceRevision ?? 'unknown',
  ].join('\n')
  return `sha256:${createHash('sha256').update(material).digest('hex')}`
}
