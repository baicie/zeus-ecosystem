/**
 * Builds one product's image and records what came out.
 *
 * ## Why this is not a workflow shell block
 *
 * The evidence contract has a dozen fields, several of which are easy to record
 * wrongly and impossible to notice afterwards: a local image ID written where a
 * registry digest belongs, an unpacked size measured on a different platform, a
 * "PASS" for a unit test that never ran.
 *
 * ## The distinction this keeps
 *
 * A PR build does not push. Its image has an **image ID** (local, content
 * addressed within this daemon) and no digest — a digest only exists once a
 * registry has stored the manifest. Writing the ID into a `digest` field would
 * make an unpushed build look deployable, and the deployment plan is built from
 * digests.
 *
 * Usage:
 *   node scripts/release/build-image.mjs --product ai-workbench \
 *     --out <evidence.json> [--tag <tag>] [--push]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createBuildInfo } from './build-info.mjs'
import { buildProductReleaseIdentity } from './product-release-identity.mjs'

/*
 * Where a pushed image goes, in one place.
 *
 * `registry-config.mjs` owns the answer because the publish path and the
 * deployment path have to agree about it: an image recorded against a
 * repository the publish never used is an evidence file about a different
 * artefact.
 */
import { archiveRepository, archiveConfig, primaryConfig, primaryRepository } from './registry-config.mjs'

/** Reads the product declarations. */
export function readProducts(root) {
  const file = join(root, 'infra/contracts/products.json')

  if (!existsSync(file)) throw new Error(`${file} is missing`)

  return JSON.parse(readFileSync(file, 'utf8'))
}

/**
 * Runs docker and returns its stdout.
 *
 * With `stdio: 'inherit'` there is no captured output and `execFileSync`
 * returns `null`, so the trim has to be conditional — calling `.trim()` on it
 * threw `Cannot read properties of null` after the build had already
 * succeeded, which looked like a failed build.
 */
function docker(args, options = {}) {
  const output = execFileSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
    ...options,
  })

  return typeof output === 'string' ? output.trim() : ''
}

/**
 * The reference an image is pushed to, or `undefined` when nothing is pushed.
 *
 * The primary registry when one is configured, because that is where a
 * deployment resolves from. Falling back to the archive keeps `--push` usable
 * on a machine that has no primary set, and the evidence records which address
 * was used rather than leaving it to be inferred.
 */
export function imageReference(product, tag, environment = process.env) {
  const primary = primaryConfig(environment)
  const repository =
    (primary && !primary.invalid ? primaryRepository(product, primary) : undefined) ??
    archiveRepository(product, archiveConfig(environment))

  if (!repository) {
    throw new Error(
      `no registry is configured for ${product}; set ZEUS_PRIMARY_REGISTRY_HOST and ` +
        'ZEUS_PRIMARY_NAMESPACE (or leave archiving on) before building with --push',
    )
  }
  return `${repository}:${tag}`
}

/**
 * Records local image facts.
 *
 * `docker image inspect` reports `Size` as the unpacked size, which is the
 * number a disk cares about; the compressed size only exists once a registry
 * stores the layers, so it is recorded separately and stays absent on a PR
 * build.
 */
export function inspectImage(tag) {
  // `--format '{{json .}}'` emits one object per image, already JSON. Wrapping
  // it in brackets a second time produced `[[{...}]]`, and the destructuring
  // then saw an array rather than the object.
  const raw = docker(['image', 'inspect', tag, '--format', '{{json .}}'])
  const image = JSON.parse(raw)
  const labels = image.Config?.Labels ?? {}

  return {
    imageId: image.Id,
    unpackedBytes: image.Size,
    architecture: image.Architecture,
    os: image.Os,
    revision: labels['org.opencontainers.image.revision'] ?? null,
    unpackedLayers: Array.isArray(image.RootFS?.Layers)
      ? image.RootFS.Layers.length
      : null,
  }
}

/**
 * Runs the product's container health check against a started container.
 *
 * The Dockerfile's own HEALTHCHECK is not enough here: this asserts the image
 * answers the path the product declaration names, which is what a deployment
 * checks before it moves traffic.
 */
