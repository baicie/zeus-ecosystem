/**
 * Where an image is published, and where a deployment pulls it from.
 *
 * ## Why this is configuration and not a constant
 *
 * The publish path had `ghcr.io` written into two files. For this project's
 * deployment host that address is not usable: measured from the host, `ghcr.io`
 * transfers at 10–13 KB/s single-connection, and a proxy in between varies by
 * 40× between runs. Tencent's container registry is the same host's private
 * line — `ccr.ccs.tencentyun.com` resolves to `169.254.0.42` inside the region
 * and completed a 312 MB pull in 18 s.
 *
 * ## One primary, one optional archive
 *
 * The two addresses mean different things, and the difference decides what
 * "complete" means:
 *
 *   **primary**   where deployments pull from. Required. A release that did not
 *                 reach it did not ship.
 *   **archive**   a public copy for anyone who is not on that network.
 *                 Optional — its absence is a filing decision, not a failure —
 *                 but a configured archive that diverges from the primary is.
 *
 * This is the reverse of the earlier arrangement, where GHCR was mandatory and
 * the registry the host actually uses was a mirror. That arrangement could not
 * be completed on a machine whose GitHub credential lacks `write:packages`,
 * which blocked a release that the deployment host could have pulled without
 * difficulty — the mandatory target was the one nothing needed.
 *
 * ## Why the namespace is a namespace
 *
 * Each product is a separate repository under the primary's namespace
 * (`zeus123/playground`, `zeus123/admin`, …). Configuring a value that already
 * contains a repository name produces `ns/repo:tag` for every product: four
 * products in one repository, distinguished only by tag, where the second
 * overwrites the first's meaning. That configuration pushes successfully and is
 * unpullable by name, so it is refused rather than documented.
 *
 * ## What is deliberately not here
 *
 * No credentials. `registry-tag-state.mjs` reads them from the environment or
 * from the Docker credential helper, and a second reader would be a second
 * answer to "is this host logged in".
 */

/** GHCR, which is the archive unless the environment says otherwise. */
export const DEFAULT_ARCHIVE_REGISTRY = 'ghcr.io'
export const DEFAULT_ARCHIVE_OWNER = 'baicie'

/**
 * The primary registry, from the environment.
 *
 * Required for a publish. `ZEUS_PRIMARY_REGISTRY_HOST` and
 * `ZEUS_PRIMARY_NAMESPACE`, both or neither; neither is an error at publish
 * time and a readable absence everywhere else, so a tree that is not being
 * published can still be inspected.
 */
export function primaryConfig(environment = process.env) {
  const host = environment.ZEUS_PRIMARY_REGISTRY_HOST?.trim()
  const namespace = environment.ZEUS_PRIMARY_NAMESPACE?.trim()

  if (!host && !namespace) return undefined
  if (!host || !namespace) {
    return {
      invalid: true,
      why:
        'a primary registry needs both ZEUS_PRIMARY_REGISTRY_HOST and ZEUS_PRIMARY_NAMESPACE; ' +
        `got host=${JSON.stringify(host ?? null)} namespace=${JSON.stringify(namespace ?? null)}`,
    }
  }

  if (namespace.includes('/')) {
    return {
      invalid: true,
      why:
        `the primary namespace ${JSON.stringify(namespace)} contains a slash; ` +
        'it is the path segment products are appended to, so it must name a namespace, not a repository',
    }
  }

  return { host, namespace }
}

/**
 * The archive registry, or `undefined` when archiving is off.
 *
 * `ZEUS_ARCHIVE=none` turns it off explicitly. Turning it off is a decision
 * with a consequence — no public copy of the release exists — so it is a
 * configured word rather than an empty variable, and the publish report records
 * which choice was made.
 */
