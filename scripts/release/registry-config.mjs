/**
 * Where an image is published, and where a deployment pulls it from.
 *
 * ## Why this is configuration and not a constant
 *
 * The publish path had `ghcr.io` written into two files. GHCR is the public
 * record of what was released, and for a host in mainland China it is not a
 * usable pull source: measured from the deployment host, `ghcr.io` transfers at
 * 10–13 KB/s single-connection, and a proxy in between varies by 40× between
 * runs. Tencent's container registry is the same host's private line —
 * `ccr.ccs.tencentyun.com` resolves to `169.254.0.42` inside the region and
 * completed a 312 MB pull in 18 s.
 *
 * So one image set is published twice, and the two addresses mean different
 * things:
 *
 *   **public**   the canonical record. A digest here is the release.
 *   **mirror**   an accelerator for one network. Its absence is not a release
 *                failure; its *divergence* is.
 *
 * ## Why the mirror must be named per repository
 *
 * A TCR namespace is one string, but each product is a separate repository
 * under it (`zeus123/playground`, `zeus123/admin`, …). Configuring only the
 * namespace produces tags like `zeus123:main` — an image with the wrong name
 * that pushes successfully and cannot be pulled by anything. The layout below
 * therefore builds `namespace/repository` per product, and refuses a namespace
 * that already looks like a repository.
 *
 * ## What is deliberately not here
 *
 * No credentials. `registry-tag-state.mjs` already reads them from the
 * environment or from the Docker credential helper, and a second reader would
 * be a second answer to "is this host logged in".
 */
/** The public registry, and the owner every repository lives under. */
export const PUBLIC_REGISTRY = 'ghcr.io'
export const PUBLIC_OWNER = 'baicie'

/**
 * The mirror, from the environment.
 *
 * `ZEUS_MIRROR_REGISTRY_HOST` and `ZEUS_MIRROR_NAMESPACE`, both set or both
 * absent. Absent means "no mirror configured", which is a normal state: a
 * release to GHCR alone is complete, and a deployment host that can reach GHCR
 * at line speed does not need a second copy.
 */
export function mirrorConfig(environment = process.env) {
  const host = environment.ZEUS_MIRROR_REGISTRY_HOST?.trim()
  const namespace = environment.ZEUS_MIRROR_NAMESPACE?.trim()

  if (!host && !namespace) return undefined
  if (!host || !namespace) {
    return {
      invalid: true,
      why:
        'a mirror needs both ZEUS_MIRROR_REGISTRY_HOST and ZEUS_MIRROR_NAMESPACE; ' +
        `got host=${JSON.stringify(host ?? null)} namespace=${JSON.stringify(namespace ?? null)}`,
    }
  }

  /*
   * A namespace with a slash in it is a repository, not a namespace.
   *
   * This is the mistake the old workflow made possible: `TCR_IMAGE` held
   * `ccr.ccs.tencentyun.com/zeus123/zeus`, and every product then produced
   * `ccr.ccs.tencentyun.com/zeus123/zeus:tag` — one repository holding four
   * products distinguished only by tag. It pushes, it is pullable, and the
   * second product overwrites the first product's meaning.
   */
  if (namespace.includes('/')) {
    return {
      invalid: true,
      why:
        `the mirror namespace ${JSON.stringify(namespace)} contains a slash; ` +
        'it is the path segment products are appended to, so it must name a namespace, not a repository',
    }
  }

  return { host, namespace }
}

/**
 * The public reference for a product, without a tag.
 *
 * `ghcr.io/baicie/zeus-admin`
 */
export function publicRepository(product) {
  return `${PUBLIC_REGISTRY}/${PUBLIC_OWNER}/zeus-${product}`
}

/**
 * The mirror reference for a product, without a tag.
 *
 * `ccr.ccs.tencentyun.com/zeus123/admin` — one repository per product, which is
 * what lets the mirror carry four products without them colliding.
 */
export function mirrorRepository(product, config = mirrorConfig()) {
  if (!config || config.invalid) return undefined
  return `${config.host}/${config.namespace}/${product}`
}

/**
 * The repository a deployment should pull from.
 *
 * ## Why this is a separate question from "where is it published"
 *
 * They are the same string today and they are not the same decision. A publish
 * target is chosen by whoever publishes; a pull source is chosen by the network
 * of the host that deploys. Recording them separately is what lets a plan say
 * "pull from the mirror, verify against the public digest" — which is the only
 * statement that is true when GHCR holds the release and TCR holds the bytes.
 */
export function pullRepository(product, environment = process.env) {
  const preferred = environment.ZEUS_IMAGE_SOURCE?.trim()
  if (preferred === 'public') return publicRepository(product)
  if (preferred === 'mirror') {
    const repository = mirrorRepository(product, mirrorConfig(environment))
    if (!repository) {
      throw new Error(
        'ZEUS_IMAGE_SOURCE=mirror was requested but no mirror is configured ' +
          '(ZEUS_MIRROR_REGISTRY_HOST / ZEUS_MIRROR_NAMESPACE)',
      )
    }
    return repository
  }
  return publicRepository(product)
}

/**
 * What the publish plan says about the mirror.
 *
 * Read once, so every product's plan carries the same answer and a report
 * cannot disagree with itself about which registries were involved.
 */
export function mirrorStatus(environment = process.env) {
  const config = mirrorConfig(environment)
  if (!config) return { configured: false }
  if (config.invalid) return { configured: false, invalid: true, why: config.why }
  return { configured: true, host: config.host, namespace: config.namespace }
}