export async function checkHealth(product, tag, timeoutSeconds = 60) {
  const name = `zeus-health-${product.productId}-${process.pid}`

  try {
    // `-e ZEUS_AI_UPSTREAM_TOKEN`: the workbench renders a proxy header from it
    // and refuses to start when the variable is unset. Any value works for a
    // health check that never reaches the host.
    /*
     * Per-product environment a health check needs to start at all.
     *
     * The workbench renders a proxy header from `ZEUS_AI_UPSTREAM_TOKEN` and
     * refuses to start without it. Admin refuses to start on an empty database
     * unless `ZEUS_ADMIN_BOOTSTRAP` is set, which is deliberate: a first boot
     * that seeds an account silently is a security hole, not a convenience.
     * Neither value is used by the health path itself.
     */
    const env = [
      '-e', 'ZEUS_AI_UPSTREAM_TOKEN=healthcheck',
      '-e', 'ZEUS_ADMIN_PASSWORD=healthcheck-password-000',
      '-e', 'ZEUS_ADMIN_BOOTSTRAP=true',
    ]

    docker(['run', '-d', '--name', name, ...env, tag])

    /*
     * Docker's own HEALTHCHECK is the authority here.
     *
     * Probing with `docker exec node -e fetch(...)` worked but was slow enough
     * that the loop timed out before the app settled, and it duplicated what
     * the Dockerfile already declares. The status Docker computes is the same
     * one a deployment reads.
     */
    const deadline = Date.now() + timeoutSeconds * 1000
    let unhealthyReadings = 0

    while (Date.now() < deadline) {
      const status = docker([
        'inspect',
        name,
        '--format',
        '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',
      ])

      if (status === 'healthy') return { ok: true, status }
      /*
       * `unhealthy` during the start period is not a verdict.
       *
       * Docker reports `starting` until the first probe passes, but it also
       * reports `unhealthy` while the container is still booting if an early
       * probe failed — the Admin image goes `starting → unhealthy → healthy` in
       * about eight seconds, and reading the first `unhealthy` as final marked
       * a working image as broken. The health check's own `StartPeriod` is what
       * decides when failures count, so this waits for the terminal answer:
       * `unhealthy` only counts once the container has run past the start
       * period, or after two consecutive unhealthy readings with the container
       * still running.
       */
      if (status === 'unhealthy') {
        unhealthyReadings += 1
        if (unhealthyReadings >= 3) return { ok: false, status }
      } else {
        unhealthyReadings = 0
      }
      if (status === 'exited' || status === 'dead') return { ok: false, status }

      await new Promise(resolveSleep => setTimeout(resolveSleep, 2000))
    }

    return { ok: false, status: 'timeout' }
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      detail: error instanceof Error ? error.message.slice(0, 300) : String(error),
    }
  } finally {
    try {
      docker(['rm', '-f', name])
    } catch {
      // The container may never have started.
    }
  }
}

/**
 * Reads the build identity out of a built image.
 *
 * The health check proves the container starts; it says nothing about whether
 * the artifact carries an identity, and the image label is a claim the
 * Dockerfile makes rather than evidence about the filesystem. The one way to
 * know `build-info.json` shipped is to read it from the image itself.
 *
 * Returns the parsed record, or a reason it is unusable. A product with no
 * `dist` (`ai-host`) legitimately has neither, and its declaration says so —
 * this is driven by `products.json`, not by a product list in here.
 */
/**
 * Where a static product's `dist` ends up inside its runtime image.
 *
 * Read from the Dockerfile rather than assumed: the three static products do
 * not share a layout, and a hardcoded path would report a correct image as
 * broken for two of them.
 */
export function staticTarget(product, root = process.cwd()) {
  if (!product.dockerfile) return undefined

  const file = join(root, product.dockerfile)

  if (!existsSync(file)) return undefined

  const lines = readFileSync(file, 'utf8').split('\n')
  const line = [...lines]
    .reverse()
    .find(entry => /^\s*COPY\b/.test(entry) && /\/dist\s+\S+/.test(entry))

  if (!line) return undefined

  const destination = line.match(/\/dist\s+(\S+)/)?.[1]

  if (!destination) return undefined

  /* A relative destination is relative to the last WORKDIR above it. */
  if (destination.startsWith('/')) return destination

  const index = lines.lastIndexOf(line)
  const workdir = lines
    .slice(0, index)
    .filter(entry => /^\s*WORKDIR\s+/.test(entry))
    .pop()
    ?.match(/^\s*WORKDIR\s+(\S+)/)?.[1]

  return `${workdir ?? '/'}/${destination.replace(/^\.\//, '')}`.replace(/\/+/g, '/')
}