export function archiveConfig(environment = process.env) {
  const host = environment.ZEUS_ARCHIVE_REGISTRY_HOST?.trim() ?? DEFAULT_ARCHIVE_REGISTRY
  const owner = environment.ZEUS_ARCHIVE_OWNER?.trim() ?? DEFAULT_ARCHIVE_OWNER

  if ((environment.ZEUS_ARCHIVE ?? '').trim().toLowerCase() === 'none') return undefined
  if (host === '' || owner === '') {
    return { invalid: true, why: 'the archive registry host and owner must both be non-empty' }
  }
  return { host, owner }
}

/** The primary reference for a product, without a tag. */
export function primaryRepository(product, config = primaryConfig()) {
  if (!config || config.invalid) return undefined
  return `${config.host}/${config.namespace}/${product}`
}

/**
 * The archive reference for a product, without a tag.
 *
 * ## Why `config` is not a defaulted parameter
 *
 * `archiveRepository(product, config = archiveConfig())` looks like the primary's
 * signature and is not: a caller that passes `undefined` — which is exactly what
 * "archiving is off" produces — would have the default re-evaluated and get the
 * archive back. The three states have to stay distinct: no argument means "read
 * the environment", `undefined` means "there is no archive", and a config means
 * "use this one".
 */
export function archiveRepository(product, config) {
  const resolved = arguments.length > 1 ? config : archiveConfig()
  if (!resolved || resolved.invalid) return undefined
  return `${resolved.host}/${resolved.owner}/zeus-${product}`
}

/**
 * The repository a deployment should pull from.
 *
 * The primary, unless the environment says otherwise. The override exists
 * because the pull source is a property of the deploying host's network, not of
 * the release: an operator debugging from a machine that reaches the archive
 * should be able to say so without re-publishing anything.
 */
export function pullRepository(product, environment = process.env) {
  const preferred = environment.ZEUS_IMAGE_SOURCE?.trim()

  if (preferred === 'archive') {
    const repository = archiveRepository(product, archiveConfig(environment))
    if (!repository) {
      throw new Error('ZEUS_IMAGE_SOURCE=archive was requested but archiving is off (ZEUS_ARCHIVE=none)')
    }
    return repository
  }

  const repository = primaryRepository(product, primaryConfig(environment))
  if (!repository) {
    throw new Error(
      'ZEUS_IMAGE_SOURCE=primary was requested but no primary registry is configured ' +
        '(ZEUS_PRIMARY_REGISTRY_HOST / ZEUS_PRIMARY_NAMESPACE)',
    )
  }
  return repository
}

/**
 * What a publish plan says about its targets.
 *
 * Read once, so every product's plan carries the same answer and a report
 * cannot disagree with itself about which registries were involved.
 */
export function registryStatus(environment = process.env) {
  const primary = primaryConfig(environment)
  const archive = archiveConfig(environment)

  return {
    primary: !primary
      ? { configured: false }
      : primary.invalid
        ? { configured: false, invalid: true, why: primary.why }
        : { configured: true, host: primary.host, namespace: primary.namespace },
    archive: !archive
      ? { configured: false, disabled: true }
      : archive.invalid
        ? { configured: false, invalid: true, why: archive.why }
        : { configured: true, host: archive.host, owner: archive.owner },
  }
}

/**
 * The registry an image identity is recorded against.
 *
 * ## Why the archive is the identity even when it is off
 *
 * The identity in a deployment plan and an evidence bundle is
 * `repository@sha256:digest`. For the archive to be optional, the *digest* has
 * to be independent of which registry holds it — and it is: a manifest digest
 * is a hash of the manifest, not of its location. So a bundle can name the
 * primary, and a reader can verify the same bytes against the archive's digest
 * without either side having to agree on a host.
 *
 * This function names which one a *human-readable* record should mention. The
 * primary wins, because it is the one a deployment resolves.
 */
export function identityRepository(product, environment = process.env) {
  return (
    primaryRepository(product, primaryConfig(environment)) ??
    archiveRepository(product, archiveConfig(environment)) ??
    `zeus-${product}`
  )
}