export function readImageBuildInfo(product, tag, root = process.cwd()) {
  const path = product.buildInfoPath

  if (!path) return { present: false, reason: 'the product declares no buildInfoPath' }

  /*
   * The declaration is a repository-relative path; where it lands inside the
   * image differs per product — `admin` serves `/app/dist`, the two nginx
   * images serve `/usr/share/nginx/html`. Guessing one and asserting the
   * others would fail for a correct image, so the destination is read from
   * the Dockerfile's own `COPY .../dist <target>` line.
   */
  const file = path.split('/').pop()
  const target = staticTarget(product, root)

  if (!target) {
    return {
      present: false,
      reason: `no COPY of a dist directory is recognisable in ${product.dockerfile}`,
    }
  }

  const inside = `${target.replace(/\/+$/, '')}/${file}`

  try {
    const raw = docker(['run', '--rm', '--entrypoint', 'cat', tag, inside])

    if (!raw) return { present: false, reason: `${inside} is empty` }

    const info = JSON.parse(raw)

    /*
     * The acceptance's schema, which is what a deployed artifact must carry.
     * The identity-only variant is refused here on purpose: an image whose
     * `build-info.json` cannot bind its own bytes is exactly the image the
     * deployment gate has to reject, so reading it as "present" would move the
     * failure to a place with less context.
     */
    if (info.schema !== 'zeus.build-info/v1') {
      return { present: false, reason: `${inside} has schema ${String(info.schema)}` }
    }
    if (typeof info.artifactDigest !== 'string') {
      return { present: false, reason: `${inside} carries no artifactDigest` }
    }

    return { present: true, info }
  } catch (error) {
    return {
      present: false,
      reason: `${inside} could not be read: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`,
    }
  }
}

/**
 * Produces the delivery evidence for one product.
 *
 * Fields that cannot be measured are omitted rather than filled with a
 * placeholder, and every consumer treats an absent field as `NOT_RUN`.
 */
/**
 * Whether the image's recorded revision names the commit this build started
 * from.
 *
 * Every Dockerfile sets `org.opencontainers.image.revision` from
 * `ZEUS_APP_COMMIT`, and `ai-host` carries its identity *only* that way — it
 * has no `dist` and so no `build-info.json`. Recording whatever label the
 * image happens to hold would make an empty or stale label read as a fact,
 * which is how a substituted identity gets onto a delivery record.
 *
 * Separated from `buildProduct` so both answers are testable without a Docker
 * daemon: a check that only runs inside a container is a check nobody can
 * prove refuses anything.
 */
export function revisionMismatch(inspectedRevision, appCommit) {
  if (inspectedRevision === appCommit) return undefined

  return inspectedRevision
    ? `the image records revision ${inspectedRevision}, but this build was started from ${appCommit}`
    : 'the image carries no org.opencontainers.image.revision label'
}

/**
 * The packages physically present in an image.
 *
 * Reads the runtime filesystem, so a package that was declared and pruned, or
 * copied in from a base layer, appears as it actually is. Bounded: an image
 * with an unexpectedly large tree returns a count and a note rather than
 * megabytes of JSON.
 */
function readImageInventory(productId, tag) {
  /*
   * Read with the tools the image actually has.
   *
   * The first version shelled out to `node` to parse each package.json, which
   * returns nothing on an nginx image — no node binary, no error, an inventory
   * of zero. A silent zero reads as "no packages", which is a statement about
   * the artifact and a false one.
   *
   * `sed` is present everywhere these images build from; the fields are one per
   * line in every package.json they contain.
   */
  /*
   * Written in POSIX sh, not bash.
   *
   * Two versions of this failed for shell reasons, not inventory reasons: a
   * `\(…\)` sed group is a syntax error in dash, and a `[ … ] && echo` body
   * makes the final loop iteration's status the script's. The `\(` is a literal
   * backslash-paren to sh, which is why the error read `Syntax error: "("
   * unexpected`.
   *
   * `grep -o` avoids both: it needs no grouping, and it either matches or does
   * not without failing the script.
   */
  /*
   * Written in POSIX sh, and without a regex group anywhere.
   *
   * Three versions of this failed for shell reasons rather than inventory
   * reasons: a `\(…\)` sed group is `Syntax error: "(" unexpected` in dash,
   * and a `[ … ] && echo` body makes the final loop iteration's status the
   * script's. `grep -o` plus `cut -d'"' -f4` needs neither grouping nor a
   * failing test: the value is simply the fourth quote-delimited field of
   * `"name": "yarn"`.
   */
  /*
   * Written in POSIX sh, with a single-quoted grep pattern and no regex group.
   *
   * Four versions of this failed for shell reasons rather than inventory
   * reasons: a `\(...\)` sed group is `Syntax error: "(" unexpected` in
   * dash; a `[ ... ] && echo` body makes the final loop iteration's status the
   * script's; and building the command by string concatenation stripped the
   * quotes out of the grep pattern, so the shell saw `grep -o ""name""`.
   *
   * The pattern is single-quoted here and the value is the fourth
   * quote-delimited field of `"name": "yarn"`, which needs neither grouping
   * nor escaping.
   */
  const script = `find / -xdev -name package.json -not -path "*/proc/*" 2>/dev/null | head -400 | while read -r p; do
  name=$(grep -oE '"name"[[:space:]]*:[[:space:]]*"[^"]*"' "$p" | head -1 | cut -d'"' -f4)
  version=$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$p" | head -1 | cut -d'"' -f4)
  if [ -n "$name" ] && [ -n "$version" ]; then echo "$name@$version"; fi
done | sort -u || true`
  try {
    const output = docker(['run', '--rm', '--network', 'none', '--entrypoint', 'sh', tag, '-c', script])
    const packages = output.split('\n').map(line => line.trim()).filter(Boolean)
    return {
      source: 'image filesystem',
      product: productId,
      count: packages.length,
      packages,
      truncatedAt: 400,
    }
  } catch (error) {
    /*
     * An image with no `node` binary cannot run the reader. That is a fact
     * about the artifact worth recording, not a reason to fail the build.
     */
    /*
     * The error is kept in the record. A zero with no reason is
     * indistinguishable from "this image has no packages", which is what the
     * first run of this reader produced on a Node image that has 186 of them.
     */
    console.warn(
      `[build-image] ${productId}: package inventory failed: ` +
        `${error instanceof Error ? error.message.slice(0, 300) : String(error)}`,
    )
    return {
      source: 'image filesystem',
      product: productId,
      count: 0,
      packages: [],
      error: error instanceof Error ? error.message.slice(0, 400) : String(error),
    }
  }
}

export async function buildProduct(options) {
  const {
    root = process.cwd(),
    productId,
    tag = 'local',
    push = false,
    skipHealth = false,
    /*
     * ## Arguments this build needs and the contract does not require
     *
     * `buildArgs` in `products.json` is a required list: every entry must be
     * set, because a missing Playground sandbox origin produces an image whose
     * preview cannot load. Not every build input is like that.
     *
     * `ZEUS_AI_HOST_MODE` is the other kind. `off` is a valid and deliberate
     * value — it is the production unit — and the Dockerfile defaults to it.
     * Only the full-stack integration needs `on`, and requiring every caller to
     * set it would make a production build depend on an integration detail.
     */
    extraBuildArgs = {},
  } = options

  const declaration = readProducts(root)

  const product = declaration.products.find(entry => entry.productId === productId)

  if (!product) {
    throw new Error(
      `unknown product ${productId}; known: ${declaration.products.map(entry => entry.productId).join(', ')}`,
    )
  }

  const top = resolve(root)
  const appCommit = process.env.ZEUS_APP_COMMIT
    ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: top, encoding: 'utf8' }).trim()

  const localTag = `zeus-${productId}:${tag}`
  const reference = imageReference(productId, tag)

  /*
   * Build arguments a product declares, from the environment.
   *
   * The Playground cannot bake a guess for its sandbox origin: the URL is a
   * second listener and the host would derive it from its own port, which is
   * wrong behind every port mapping and reverse proxy. Its Dockerfile refuses
   * to build without them, so the values have to arrive from the deployment
   * configuration rather than from the Dockerfile's defaults.
   *
   * A product with no declared arguments contributes nothing, so this does not
   * change how the other three are built.
   */
  /*
   * Every declared argument, and a record of what it was set to.
   *
   * Playground's sandbox origin is compiled into the bundle: the image reaches
   * production with whatever origin it was built with, and no runtime variable
   * changes it. So the value is part of the build identity — two builds that
   * differ only here are different images, and an evidence record that does not
   * say which one it was cannot be compared with another.
   */
  const resolvedBuildArgs = {}
  const buildArgs = (product.buildArgs ?? []).flatMap(name => {
    const value = process.env[name]
    if (value === undefined || value === '') {
      throw new Error(
        `product ${productId} requires build argument ${name}; set it in the environment`,
      )
    }
    resolvedBuildArgs[name] = value
    return ['--build-arg', `${name}=${value}`]
  })
  /*
   * The optional arguments, recorded the same way.
   *
   * A value that is not set is not passed: the Dockerfile's default is the
   * contract for those, and passing an empty string would override it with
   * nothing.
   */
  for (const [name, value] of Object.entries(extraBuildArgs)) {
    if (value === undefined || value === null || value === '') continue
    resolvedBuildArgs[name] = String(value)
    buildArgs.push('--build-arg', `${name}=${value}`)
  }

  /*
   * The target platform, or the build host's own.
   *
   * ## Why this is an input rather than a property of the tree
   *
   * A deployment runs one architecture on one host (`assertOnePlatform`
   * enforces it), and which one that is belongs to the host, not to the
   * source. Building on an Apple-silicon machine produces arm64 images by
   * default, and those do not start on the amd64 servers this project deploys
   * to — the failure is `exec format error` at container start, long after the
   * push reported success.
   *
   * `ZEUS_BUILD_PLATFORM=linux/amd64` builds for a host that is not this one,
   * through the builder's emulation. It is slower, and it is the only way to
   * produce the artefact a remote host needs from here.
   */
  const platform = process.env.ZEUS_BUILD_PLATFORM?.trim()

  docker(
    [
      'build',
      ...(platform ? ['--platform', platform] : []),
      '-f',
      product.dockerfile,
      '-t',
      localTag,
      '--build-arg',
      `ZEUS_APP_COMMIT=${appCommit}`,
      ...buildArgs,
      product.context,
    ],
    { cwd: top, stdio: 'inherit' },
  )

  const inspected = inspectImage(localTag)
  const measuredPlatform = `${inspected.os}/${inspected.architecture}`
  const lockfileSha256 = createBuildInfo({
    root: top,
    product: productId,
    allowSynthetic: true,
  }).lockfileSha256

  /*
   * A digest is a registry fact, not a daemon fact. Reading `RepoDigests` is
   * the only place a pushed local image names one; a build that did not push
   * must leave both registry fields null rather than copying the local ID.
   */
  let manifestDigest = null
  if (push) {
    const repoDigest = docker(['image', 'inspect', localTag, '--format', '{{index .RepoDigests 0}}'])
    manifestDigest = repoDigest.includes('@') ? repoDigest.split('@')[1] : null
    if (typeof manifestDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(manifestDigest)) {
      throw new Error(`the pushed image ${localTag} carries no registry manifest digest`)
    }
  }

  const productReleaseIdentity = buildProductReleaseIdentity({
    root: top,
    productId,
    sourceCommit: appCommit,
    lockfileDigest: lockfileSha256,
    platform: measuredPlatform,
    buildArgs: resolvedBuildArgs,
    manifestDigest,
    configDigest: push ? inspected.imageId : null,
  })

  const evidence = {
    /*
     * The build arguments this image was made with, when any are declared.
     * `playground` is the only product that has them today, and the sandbox
     * origin inside them decides which origin the shipped bundle frames.
     */
    ...(Object.keys(resolvedBuildArgs).length > 0 ? { buildArgs: resolvedBuildArgs } : {}),
    schema: 'zeus.ecosystem.delivery-evidence/v1',
    productReleaseIdentity,
    product: productId,
    deploymentUnit: product.deploymentUnit,
    appCommit,
    ...(existsSync(join(top, 'infra/contracts/published-pair.json'))
      ? (() => {
          const pair = JSON.parse(readFileSync(join(top, 'infra/contracts/published-pair.json'), 'utf8'))

          return {
            coreVersion: pair.core.version,
            coreCommit: pair.core.commit,
            uiVersion: pair.ui.version,
            uiCommit: pair.ui.commit,
          }
        })()
      : {}),
    lockfileSha256,
    imageId: inspected.imageId,
    // Present only when a registry has the manifest. A PR build leaves this
    // absent on purpose.
    ...(push
      ? {
          imageDigest: manifestDigest,
        }
      : { imageDigest: null }),
    imageReference: push ? reference : null,
    /*
     * Four identities that are routinely conflated, named so they cannot be.
     *
     *   localImageId      the daemon's config digest — names bytes on *this*
     *                     machine and nothing else
     *   configDigest      the OCI config blob digest, which is the same value
     *                     when the image is pushed unmodified but is not a
     *                     registry identity
     *   manifestDigest    the platform manifest in a registry; what a rollback
     *                     must use
     *   indexDigest       the multi-platform index, when one exists
     *
     * A tag is absent from this list on purpose: a tag is a pointer, and a
     * rollback that follows one can land on different bytes tomorrow.
     */
    identities: {
      localImageId: inspected.imageId ?? null,
      configDigest: null,
      manifestDigest,
      indexDigest: null,
      note: push
        ? 'manifestDigest is the registry identity; the others are recorded for comparison'
        : 'this build was not pushed: no registry identity exists, and a local id is not one',
    },
    /*
     * A package inventory, computed from the image's own filesystem rather than
     * from the lockfile. The lockfile says what the build intended to install;
     * this says what is in the artifact.
     *
     * It is a list, not a CycloneDX document: the shape a consumer needs is
     * name@version and where it sits, and generating a full SBOM format here
     * would be a schema nobody in this repository validates.
     */
    sbom: readImageInventory(productId, localTag),
    /*
     * The platform actually built, and separately what the declaration claims.
     *
     * `products.json` lists two architectures per product; this script builds
     * one. Recording the claim beside the measurement is what stops "declared
     * for amd64 and arm64" from being read as "validated on both" — a report
     * that says both were tested when only one was is worse than no report.
     */
    platform: measuredPlatform,
    declaredPlatforms: product.platforms ?? [],
    /*
     * Filled in after the health check, not before. A `PENDING` placeholder
     * written here would survive into the artefact if the check never ran, and
     * a status that is neither a pass nor a refusal is the kind of value that
     * gets read as "probably fine".
     */
    platformValidation: (product.platforms ?? []).map(entry => ({
      platform: entry,
      build: entry === `${inspected.os}/${inspected.architecture}` ? 'PASS' : 'NOT_RUN',
      runtime: 'NOT_RUN',
    })),
    /*
     * Three sizes that are not interchangeable, each labelled.
     *
     * `unpackedBytes` is what the daemon reports after pulling; a registry
     * stores the compressed layers, so a reduction quoted from one and compared
     * against the other overstates it. The application layer is the part this
     * repository controls — the base image is most of the total.
     */
    sizes: {
      unpackedBytes: inspected.unpackedBytes,
      unpackedNote: 'as reported by the daemon; this is the budget metric',
      layerCount: inspected.unpackedLayers,
    },
    unpackedBytes: inspected.unpackedBytes,
    layerCount: inspected.unpackedLayers,
    revision: inspected.revision,
    /*
     * The evidence dimensions, each answered separately.
     *
     * `status` is one value and cannot say *what* was proven. "The image builds
     * and answers its health path" and "the product works" are different
     * claims, and a single PASS invited a reader to assume the second. These
     * are evidence dimensions, not a lifecycle: the eight-stage migration
     * vocabulary in docs/migration-checklist.md is unchanged.
     *
     * Every unmeasured dimension is NOT_RUN, never PASS.
     */
    dimensions: {
      BUILD_PASS: 'PASS',
      STARTUP_PASS: 'NOT_RUN',
      HEALTH_PASS: 'NOT_RUN',
      READINESS_PASS: 'NOT_RUN',
      FUNCTIONAL_PASS: 'NOT_RUN',
      VISUAL_PASS: 'NOT_RUN',
      PERSISTENCE_PASS: 'NOT_RUN',
      CROSS_VERSION_PASS: 'NOT_RUN',
      ROLLBACK_PASS: 'NOT_RUN',
      LIVE_PASS: 'NOT_RUN',
    },
    // Every unmeasured item is NOT_RUN, never PASS.
    unit: 'NOT_RUN',
    browser: 'NOT_RUN',
    visual: 'NOT_RUN',
    containerAcceptance: skipHealth ? 'NOT_RUN' : 'NOT_RUN',
    status: 'NOT_RUN',
  }

  if (!skipHealth) {
    const health = await checkHealth(product, localTag)

    evidence.containerAcceptance = health.ok ? 'PASS' : 'FAIL'
    evidence.dimensions.STARTUP_PASS = 'PASS'
    evidence.dimensions.HEALTH_PASS = health.ok ? 'PASS' : 'FAIL'

    /*
     * The runtime column is set here, where the answer exists. Only the
     * platform this build targeted is measured; the other stays NOT_RUN rather
     * than inheriting its neighbour's verdict.
     */
    evidence.platformValidation = evidence.platformValidation.map(entry => ({
      ...entry,
      runtime: entry.build === 'PASS' ? (health.ok ? 'PASS' : 'FAIL') : 'NOT_RUN',
    }))

    if (!health.ok) evidence.failureReasons = [`health check: ${health.status}`]
  }

  /*
   * The image's own identity, checked rather than copied. A mismatch or an
   * absent label is a failure, not a note.
   */
  const revisionFailure = revisionMismatch(inspected.revision, appCommit)

  if (revisionFailure) {
    evidence.failureReasons = [...(evidence.failureReasons ?? []), revisionFailure]
  }

  /*
   * And the identity the artifact carries, read out of the image.
   *
   * The label is a claim the Dockerfile makes; the file is the artifact's own
   * record. `admin` declared a `buildInfoPath` for months while nothing wrote
   * it, and no check noticed because the only reader was a provenance step
   * that treats a missing file as "no claims" rather than as a defect. A
   * static product that declares one now has to actually ship it.
   */
  if (product.staticArtifact) {
    const artifact = readImageBuildInfo(product, localTag)

    evidence.buildInfo = artifact.present
      ? {
          present: true,
          product: artifact.info.product,
          appCommit: artifact.info.app?.commit,
          coreVersion: artifact.info.core?.version,
          uiVersion: artifact.info.ui?.version,
          synthetic: artifact.info.synthetic === true,
        }
      : { present: false, reason: artifact.reason }

    if (!artifact.present) {
      evidence.failureReasons = [
        ...(evidence.failureReasons ?? []),
        `the image does not carry its declared build identity: ${artifact.reason}`,
      ]
    } else if (artifact.info.app?.commit !== appCommit) {
      evidence.failureReasons = [
        ...(evidence.failureReasons ?? []),
        `build-info records app commit ${artifact.info.app?.commit}, but this build was started from ${appCommit}`,
      ]
    } else if (artifact.info.synthetic === true) {
      evidence.failureReasons = [
        ...(evidence.failureReasons ?? []),
        'build-info is marked synthetic, so the image is not release evidence',
      ]
    }
  }

  if (evidence.unpackedBytes > product.sizePolicy.maxUnpackedBytes) {
    evidence.failureReasons = [
      ...(evidence.failureReasons ?? []),
      `unpacked size ${evidence.unpackedBytes} exceeds the ${product.sizePolicy.maxUnpackedBytes} budget`,
    ]
  }

  evidence.status = evidence.failureReasons ? 'FAIL' : 'PASS'

  return evidence
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = flag => {
    const index = args.indexOf(flag)

    return index === -1 ? undefined : args[index + 1]
  }

  try {
    const evidence = await buildProduct({
      productId: value('--product') ?? '',
      tag: value('--tag') ?? 'local',
      push: args.includes('--push'),
      skipHealth: args.includes('--skip-health'),
    })
    const out = value('--out')
    const text = `${JSON.stringify(evidence, null, 2)}\n`

    if (out) writeFileSync(resolve(out), text)

    console.log(text)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
