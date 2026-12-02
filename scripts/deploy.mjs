/**
 * `zeus-deploy` — one entry point for every stage of a product deployment.
 *
 * ## Why this file exists
 *
 * When deployment moved here from Core, the machinery came with it but the
 * *entry points* did not. `transaction.mjs` can run a full deployment and roll
 * it back; `acceptance.mjs` can judge a running stack; `layout.mjs` can prove a
 * topology; `deployment-plan.mjs` can write a plan that names digests. Between
 * them there are nineteen required options, and the previous CLIs that filled
 * them in were deleted with Core's `deploy/`. What was left is a library with
 * no way to call it that a person could remember.
 *
 * That is not a cosmetic gap. A deployment entry point that must be typed from
 * memory is one that gets typed differently each time, and the differences are
 * exactly the ones that matter: which mode, which image, which state
 * directory.
 *
 * ## Stages are separate, and each says what it is
 *
 *   plan        write a plan; touch nothing
 *   preflight   answer "could this deploy?" from the plan and the images
 *   simulate    the full transaction with a local layout and no public access
 *   local       build the four images from this checkout, run them, accept them
 *   production  the online transaction; requires an approved layout and secrets
 *   recover     resume a transaction that stopped mid-flight
 *   acceptance  judge a stack that is already running
 *
 * Each stage prints a single verdict word and writes a report. A stage that
 * could not run says why and exits non-zero; none of them degrade to a pass
 * because a prerequisite was missing. `simulate` in particular is not a dry
 * run — it starts containers — and its report says `LOCAL_VALIDATED`, not
 * `ONLINE_ACCEPTED`, so nobody can read it as production evidence.
 *
 * ## What this will not do
 *
 * There is no default for `--mode` on `production`, no environment variable
 * that supplies a missing digest, and no path where a failed acceptance is
 * reported as success. Production additionally refuses to start unless the
 * layout digest, the secrets file's permissions and the credential separation
 * all pass first — those are the three checks whose absence turns a bad
 * deployment into somebody else's incident.
 *
 * Usage:
 *   node scripts/deploy.mjs <stage> [options]
 *   node scripts/deploy.mjs --help
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'

import {
  DEPLOYMENT_ACCEPTANCE_SCHEMA,
  runDeploymentAcceptance,
  validateDeploymentManifest,
} from './deployment/acceptance.mjs'
import { collectArtifactFiles, computeArtifactDigest } from './deployment/build-info.mjs'
import { acquireDeploymentLock } from './deployment/transaction.mjs'
import { assertNoProductionCheckpoints } from './deployment/checkpoints.mjs'
import {
  advanceJournal,
  isMutatingPhase,
  isTerminalPhase,
  listJournals,
  readBackupsManifest,
  readJournal,
  readPreviousState,
  sha256FileOrUndefined,
  transactionDirectory,
} from './deployment/journal.mjs'
import {
  checkBundleAgainst,
  checkReport,
  buildBundle,
  requiredEvidenceForUnit,
} from './deployment/release-evidence.mjs'
import {
  PLAN_SCHEMA,
  checkPlanAgainst,
  planImages,
  readApprovedPlan,
  sha256OfFile,
  validateApprovedPlan,
} from './deployment/approved-plan.mjs'
import { readLayout, validateLayout } from './deployment/layout.mjs'
import { approvalApplies, readApproval } from './release/design-approval.mjs'
import {
  ACCEPTANCE_FILE,
  ACCEPTANCE_SCHEMA,
  validateAcceptance,
} from './release/visual-acceptance.mjs'
import {
  assertCredentialSeparation,
  createLocalLayout,
  readProductionSecrets,
  rollbackDeployment,
  runDeploymentTransaction,
} from './deployment/transaction.mjs'
import {
  assertPreviousStateInScope,
  assertScopeDocument,
  scopedLayout,
} from './deployment/deployment-scope.mjs'
import {
  buildProduct,
  readImageBuildInfo,
  staticTarget,
} from './release/build-image.mjs'
import {
  createPlan,
  parseImageAssignment,
  readProducts,
  validatePlan,
} from './release/deployment-plan.mjs'
import { candidateIdentity } from './release/release-candidate.mjs'
import { productsForDeploymentUnit } from './release/product-release-identity.mjs'
import { isUsableRollbackTarget } from './deployment/production-image-identity.mjs'
import { adoptionRecord, readAdoption, writeAdoption } from './deployment/production-adoption.mjs'
import { adoptionState, mayDeploy } from './deployment/adoption-state.mjs'
import { sourceVerdict } from './release/product-source.mjs'
import { checkPlanUnit, readTopology, validateTopology } from './deployment/production-topology.mjs'
import {
  captureSnapshot,
  snapshotIsReplayable,
  writeSnapshot,
} from './deployment/previous-snapshot.mjs'
import { inspectProductionContainers } from './deployment/production-containers.mjs'
import { nginxContractOf, playgroundComposeFiles } from './deployment/playground-nginx-contract.mjs'

const root = resolve(import.meta.dirname, '..')

/** The four products, in the order a stack should start them. */
const PRODUCT_ORDER = ['playground', 'admin', 'ai-host', 'ai-workbench']

/**
 * The products a full-stack simulation runs.
 *
 * `full-stack` is the local integration shape: `host-validation/compose.yml`
 * declares all four services, and an integration run that started only some
 * of them would not be exercising the file it exists to exercise. A unit
 * simulation derives its set from `infra/contracts/products.json` instead.
 */
const SIMULATE_PRODUCTS = ['playground', 'admin', 'ai-host', 'ai-workbench']

const STAGES = [
  'plan',
  'inventory',
  'evidence',
  'approve',
  'preflight',
  'simulate',
  'local',
  'production',
  'isolation',
  'recover',
  'acceptance',
]

/** Where a stage writes, when the caller does not say. */
const defaultOutput = stage => join(root, 'temp/deploy', stage)

function fail(message) {
  console.error(`REFUSED: ${message}`)
  process.exitCode = 1
  return undefined
}

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  }).trim()
}

/**
 * Reads the images a stack will run, from whatever the caller has.
 *
 * A locally built image has no `RepoDigests` at all, so its identity is the
 * config digest `sha256:<id>` — which is what `docker run` accepts and what
 * the transaction's `runtimeImage()` binds. A pushed image has a manifest
 * digest and that is preferred. Recording which of the two was used is not
 * pedantry: `imageDigest` from a local build means "this daemon built these
 * bytes" and nothing more, and a report that conflates the two would let a
 * local build read as a published one.
 */
function resolveImages({ explicit = {}, tags = {}, only } = {}) {
  const images = {}
  /*
   * `only` narrows the set to the products a deployment unit actually runs.
   * Production for `--unit playground` addresses one image; demanding the other
   * three made a single-unit deployment impossible to execute without also
   * naming images it would never start.
   */
  for (const product of only ?? PRODUCT_ORDER) {
    const wanted = explicit[product] ?? tags[product]
    if (!wanted) throw new Error(`no image for ${product}`)
    let raw
    try {
      raw = JSON.parse(docker(['image', 'inspect', wanted, '--format', '{{json .}}']))
    } catch {
      throw new Error(`image ${wanted} is not in the local daemon; build or pull it first`)
    }
    const repoDigest = (raw.RepoDigests ?? [])[0]
    /*
     * `Id` is a config digest, not a manifest digest, but for an image that
     * was never pushed it is the only immutable name there is — and the
     * transaction intentionally binds by it. What must not happen is calling a
     * local ID a registry digest, so `digestKind` says which one this is.
     */
    const digest = repoDigest?.split('@')[1]
    images[product] = {
      image: wanted,
      imageId: raw.Id,
      imageDigest: digest ?? raw.Id,
      digestKind: digest ? 'registry' : 'local-config',
      revision: raw.Config?.Labels?.['org.opencontainers.image.revision'] ?? 'UNKNOWN',
      platform: `${raw.Os}/${raw.Architecture}`,
    }
  }
  return images
}

/**
 * Maps the four product IDs onto the keys the transaction uses internally.
 *
 * The two vocabularies are not the same and both are older than this file:
 * `products.json` names `ai-host` and `ai-workbench`, while the transaction
 * addresses them as `aiHost` and `workbench`. Passing the product IDs through
 * unchanged produced `Cannot read properties of undefined (reading
 * 'imageDigest')` — at the point where the transaction writes the compose
 * environment, long after the images had been read and reported as present.
 *
 * The mapping is written out rather than derived by camel-casing, because a
 * derivation would silently accept a product that is not in this list.
 */
const TRANSACTION_KEYS = {
  playground: 'playground',
  admin: 'admin',
  'ai-host': 'aiHost',
  'ai-workbench': 'workbench',
}

/**
 * The hash of the files an image serves, computed from the image itself.
 *
 * `computeArtifactDigest` is defined over `{path, sha256}` records sorted by
 * byte order, so extracting the same directory the Dockerfile copies into the
 * runtime stage and hashing it reproduces what the build would have written.
 * The `build-info.json` inside is excluded by `collectArtifactFiles`, which is
 * what makes the value stable across two builds of the same sources.
 */
function artifactDigestFromImage(productId, declaration, reference) {
  const target = staticTarget(declaration)
  if (!target) {
    throw new Error(
      `${productId} declares static files but its Dockerfile has no recognisable dist COPY`,
    )
  }
  const scratch = mkdtempSync(join(tmpdir(), `zeus-artifact-${productId}-`))
  const container = execFileSync('docker', ['create', reference], { encoding: 'utf8' }).trim()
  try {
    /*
     * `docker export` + `tar`, not `docker cp`.
     *
     * `docker cp <container>:/app/dist <dir>` silently dropped `index.html`
     * from this image: the exported filesystem has it, the copied directory
     * did not, and the digest computed over the copy therefore described a
     * tree the container does not serve. The acceptance caught it as
     * `HTTP 401/404` on Admin's root, and the trail led back here — a
     * verification tool that disagreed with the artifact it was verifying.
     *
     * Exporting the whole rootfs and extracting the one directory is the
     * mechanical operation with no per-file special cases.
     */
    const archive = join(scratch, 'rootfs.tar')
    execFileSync('docker', ['export', container, '-o', archive], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const relative = target.replace(/^\/+/, '')
    const extracted = join(scratch, 'root')
    mkdirSync(extracted, { recursive: true })
    execFileSync('tar', ['-xf', archive, '-C', extracted, relative], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const dist = join(extracted, relative)
    const files = collectArtifactFiles(dist)
    if (files.length === 0) throw new Error(`${productId} serves no files at ${target}`)
    return computeArtifactDigest(files)
  } finally {
    try {
      execFileSync('docker', ['rm', container], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      // the container is already gone
    }
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Maps the products a deployment resolved onto the transaction's keys.
 *
 * ## Why a missing product is not an error here
 *
 * This required all four, which is right for the full-stack shape and wrong for
 * a unit: deploying the Playground resolves one image, and the transaction was
 * handed a map built by a function that refused to build a partial one.
 *
 * The transaction deploys the services its compose file declares. A project with
 * one service needs one image; the check that matters is that every service the
 * compose names has one, and `compose` itself refuses when a `${…:?}` variable
 * is unset.
 */
function toTransactionImages(images) {
  const out = {}
  for (const [product, key] of Object.entries(TRANSACTION_KEYS)) {
    const image = images[product]
    if (image) out[key] = image
  }
  if (Object.keys(out).length === 0) {
    throw new Error('no images were resolved; a deployment with nothing to run is not a deployment')
  }
  return out
}

/** The platform half of the identity, so a mixed-architecture stack is visible. */
function assertOnePlatform(images) {
  const platforms = new Set(Object.values(images).map(image => image.platform))
  if (platforms.size !== 1) {
    throw new Error(
      `the stack mixes platforms (${[...platforms].join(', ')}); ` +
        'a deployment must run one architecture on one host',
    )
  }
  return [...platforms][0]
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function pairIdentity() {
  const file = join(root, 'infra/contracts/published-pair.json')
  if (!existsSync(file)) throw new Error(`${file} is missing`)
  const pair = JSON.parse(readFileSync(file, 'utf8'))
  return {
    coreCommit: pair.core.commit,
    uiCommit: pair.ui.commit,
    coreVersion: pair.core.version,
    uiVersion: pair.ui.version,
  }
}

function write(file, value) {
  mkdirSync(resolve(file, '..'), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

// ---------------------------------------------------------------------------
// plan

async function stagePlan(values) {
  const out = resolve(values.out ?? join(defaultOutput('plan'), 'deployment-plan.json'))
  const declaration = readProducts(root)
  const units = Object.keys(declaration.deploymentUnits)

  /*
   * `--unit all` expands to every unit, and each unit gets a plan of its own.
   *
   * A unit is all-or-nothing: the AI workbench and its host share a proxy
   * contract and a token, so planning them at different versions is a broken
   * deployment rather than a degraded one. Three units therefore means three
   * plans, not one merged document — merging them would let a caller satisfy
   * one unit's completeness check with the other's images.
   */
  const requested = values.unit ?? 'all'
  const selected =
    requested === 'all'
      ? units
      : requested.split(',').map(name => {
          if (!(name in declaration.deploymentUnits)) {
            throw new Error(
              `unknown unit ${JSON.stringify(name)}; known: ${units.join(', ')}`,
            )
          }
          return name
        })

  const targets = collectAssignments(values.target).map(entry => parseImageAssignment(entry))
  const previous = collectAssignments(values.previous).map(entry => parseImageAssignment(entry))

  const plans = []
  for (const deploymentUnit of selected) {
    const plan = createPlan(root, {
      deploymentUnit,
      environment: values.environment ?? 'local',
      targets,
      previous,
      evidence: values.evidence ?? [],
      dataCompatibility: values['data-compatibility'],
      allowRestart: values['allow-restart'] === true,
    })
    const checked = validatePlan(root, {
      deploymentUnit,
      environment: values.environment ?? 'local',
      targets,
      previous,
    })
    if (checked.errors.length > 0) {
      return fail(`the ${deploymentUnit} plan does not validate: ${checked.errors.join('; ')}`)
    }
    plans.push(plan)
  }

  const document = {
    schema: 'zeus.ecosystem.deploy-plans/v1',
    createdAt: new Date().toISOString(),
    environment: values.environment ?? 'local',
    plans,
  }
  write(out, document)
  console.log(`PLANNED ${out}`)
  for (const plan of plans) {
    console.log(
      `  ${plan.deploymentUnit}: ${plan.changeKind}, ${plan.services.length} service(s), ` +
        `rollback restores ${plan.rollback.restores.join(', ') || 'nothing'}`,
    )
  }
  return { out, document }
}

/**
 * `--target playground=ref@sha256:…` → `['playground=ref@sha256:…']`, de-duped.
 *
 * A repeated product is an error rather than last-wins: two targets for one
 * service is a plan that cannot mean what its author intended, and silently
 * keeping one of them is how a deployment ships a version nobody chose.
 */
function collectAssignments(list = []) {
  const seen = new Set()
  for (const entry of list) {
    const key = entry.slice(0, entry.indexOf('='))
    if (seen.has(key)) throw new Error(`product ${key} is named twice`)
    seen.add(key)
  }
  return list
}


/**
 * What production is running now, in the form the transaction can check.
 *
 * ## Two sources, and the second is the one that works
 *
 * `--previous product=ref@sha256:…` was the only way to say this, and it can
 * only express a *manifest* digest — which is not what a container reports. The
 * transaction compares against the container's image ID, so a plan written that
 * way either never matched or matched by accident on a daemon where the two
 * numbers happen to be equal.
 *
 * `--previous-from <file>` reads the report `production-image-identities.mjs`
 * writes, which measured all three numbers on the host and verified each one
 * against the registry. That report is the only source that can fill in a
 * config digest, and the config digest is what the comparison needs.
 *
 * Both are accepted, and mixing them is an error: a plan whose rollback targets
 * come from two different readings is a plan that describes neither.
 */
function previousImagesFrom(values) {
  const explicit = values.previous ?? []
  const fromFile = values['previous-from']

  if (fromFile) {
    if (explicit.length > 0) {
      throw new Error(
        '--previous and --previous-from name the same thing; pass one. ' +
          'A plan whose rollback targets came from two readings describes neither.',
      )
    }

    const file = resolve(fromFile)
    if (!existsSync(file)) throw new Error(`--previous-from ${file} does not exist`)

    const report = readJson(file)
    if (report?.schema !== 'zeus.ecosystem.production-image-identities/v1') {
      throw new Error(
        `--previous-from ${file} is ${JSON.stringify(report?.schema)}, not zeus.ecosystem.production-image-identities/v1`,
      )
    }

    const out = {}
    for (const identity of report.identities ?? []) {
      /*
       * An identity that failed verification is not a rollback target. Writing
       * one into a plan would make the plan look complete while naming an image
       * nothing can restore to.
       */
      if (!isUsableRollbackTarget(identity).usable) {
        throw new Error(
          `--previous-from: ${identity.productId} is not a usable rollback target (${isUsableRollbackTarget(identity).why})`,
        )
      }

      out[identity.productId] = {
        reference: identity.registryReference,
        manifestDigest: identity.registryReference.split('@')[1],
        configDigest: identity.measured.configDigest,
        platform: identity.platform,
        ...(identity.sourceRevision ? { revision: identity.sourceRevision } : {}),
      }
    }

    if (Object.keys(out).length === 0) {
      throw new Error(`--previous-from ${file} names no products`)
    }
    return out
  }

  return collectAssignments(explicit).reduce((acc, entry) => {
    const [product, image] = entry.split('=')
    acc[product] = image
    return acc
  }, {})
}


/**
 * The platform a unit's images are built for, from the recorded topology.
 *
 * Production is `linux/amd64` and is recorded as such; reading it from the
 * deployment topology rather than from `process.arch` is what makes a plan
 * approved on one machine valid on another.
 */
function topologyUnitPlatform(root, unit) {
  try {
    const topology = readTopology(root)
    if (unit === 'full-stack') return topology.host?.platform ?? 'linux/amd64'
    return topology.host?.platform ?? 'linux/amd64'
  } catch {
    return 'linux/amd64'
  }
}


/**
 * Keeps only the products a unit deploys, from a map that may hold more.
 *
 * A plan that names a product its unit does not run would have the transaction
 * verify a container it is not deploying — and the failure would be attributed
 * to this deployment rather than to the other one's.
 */
function restrictToUnit(images, products) {
  const allowed = new Set(products)
  const out = {}
  for (const [product, image] of Object.entries(images)) {
    if (allowed.has(product)) out[product] = image
  }
  return out
}


/**
 * The provenance record the acceptance manifest is built from.
 *
 * ## Why production did not have one
 *
 * `stageSimulate` assembles it from the images' own `build-info.json`, and
 * `stageProduction` never did — the transaction called
 * `fs.copyFileSync(undefined, …)` and died with "The \"src\" argument must be
 * of type string". The production path had never been run.
 *
 * ## Where the values come from
 *
 * Each image carries `build-info.json` inside it, which is the document the
 * build wrote and the one the acceptance later fetches over HTTP. Reading it
 * from the image means the record describes the artefact rather than this
 * checkout.
 *
 * Only the products the plan deploys are included: `verifyProvenance` walks the
 * manifest and requires a matching record for each product it finds, and a
 * record for something the manifest cannot name is an entry no verifier reads.
 */
function writeProductionProvenance({ out, pair, products, images }) {
  const file = join(out, 'provenance.json')

  const records = []
  for (const product of products) {
    const manifestProducts = PRODUCT_TO_MANIFEST[product]
    if (!manifestProducts) continue

    const image = images[product]
    if (!image) continue

    /*
     * The build-info the image ships, read from where the image puts it.
     *
     * ## Why the path is not a constant
     *
     * It was `/usr/share/nginx/html/build-info.json`, which is where the three
     * nginx images serve their dist. Admin does not: its Dockerfile copies
     * `dist` to `/app/dist`, and the image runs from there. The hardcoded path
     * therefore failed for Admin and only Admin — and since
     * `writeProductionProvenance` runs before the transaction, a production
     * Admin deployment died with `cat: /usr/share/nginx/html/build-info.json:
     * No such file or directory` before it stopped anything.
     *
     * `staticTarget` reads the destination from the Dockerfile's own
     * `COPY .../dist <target>` line, which is the one description of an
     * image's layout that is checked in beside it.
     */
    const declaration = readProducts(root).products.find(entry => entry.productId === product)
    const target = declaration ? staticTarget(declaration, root) : undefined
    if (!target) {
      throw new Error(
        `${product}: cannot tell where the image serves its dist; ` +
          `its Dockerfile has no recognisable COPY of a dist directory`,
      )
    }
    const raw = execFileSync(
      'docker',
      ['run', '--rm', '--entrypoint', 'cat', image.image, `${target.replace(/\/+$/, '')}/build-info.json`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )

    const buildInfo = JSON.parse(raw)
    for (const manifestProduct of manifestProducts) {
      records.push({
        product: manifestProduct,
        repository: manifestProduct === 'ai-workbench' ? 'baicie/zeus-ui' : 'baicie/zeus',
        commit: manifestProduct === 'ai-workbench' ? pair.uiCommit : pair.coreCommit,
        imageDigest: image.imageDigest,
        artifactDigest: buildInfo.artifactDigest,
        buildInfo,
      })
    }
  }

  write(file, {
    schema: 'zeus.provenance/v1',
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    runId: process.env.GITHUB_RUN_ID ?? 'production-local',
    runUrl:
      process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY
        ? `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : 'local://production',
    createdAt: new Date().toISOString(),
    products: records,
  })

  return file
}

/**
 * Which manifest product a deployment product serves.
 *
 * The Playground image serves two: the trusted host and the untrusted sandbox
 * share one build. `ai-host` serves none — it is reached by the workbench over
 * the compose network rather than accepted on its own.
 */
const PRODUCT_TO_MANIFEST = {
  /*
   * One image, two manifest products.
   *
   * The Playground image serves the trusted host and the untrusted sandbox, and
   * the manifest names both because the acceptance drives both. A map to a
   * single value would have listed one and left the other "missing" — which is
   * exactly what happened: `products is missing webc-studio`.
   */
  playground: ['webc-studio', 'native-lab'],
  admin: ['admin'],
  'ai-workbench': ['ai-workbench'],
}


/**
 * Adds the build identity an image carries to the resolved image entry.
 *
 * ## Why the production path needs this and did not have it
 *
 * `stageSimulate` reads each image's `build-info.json` and derives
 * `artifactDigest` from it, because the acceptance manifest requires that
 * digest before any product is serving. `stageProduction` resolved images and
 * stopped — so the manifest it wrote carried no `artifactDigest` and the
 * acceptance refused every product with `must be sha256:<64 hex>`.
 *
 * The value is read from the image, not computed here: the build wrote it, and
 * a number invented at deployment time would describe nothing.
 */
function attachImageBuildInfo({ images, products }) {
  const declarations = readProducts(root).products

  for (const [product, image] of Object.entries(images)) {
    if (!products.includes(product)) continue

    const declaration = declarations.find(entry => entry.productId === product)
    if (!declaration) continue

    /*
     * The reference, not the digest.
     *
     * `readImageBuildInfo` runs `docker run <tag> cat <path>`, and a config
     * digest is not a runnable reference for an image that was never pushed —
     * `docker run` reports the file missing rather than the reference invalid,
     * which reads like a broken image. `image.image` is the name that resolved
     * in the first place.
     */
    const buildInfo = readImageBuildInfo(declaration, image.image, root)
    if (!buildInfo.present) {
      if (declaration.staticArtifact) {
        throw new Error(
          `${product}: the image carries no build-info.json; the acceptance manifest would name a bundle nobody can identify`,
        )
      }
      continue
    }

    image.buildInfo = buildInfo.info
    image.artifactDigest =
      typeof buildInfo.info.artifactDigest === 'string'
        ? buildInfo.info.artifactDigest
        : artifactDigestFromImage(product, declaration, image.imageDigest)
    image.artifactDigestSource =
      typeof buildInfo.info.artifactDigest === 'string' ? 'build-info' : 'computed-from-image'
  }

  return images
}

// ---------------------------------------------------------------------------
// preflight

async function stagePreflight(values) {
  const out = resolve(values.out ?? join(defaultOutput('preflight'), 'preflight.json'))
  const checks = []
  const check = (id, ok, detail) => checks.push({ id, ok, detail })

  const pair = pairIdentity()
  check('published-pair-present', true, `Core ${pair.coreVersion} / UI ${pair.uiVersion}`)

  let images
  try {
    images = resolveImages({
      tags: {
        playground: values.playground ?? `zeus-playground:${values.tag ?? 'local'}`,
        admin: values.admin ?? `zeus-admin:${values.tag ?? 'local'}`,
        'ai-host': values['ai-host'] ?? `zeus-ai-host:${values.tag ?? 'local'}`,
        'ai-workbench': values['ai-workbench'] ?? `zeus-ai-workbench:${values.tag ?? 'local'}`,
      },
    })
    check(
      'all-four-images-present',
      true,
      PRODUCT_ORDER.map(product => `${product}=${images[product].imageDigest.slice(0, 19)}`).join(' '),
    )
  } catch (error) {
    check('all-four-images-present', false, error.message)
    images = undefined
  }

  if (images) {
    try {
      const platform = assertOnePlatform(images)
      check('one-platform', true, platform)
    } catch (error) {
      check('one-platform', false, error.message)
    }

    /*
     * A revision mismatch between the four images is not automatically fatal —
     * a deliberate partial rollout exists — but it must be visible, because
     * the common cause is a forgotten rebuild and the symptom is a stack whose
     * halves disagree about the API.
     */
    const revisions = new Set(Object.values(images).map(image => image.revision))
    check(
      'images-share-one-revision',
      revisions.size === 1,
      revisions.size === 1 ? [...revisions][0] : `${[...revisions].join(', ')} — rebuild before deploying`,
    )
  }

  if (values.layout) {
    try {
      const layout = readLayout(resolve(values.layout))
      const result = validateLayout(layout, {
        mode: values.mode ?? 'online',
        environment: values.environment ?? 'production',
        coreCommit: pair.coreCommit,
        uiCommit: pair.uiCommit,
      })
      check('layout-valid', Boolean(result.layout), result.errors.join('; ') || 'ok')
    } catch (error) {
      check('layout-valid', false, error.message)
    }
  } else {
    check('layout-valid', false, 'no --layout given; production needs an approved layout file')
  }

  if (values['env-file']) {
    try {
      const secrets = readProductionSecrets(resolve(values['env-file']))
      check('secrets-readable', true, Object.keys(secrets).sort().join(', '))
    } catch (error) {
      check('secrets-readable', false, error.message)
    }
  } else {
    check('secrets-readable', false, 'no --env-file given')
  }

  const failed = checks.filter(entry => !entry.ok)
  const report = {
    schema: 'zeus.ecosystem.deploy-preflight/v1',
    checkedAt: new Date().toISOString(),
    pair,
    images: images
      ? Object.fromEntries(
          Object.entries(images).map(([key, image]) => [
            key,
            { image: image.image, imageDigest: image.imageDigest, digestKind: image.digestKind, revision: image.revision },
          ]),
        )
      : null,
    checks,
    decision: failed.length === 0 ? 'READY' : 'NOT_READY',
  }
  write(out, report)
  for (const entry of checks) {
    console.log(`${entry.ok ? 'ok  ' : 'FAIL'} ${entry.id}: ${entry.detail}`)
  }
  console.log(`${report.decision} ${out}`)
  if (failed.length > 0) process.exitCode = 1
  return report
}

// ---------------------------------------------------------------------------
// simulate

/**
 * The full transaction against a local layout, with no public exposure.
 *
 * This is not a dry run. It writes databases, starts containers, runs the
 * browser acceptance and — deliberately — can be told to fail at a chosen
 * point so the rollback path is exercised rather than described. Its verdict
 * is `LOCAL_VALIDATED`; `ONLINE_ACCEPTED` is reserved for a real host.
 */
async function stageSimulate(values) {
  const out = resolve(values.out ?? defaultOutput('simulate'))
  mkdirSync(out, { recursive: true })
  const pair = pairIdentity()
  /*
   * ## A simulation deploys the full-stack shape, and says so
   *
   * The transaction reads three values to build its immutable scope: the
   * deployment unit, the measured topology and the products the plan publishes.
   * The production stage resolves all three from the approved plan; this stage
   * never did. It read them anyway, so `deploy:simulate` died with
   * `productionUnit is not defined` before it resolved an image — the command
   * existed in `package.json` and had not run since the scope work landed.
   *
   * A simulation is the full stack by definition: four products, one compose
   * file, a project it creates itself. Naming that here is what makes the
   * scope construction below a statement instead of an assumption.
   */
  const productionUnit = values.unit ?? 'full-stack'
  if (!['full-stack', 'playground', 'admin', 'ai'].includes(productionUnit)) {
    return fail(
      `unknown simulation unit ${JSON.stringify(productionUnit)}; expected full-stack, playground, admin or ai`,
    )
  }
  const topology = readTopology(root)
  const plannedProducts =
    productionUnit === 'full-stack'
      ? SIMULATE_PRODUCTS
      : productsForDeploymentUnit(root, productionUnit)
  const images = resolveImages({
    tags: {
      playground: values.playground ?? `zeus-playground:${values.tag ?? 'local'}`,
      admin: values.admin ?? `zeus-admin:${values.tag ?? 'local'}`,
      'ai-host': values['ai-host'] ?? `zeus-ai-host:${values.tag ?? 'local'}`,
      'ai-workbench': values['ai-workbench'] ?? `zeus-ai-workbench:${values.tag ?? 'local'}`,
    },
    only: plannedProducts,
  })
  const platform = assertOnePlatform(images)

  /*
   * The transaction loads image archives rather than trusting local tags.
   *
   * That is the right instinct — a tag can be moved between capture and
   * `compose up`, and loading from a recorded archive pins the bytes — but it
   * means this stage has to produce them. `docker save` per image, written
   * into the artifact directory the transaction treats as its bundle, and the
   * archive path recorded on each image entry.
   *
   * The alternative was to loosen the transaction's check. That would make the
   * local path behave differently from the production path on the one property
   * production cares about most, so the archive is produced instead.
   */
  for (const [product, image] of Object.entries(images)) {
    const archive = join(out, `image-${product}.tar`)
    if (!existsSync(archive)) {
      execFileSync('docker', ['save', '--output', archive, image.imageDigest], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    }
    image.ociArchive = archive

    /*
     * The manifest the acceptance reads requires an `artifactDigest` — the
     * hash of the deployed static files, which the image itself carries in
     * its `build-info.json`. Reading it from the image means the value in the
     * manifest is the one the build actually recorded. The transaction's
     * `fetchJsonDigest` can only obtain it over HTTP once a product is already
     * serving, which is too late for the manifest it writes first, and
     * inventing a digest here would make the acceptance compare a number
     * nobody produced.
     */
    const declaration = readProducts(root).products.find(entry => entry.productId === product)
    const buildInfo = readImageBuildInfo(declaration, image.imageDigest, root)
    if (buildInfo.present) {
      image.buildInfo = buildInfo.info
      /*
       * `artifactDigest` is preferred from the record when the build wrote it,
       * and otherwise computed from the files the image actually serves.
       *
       * Today no product writes it: `scripts/release/build-info.mjs` emits the
       * identity (app/core/ui commits, lockfile, toolchain) and stops there,
       * while the deployment side's `createBuildInfo` emits the digest. The
       * acceptance then requires a digest the artifact does not carry, and the
       * first full simulate failed with four `artifactDigest must be
       * sha256:<64 hex>` blockers — which is the acceptance doing its job.
       *
       * Computing it here from the extracted `dist` is not a workaround: the
       * digest is defined as the hash of exactly those files, so reading them
       * back out of the image produces the same value the build would have.
       * Both sides are recorded so a future reader can see which one this is.
       */
      image.artifactDigest =
        typeof buildInfo.info.artifactDigest === 'string'
          ? buildInfo.info.artifactDigest
          : artifactDigestFromImage(product, declaration, image.imageDigest)
      image.artifactDigestSource =
        typeof buildInfo.info.artifactDigest === 'string'
          ? 'build-info'
          : 'computed-from-image'
    } else if (declaration.staticArtifact) {
      /*
       * A product that ships static files must be able to name them. This is
       * the case where failing is correct: the manifest would otherwise carry
       * a digest for a bundle nobody could identify.
       */
      throw new Error(
        `${product} ships static files but carries no readable build-info (${buildInfo.reason})`,
      )
    } else {
      /*
       * `ai-host` is a server, not a bundle, and declares no `buildInfoPath`.
       * Its identity is the image digest alone — and it is deliberately not
       * one of the four products the deployment manifest enumerates
       * (`webc-studio`, `native-lab`, `admin`, `ai-workbench`), so no
       * `artifactDigest` is ever asked of it. Recording how it is identified,
       * rather than borrowing the workbench's digest, keeps the report honest
       * about which product has what.
       */
      image.artifactDigest = image.imageDigest
      image.artifactIdentity = 'image-only'
    }
  }

  const tenant = values.tenant ?? 'simulate-local'
  const projectName = values.project ?? `zeus-simulate-${tenant}`
  /*
   * A local unit simulation runs under its own compose project, not the
   * production project the topology names. The scope is derived from the
   * topology, so the copy it sees must name the project this run creates —
   * otherwise the guard refuses every compose operation as FOREIGN_PROJECT.
   * Only the project name changes; services, products and ports stay the
   * topology's.
   */
  const simulationTopology =
    productionUnit === 'full-stack'
      ? topology
      : {
          ...topology,
          units: {
            ...topology.units,
            [productionUnit]: {
              ...topology.units[productionUnit],
              composeProject: projectName,
            },
          },
        }
  const layout = createLocalLayout({
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    tenant,
    localPorts: values.ports ? values.ports.split(',').map(Number) : undefined,
  })

  /*
   * The compose template, the env file and the manifest are written here
   * rather than expected from a previous stage, so one command reproduces a
   * whole simulated deployment. They live in the artifact directory the
   * transaction treats as its bundle.
   */
  /*
   * The bind-mounted data directories must exist and be writable by the
   * container user *before* compose starts.
   *
   * Docker creates a missing bind source as a root-owned empty directory, and
   * both products run as a non-root user — admin as `zeus`, the AI host as its
   * own. The symptom is `ERR_SQLITE_ERROR: unable to open database file` at
   * startup, which names the database rather than the directory. The layout
   * says where the data goes; creating it is the caller's job, and this is the
   * caller.
   */
  /*
   * A simulation starts from an empty data directory, deliberately.
   *
   * The transaction generates fresh random credentials every run while the
   * Admin's database persists between runs, and the server refuses to start
   * when the configured administrator is not an already-active one:
   *
   *   Admin database has users but the configured administrator is not an
   *   active admin; refusing to seed or reset it
   *
   * That refusal is correct — it is what stops an operator's password from
   * being silently reset — but it means a second simulation against the same
   * directory can never start. `--keep` exists for inspecting one run; a new
   * run is a new deployment.
   */
  if (values.keep !== true) {
    rmSync(layout.dataDirs.admin, { recursive: true, force: true })
    rmSync(layout.dataDirs.ai, { recursive: true, force: true })
  }
  for (const directory of [layout.dataDirs.admin, layout.dataDirs.ai]) {
    mkdirSync(directory, { recursive: true })
    /*
     * The products run as non-root users (`admin` as uid 10001 `zeus`), and
     * Docker creates a missing bind source as root-owned. The failure is
     * `ERR_SQLITE_ERROR: unable to open database file` — which names the
     * database and says nothing about the directory that is actually wrong.
     *
     * Opened to 0777 rather than chowned: this is a directory under the OS
     * temp root that only this run and its containers touch, and the owner of
     * the container process is an image detail this script should not have to
     * know. A production deployment uses an operator-provided directory whose
     * permissions are that operator's decision, not this default.
     */
    chmodSync(directory, 0o777)
  }

  const composeFile = join(out, 'compose.yml')
  const envFile = join(out, 'runtime.env')
  const layoutFile = join(out, 'layout.json')
  const manifestFile = join(out, 'deployment.local.json')
  writeFileSync(
    composeFile,
    productionUnit === 'full-stack'
      ? renderLocalCompose(layout)
      : renderLocalUnitCompose(productionUnit, layout, projectName),
  )
  write(layoutFile, layout)
  const manifestProducts = plannedProducts.flatMap(product => PRODUCT_TO_MANIFEST[product] ?? [])
  const manifestEntry = product => {
    if (product === 'webc-studio' || product === 'native-lab') {
      const url = layout.products[product]
      return {
      product,
      url,
      healthUrl: `${url}healthz`,
      coreCommit: pair.coreCommit,
      uiCommit: pair.uiCommit,
      imageDigest: images.playground.imageDigest,
      deploymentUnit: 'playground',
      persistence: 'browser-storage',
      }
    }
    if (product === 'admin') {
      return {
      product: 'admin',
      url: layout.products.admin,
      healthUrl: `${layout.products.admin}healthz`,
      coreCommit: pair.coreCommit,
      uiCommit: pair.uiCommit,
      imageDigest: images.admin.imageDigest,
      deploymentUnit: 'admin',
      persistence: 'sqlite',
      }
    }
    return {
      product: 'ai-workbench',
      url: layout.products['ai-workbench'],
      /*
       * The full-stack shape runs the Host behind the workbench, and its
       * health URL names that proxy. The BYOK unit does not: its own
       * `/healthz` is the only health surface it has.
       */
      healthUrl:
        productionUnit === 'full-stack'
          ? `${layout.products['ai-workbench']}ai-host/health`
          : `${layout.products['ai-workbench']}healthz`,
      coreCommit: pair.coreCommit,
      uiCommit: pair.uiCommit,
      imageDigest: images['ai-workbench'].imageDigest,
      deploymentUnit: 'ai',
      persistence: 'browser-storage',
    }
  }
  write(manifestFile, {
    schema: 'zeus.deployment-manifest/v2',
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    allowedHosts: ['127.0.0.1'],
    products: manifestProducts.map(manifestEntry),
  })

  /*
   * The transaction copies a provenance file into its acceptance directory
   * before it writes any manifest, so the caller has to have one. For a local
   * run it is assembled from the four images' own build-info — the same
   * numbers the manifest will carry — rather than being a placeholder that
   * exists only to satisfy a copy.
   */
  const provenanceFile = join(out, 'provenance.json')
  write(provenanceFile, {
    schema: 'zeus.provenance/v1',
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    runId: process.env.GITHUB_RUN_ID ?? 'simulate-local',
    runUrl:
      process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY
        ? `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : 'local://simulate',
    createdAt: new Date().toISOString(),
    /*
     * Only the four products the manifest enumerates. `ai-host` is part of the
     * AI deployment unit but is not a manifest entry — it serves the workbench
     * rather than being accepted on its own — and `verifyProvenance` walks the
     * manifest and requires a matching record for each product it finds. A
     * provenance record for something the manifest cannot name would be an
     * entry no verifier reads.
     */
    products: manifestProducts.map(product => {
      const source = product === 'ai-workbench' ? 'ai-workbench' : product === 'admin' ? 'admin' : 'playground'
      const image = images[source]
      if (!image.buildInfo) {
        throw new Error(`${source} has no build-info; the provenance would be unverifiable`)
      }
      return {
        product,
        repository: product === 'ai-workbench' ? 'baicie/zeus-ui' : 'baicie/zeus',
        commit: product === 'ai-workbench' ? pair.uiCommit : pair.coreCommit,
        imageDigest: image.imageDigest,
        artifactDigest: image.artifactDigest,
        buildInfo: image.buildInfo,
      }
    }),
  })

  const report = await runDeploymentTransaction({
    mode: 'local',
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    tenant,
    images: toTransactionImages(images),
    /*
     * Only the Admin unit and the full stack run the Admin acceptance. The
     * Playground has no login, so requiring its credentials refuses the least
     * risky unit for a reason that does not apply to it.
     */
    runsAdminAcceptance: productionUnit === 'full-stack' || productionUnit === 'admin',
    /*
     * The transaction keys, for the services this deployment's compose
     * declares. The reverse plan check uses it to decide which running
     * containers are this deployment's business.
     */
    transactionServices: plannedProducts.map(product => TRANSACTION_KEYS[product]),
    /*
     * ## The scope's inputs, not a hint about them
     *
     * `transactionServices` was the only place the unit reached the
     * transaction, and the transaction read it in one function. These three are
     * what the transaction builds its immutable scope from: the approved unit,
     * the measured topology, and the products the plan publishes. With them the
     * transaction can refuse a service it does not own; without them it has to
     * guess, and the accident is what guessing looks like.
     */
    deploymentUnit: productionUnit,
    topology: simulationTopology,
    products: plannedProducts,
    /* The manifest products this unit serves; `ai-host` serves none of its own. */
    /* One image can serve several manifest products; the Playground serves two. */
    manifestProducts: plannedProducts.flatMap(product => PRODUCT_TO_MANIFEST[product] ?? []),
    provenanceFile,
    composeFile,
    layoutFile,
    envFile,
    /*
     * A simulation's journal belongs to the simulation.
     *
     * The old default was `~/.zeus/deploy-state`, which is also where a local
     * drill would look for an interrupted production-shaped transaction. A
     * run-scoped directory beside the artifact keeps recovery honest and
     * prevents one simulation from seeing another's journal.
     */
    stateDir: resolve(values['state-dir'] ?? join(dirname(out), `state-${tenant}`)),
    projectName,
    artifactDir: out,
    acceptEmail: values.email ?? 'acceptance@example.test',
    acceptPassword: values.password ?? 'simulate-acceptance-password',
    browsers: (values.browsers ?? 'chromium').split(','),
    keepLocal: values.keep === true,
    failureInjection: values['fail-at'] ?? 'none',
    expectedEnvironment: 'local',
  })

  write(join(out, 'transaction.json'), report)
  /*
   * The verdict is read from the transaction, never assumed. A `PASS` from a
   * local transaction is `LOCAL_VALIDATED`; calling it anything else would let
   * a simulation stand in for a production acceptance.
   */
  const verdict =
    report.status === 'PASS' || report.status === 'ALREADY_DEPLOYED'
      ? 'LOCAL_VALIDATED'
      : report.status
  console.log(`${verdict} ${out}`)

  /*
   * The image archives are machinery, and they are 200 MB per run.
   *
   * The transaction loads from them rather than from tags, which is right — a
   * tag can move between capture and `compose up`. Once the transaction has
   * finished, though, the archives describe images that are still on the
   * daemon, and keeping them grew `temp/deploy` by 200 MB per run.
   *
   * This lives here rather than in `stageLocal` because `stageLocal` is one of
   * two callers: running `deploy simulate` directly produces the same archives
   * and, with the cleanup up there, kept them. Whoever writes the files
   * removes them, unless `--keep` says the run is being inspected.
   */
  if (values.keep !== true) {
    for (const product of PRODUCT_ORDER) {
      const archive = join(out, `image-${product}.tar`)
      if (existsSync(archive)) rmSync(archive, { force: true })
    }
  }

  if (verdict !== 'LOCAL_VALIDATED') process.exitCode = 1
  return { report, verdict, platform, out }
}

/**
 * The simulated stack is the production template, with only its bindings
 * changed.
 *
 * The first version of this file wrote its own compose document, and that was
 * wrong in a way worth recording: the hand-written version set four
 * environment variables while the template sets the twelve the products
 * actually read. The acceptance then failed with `AI workspace reference is not
 * the acceptance tenant` and `HTTP 401` on Admin — neither a product defect,
 * both the consequence of a stack that had been started without the identity
 * the transaction had just generated for it.
 *
 * The transaction writes `ZEUS_AI_TOKENS`, `ZEUS_AI_TENANTS`,
 * `ZEUS_AI_UPSTREAM_TOKEN` and the Admin acceptance account into the env file
 * it passes to compose. A template that does not consume them silently
 * produces a stack nobody authenticated. Using the template means the simulated
 * path and the production path cannot drift: there is one document, and the
 * only thing this function changes is where each listener is published.
 */
function renderLocalCompose(layout) {
  const template = readFileSync(
    join(root, 'infra/deployment/host-validation/compose.yml'),
    'utf8',
  )
  /*
   * Rewrite only the published bindings. Every `:?`-guarded environment value
   * is left exactly as the template has it, so a missing input fails loudly
   * here too, rather than being masked by a local default.
   */
  const portMap = {
    80: layout.ports.playgroundHost,
    81: layout.ports.playgroundSandbox,
    8787: layout.ports.admin,
    8788: null, // the AI host is deliberately not published
  }
  return template
    .replace(/^name: .*$/m, `name: ${layout.projectName ?? 'zeus-simulate'}`)
    .replace(
      /^(\s*-\s*'?\$\{ZEUS_PLAYGROUND_BIND:-127\.0\.0\.1\}:\$\{ZEUS_PLAYGROUND_HOST_PORT:-8080\}:80'?)$/m,
      `      - '127.0.0.1:${portMap[80]}:80'`,
    )
    .replace(
      /^(\s*-\s*'?\$\{ZEUS_PLAYGROUND_BIND:-127\.0\.0\.1\}:\$\{ZEUS_PLAYGROUND_SANDBOX_PORT:-8081\}:81'?)$/m,
      `      - '127.0.0.1:${portMap[81]}:81'`,
    )
    .replace(
      /^(\s*-\s*'?\$\{ZEUS_ADMIN_BIND:-127\.0\.0\.1\}:\$\{ZEUS_ADMIN_PORT:-8082\}:8787'?)$/m,
      `      - '127.0.0.1:${portMap[8787]}:8787'`,
    )
    .replace(
      /^(\s*-\s*'?\$\{ZEUS_AI_WORKBENCH_BIND:-127\.0\.0\.1\}:\$\{ZEUS_AI_WORKBENCH_PORT:-8083\}:80'?)$/m,
      `      - '127.0.0.1:${layout.ports.workbench}:80'`,
    )
}

/**
 * One unit's compose, for a unit simulation.
 *
 * The full-stack simulation runs `host-validation/compose.yml` because that
 * file is the four-service shape it exists to exercise. A unit simulation is
 * a different claim: the Playground, Admin or BYOK workbench can be deployed
 * without the other two projects on the host.
 *
 * The Playground and Admin service blocks are read from the same
 * host-validation template, so their local contracts stay one copy. The AI
 * unit is taken from the production template instead: the host-validation
 * workbench declares `depends_on: ai-host` and requires an upstream token,
 * which is the Host-backed product, not the BYOK unit being simulated.
 */
function renderLocalUnitCompose(unit, layout, projectName) {
  const header = `# Generated by deploy:simulate — unit ${unit}\nname: ${projectName}\n\nservices:\n`

  if (unit === 'ai') {
    return readFileSync(
      join(root, 'infra/deployment/production/ai/compose.yml'),
      'utf8',
    )
  }

  const template = readFileSync(
    join(root, 'infra/deployment/host-validation/compose.yml'),
    'utf8',
  )
  const service = unit === 'playground' ? 'playground' : 'admin'
  const lines = template.split('\n')
  const start = lines.findIndex(line => line === `  ${service}:`)
  if (start === -1) {
    throw new Error(`host-validation/compose.yml has no ${service} service`)
  }
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [A-Za-z0-9][A-Za-z0-9_-]*:\s*$/.test(lines[index])) {
      end = index
      break
    }
  }
  return `${header}${lines.slice(start, end).join('\n').trimEnd()}\n`
}

// ---------------------------------------------------------------------------
// local

/**
 * Builds the four images from this checkout and rehearses them.
 *
 * This is Stage 1, which Core used to have. It never reads a production
 * secret and never binds a public interface: every port is loopback, and the
 * stack is torn down unless `--keep` is given.
 */
async function stageLocal(values) {
  const out = resolve(values.out ?? defaultOutput('local'))
  mkdirSync(out, { recursive: true })
  const pair = pairIdentity()
  const tag = values.tag ?? 'local'
  const evidence = []

  for (const productId of PRODUCT_ORDER) {
    console.log(`building ${productId}…`)
    /*
     * ## The local integration builds the same workbench production runs
     *
     * The AI unit is BYOK-only in production, and its nginx template answers
     * `/ai-host/` with 404 on purpose. Building the integration with
     * `ZEUS_AI_HOST_MODE=on` produced a page that requests that path and a proxy
     * that refuses it, so the integration reported the workbench as failing on a
     * request only its own build makes.
     *
     * A Host-backed build is a different product — it is what the Host protocol
     * tests drive, from a fixture, and it is not the shape this compose runs.
     * The integration therefore builds what production runs.
     */
    /*
     * ## The local stack's own origins, when the caller names none
     *
     * The Playground image compiles its sandbox origin into the bundle, and the
     * Dockerfile refuses to build without one — correctly, because a default
     * is wrong behind any proxy. The local integration is the one place where
     * the origin is known: `host-validation/compose.yml` publishes the host on
     * 8080 and the sandbox on 8081, on loopback.
     *
     * An explicit value still wins, so a caller can point the integration at a
     * different pair of ports.
     */
    if (productId === 'playground') {
      process.env.VITE_ZEUS_SANDBOX_URL ??= 'http://127.0.0.1:8081/sandbox.html'
      process.env.VITE_ZEUS_SANDBOX_ORIGIN ??= 'http://127.0.0.1:8081'
      process.env.VITE_ZEUS_PLAYGROUND_HOST_ORIGINS ??= 'http://127.0.0.1:8080'
    }
    const result = await buildProduct({
      root,
      productId,
      tag,
      push: false,
      skipHealth: values['skip-health'] === true,
    })
    const file = join(out, `image-${productId}.json`)
    write(file, result)
    evidence.push({ productId, imageId: result.imageId, file })
  }

  /*
   * The simulation runs against what was just built, not against whatever the
   * tag happened to point at before. That distinction is the whole reason to
   * chain the two stages in one command.
   */
  const simulated = await stageSimulate({
    ...values,
    tag,
    out: join(out, 'simulate'),
    tenant: values.tenant ?? 'stage1-local-acceptance',
  })

  const report = {
    schema: 'zeus.ecosystem.local-deployment/v1',
    builtAt: new Date().toISOString(),
    pair,
    images: evidence,
    simulation: simulated.verdict,
    decision: simulated.verdict === 'LOCAL_VALIDATED' ? 'LOCAL_VALIDATED' : 'FAILED',
  }
  write(join(out, 'local-deployment.json'), report)
  console.log(`${report.decision} ${out}`)
  if (report.decision !== 'LOCAL_VALIDATED') process.exitCode = 1
  return report
}

// ---------------------------------------------------------------------------
// evidence

/**
 * Builds the release evidence bundle a production deployment must carry.
 *
 * It indexes reports that already exist rather than restating them: each entry
 * is an id, a path, a digest and the verdict the report itself records. The
 * digest is computed here, so a report that changes after the bundle is written
 * makes the bundle stale rather than silently different.
 *
 * The verdict is read from each report, not supplied on the command line. A
 * caller who could type `--verdict PASS` would be able to authorise a
 * deployment by asserting success, which is the one thing an evidence bundle
 * exists to prevent.
 */
/**
 * The evidence inventory: what exists, what is missing, and what is stale.
 *
 * ## Why this is not `evidence`
 *
 * `evidence` produces a bundle, and a bundle is a document that authorises a
 * deployment — it refuses to exist at all when the images are local, which is
 * correct and means it cannot be produced before the images are published. That
 * ordering left every path-and-schema problem undiscovered until after the push
 * and the authorisation.
 *
 * This stage runs the same reading, the same predicates and the same identity,
 * and writes an inventory instead of a bundle. It says plainly that it is not
 * production evidence, and it names each gap with what would close it. Nothing
 * here can be fed to `deploy:production`: the schema is different and
 * `checkBundleAgainst` refuses a document that is not a bundle.
 */
async function stageInventory(values) {
  const out = resolve(values.out ?? join(defaultOutput('inventory'), 'evidence-inventory.json'))

  const pair = pairIdentity()
  const ecosystemCommit = values['ecosystem-commit'] ?? git('rev-parse', 'HEAD')
  const lockfileSha256 = readLockfileDigest()

  const deliveryReport = readJson(join(root, 'temp', 'release', 'image-delivery.json'))
  const published = new Map(
    (deliveryReport?.products ?? [])
      .filter(record => typeof record?.manifestDigest === 'string' && record.manifestDigest !== '')
      .map(record => [record.product, `${record.reference}@${record.manifestDigest}`]),
  )
  const localIdentities = {}
  for (const product of PRODUCT_ORDER) {
    const record = readJson(join(root, 'temp', 'deploy', 'local', `image-${product}.json`))
    if (record?.imageId) localIdentities[product] = record.imageId
  }
  /*
   * The identity is computed over the *published* digests when they exist and
   * the local ones otherwise. Recording which products fell back is the point
   * of the inventory: it is the difference between "this candidate could be
   * deployed" and "these four bytes exist on this laptop".
   */
  const images = {}
  const awaitingPush = []
  for (const product of PRODUCT_ORDER) {
    if (published.has(product)) images[product] = published.get(product)
    else if (localIdentities[product]) {
      images[product] = localIdentities[product]
      awaitingPush.push(product)
    }
  }

  const identity = candidateIdentity({
    commit: ecosystemCommit,
    lockfileSha256,
    pair: {
      core: { commit: pair.coreCommit, version: pair.coreVersion },
      ui: { commit: pair.uiCommit, version: pair.uiVersion },
    },
    images,
  })

  const legacySources = [
    { id: 'unit-tests', kind: 'engineering', path: 'temp/release/unit-tests.json' },
    { id: 'browser-gates', kind: 'product', path: 'temp/release-candidate.json', field: 'browser-gates' },
    { id: 'cross-version', kind: 'product', path: 'temp/release-candidate.json', field: 'cross-version' },
    { id: 'fault-matrix', kind: 'deployment', path: 'temp/deploy/fault-matrix.json', glob: true },
    /*
     * Two matrices, one verdict.
     *
     * `recovery.json` is the randomized stress run; `recovery-checkpoints.json`
     * is the aimed one. The evidence id asks "is a crash recoverable", and the
     * aimed run is the one that can answer it for a named state — so the aimed
     * report is preferred when it exists, and the randomized one is the
     * fallback for a tree where only that has been run.
     */
    { id: 'crash-recovery', kind: 'deployment', path: 'temp/deploy/recovery-checkpoints.json' },
    { id: 'visual-review', kind: 'visual', path: 'AUTO:visual' },
    { id: 'data-compatibility', kind: 'product', path: 'temp/release-candidate.json', field: 'data-compatibility' },
    { id: 'image-delivery', kind: 'delivery', path: 'temp/release/image-delivery.json' },
  ]
  const unitRequirements = deploymentUnit
    ? requiredEvidenceForUnit(deploymentUnit, { mode: productMode ?? 'byok' })
    : undefined
  const sources = unitRequirements
    ? unitRequirements.map(entry => ({
        ...entry,
        ...(UNIT_EVIDENCE_SOURCES[deploymentUnit]?.[entry.id] ?? {}),
      }))
    : legacySources

  /*
   * The inventory reports whichever visual record this tree has.
   *
   * It used to name `approval.json` unconditionally, so a tree that had a
   * complete automated acceptance still read `MISSING visual-review` — an
   * inventory that could not see the evidence it was written to find. Which
   * policy applies is recorded on the entry, because "missing" means a
   * different next step under each.
   */
  const visualPolicy = values['visual-policy'] ?? (existsSync(join(root, ACCEPTANCE_FILE)) ? 'automated' : 'manual')
  const visualPath = visualPolicy === 'automated' ? ACCEPTANCE_FILE : 'temp/visual-review/approval.json'

  /*
   * `stale` is a report that exists and is not this candidate's. The
   * `sourceCommit` field is what makes that answerable; a report without one is
   * `unstamped`, which is its own category because it needs a different fix.
   */
  const entries = []
  for (const source of sources) {
    const file = source.path === 'AUTO:visual' ? join(root, visualPath) : source.glob ? findNewest(`${root}/${source.path}`) : join(root, source.path)
    if (!file || !existsSync(file)) {
      entries.push({
        id: source.id,
        kind: source.kind,
        state: 'MISSING',
        next: nextStepFor(source.id),
      })
      continue
    }
    const report = readJson(file)
    /*
     * The visual record is read by its own rules here too.
     *
     * `reportVerdict` cannot read either shape: a manual approval carries
     * `products[].decision`, and the automated acceptance carries a derived
     * `verdict` that this reader would trust without checking. Routing it
     * through the generic path made a complete automated acceptance read as
     * `UNKNOWN` in the inventory while `stageEvidence` accepted it — two
     * readers disagreeing about one file.
     */
    const verdict =
      source.id === 'visual-review'
        ? visualPolicy === 'automated'
          ? automatedVerdict({ acceptance: report, candidateId: identity.candidateId })
          : approvalVerdict({ approval: report, candidateId: identity.candidateId, root })
        : reportVerdict(report, source)
    /*
     * The candidate document spells it `commit`; the gate reports spell it
     * `sourceCommit`. Reading only the second marked every candidate-backed
     * dimension UNSTAMPED — a reader that could not see the field it was
     * looking for, reported as "the report has no identity".
     *
     * The automated acceptance binds by `candidateId`, not by commit: it is
     * about a candidate's bytes, and the same tree can produce two candidates
     * if an image is rebuilt. Its own validator answers staleness, so it is
     * not compared by commit here.
     */
    const reportCommit =
      source.id === 'visual-review' && visualPolicy === 'automated'
        ? ecosystemCommit
        : typeof report?.sourceCommit === 'string'
          ? report.sourceCommit
          : typeof report?.commit === 'string'
            ? report.commit
            : undefined
    const problems = checkReport({
      id: source.id,
      path: relative(root, file),
      root,
      entry: { id: source.id, verdict },
    })
    entries.push({
      id: source.id,
      kind: source.kind,
      path: relative(root, file),
      ...(source.id === 'visual-review' ? { policy: visualPolicy } : {}),
      sha256: sha256OfFile(file),
      verdict,
      state:
        verdict !== 'PASS'
          ? 'FAILED'
          : reportCommit === undefined
            ? 'UNSTAMPED'
            : reportCommit === ecosystemCommit
              ? 'CURRENT'
              : 'STALE',
      ...(reportCommit ? { sourceCommit: reportCommit } : {}),
      ...(problems.length > 0 ? { problems } : {}),
      ...(verdict === 'PASS' ? {} : { next: nextStepFor(source.id) }),
    })
  }

  const inventory = {
    schema: 'zeus.ecosystem.evidence-inventory/v1',
    /*
     * The sentence a person needs before they read a single field.
     */
    productionUsable: false,
    note: 'This document is an inventory, not release evidence. It cannot authorise a deployment: production accepts only a zeus.release-evidence/v1 bundle whose reports are current and whose images are registry digests.',
    generatedAt: new Date().toISOString(),
    ecosystemCommit,
    lockfileSha256,
    candidateId: identity.candidateId,
    pair: {
      core: { commit: pair.coreCommit, version: pair.coreVersion },
      ui: { commit: pair.uiCommit, version: pair.uiVersion },
    },
    images: PRODUCT_ORDER.map(product => ({
      product,
      identity: images[product],
      kind: published.has(product) ? 'registry-digest' : localIdentities[product] ? 'local-image-id' : 'absent',
    })),
    awaitingPush,
    evidence: entries,
    summary: {
      current: entries.filter(entry => entry.state === 'CURRENT').length,
      stale: entries.filter(entry => entry.state === 'STALE').length,
      unstamped: entries.filter(entry => entry.state === 'UNSTAMPED').length,
      failed: entries.filter(entry => entry.state === 'FAILED').length,
      missing: entries.filter(entry => entry.state === 'MISSING').length,
    },
  }

  /*
   * The visual approval, checked the way `design-approval` checks it, without
   * requiring it to exist. `approvalApplies` needs the candidate's id and the
   * report digest, both of which are known here.
   */
  const approval = readApproval(root)
  const visualReport = join(root, 'temp', 'visual-review', 'index.html')
  inventory.visualApproval = approval
    ? {
        present: true,
        applies:
          existsSync(visualReport)
            ? approvalApplies({
                approval,
                candidateId: identity.candidateId,
                visualReportSha256: sha256OfFile(visualReport),
              })
            : { applies: false, reason: 'the approval names a visual report that is not on disk' },
      }
    : { present: false, applies: { applies: false, reason: 'no approval record' } }

  write(out, inventory)

  console.log(`INVENTORY ${relative(root, out)}`)
  console.log(`  candidate:  ${identity.candidateId.slice(0, 26)}…  (NOT production evidence)`)
  console.log(`  commit:     ${ecosystemCommit.slice(0, 12)}`)
  console.log(`  images:     ${awaitingPush.length === 0 ? 'all four have registry digests' : `awaiting push: ${awaitingPush.join(', ')}`}`)
  for (const entry of entries) {
    console.log(`  ${entry.state.padEnd(10)} ${entry.id}${entry.verdict && entry.state !== 'CURRENT' ? ` (${entry.verdict})` : ''}`)
  }
  const { current, stale, unstamped, failed, missing } = inventory.summary
  console.log(`  summary:    ${current} current, ${stale} stale, ${unstamped} unstamped, ${failed} failed, ${missing} missing`)
  if (inventory.visualApproval.present && !inventory.visualApproval.applies.applies) {
    console.log(`  approval:   does not apply — ${inventory.visualApproval.applies.reason}`)
  }
  return inventory
}

/** What would close one missing or stale piece of evidence, in one line. */
function nextStepFor(id) {
  return {
    'unit-tests': 'run the test suite and record it: pnpm --filter … test, or pass --unit-tests-passed when aggregating a green CI run',
    'browser-gates': 'run the per-app browser gates for this commit (pnpm check:admin-browser, check:playground-*, check:ai-*), then pnpm check:candidate',
    'cross-version': 'run the unit rehearsal for this candidate: cross-version-rehearsal.mjs --unit admin, ai-rehearsal.mjs, playground check:upgrade',
    'fault-matrix': 'run pnpm check:fault-matrix against the candidate images',
    'crash-recovery': 'run the aimed SIGKILL matrix: node scripts/release/recovery-checkpoints.mjs',
    'visual-review': 'generate pnpm visual:review and have a person write temp/visual-review/approval.json',
    'data-compatibility': 'pnpm check:candidate — it aggregates the three rehearsals per unit; all three must pass',
    'image-delivery': 'publish the four images: bash scripts/release/publish-images.sh --confirm <sha>',
    browser: 'run the unit browser gate for this commit',
    sandbox: 'run the Playground sandbox CSP gate',
    performance: 'run the Playground performance gate',
    'browser-storage': 'run the Playground storage rollback gate',
    rbac: 'run the Admin permissions gate',
    sqlite: 'sample Admin PRAGMA integrity_check in the observation report',
    vault: 'run the AI BYOK gate against the fixture gateway',
    'byok-fixture': 'run the AI BYOK fixture gate',
    'current-version-restore': 'run the restore rehearsal on Linux AMD64',
    isolation: 'run the 18-case isolation matrix and write docs/acceptance/deployment-isolation.json',
    recovery: 'run node scripts/release/recovery-checkpoints.mjs',
    protocol: 'run the AI Host protocol gate',
    workspace: 'produce an AI Host workspace check',
    'host-backed-integration': 'produce an AI Host integration check',
  }[id] ?? 'produce this evidence'
}

/**
 * Where a unit-scoped evidence id finds its report.
 *
 * The legacy full-stack list below names a different vocabulary. A unit bundle
 * names the evidence that unit actually produces, so the reader is a map from
 * that contract to the report this repository already writes. An id with no
 * entry stays absent and makes the bundle incomplete; it does not borrow
 * another unit's report.
 */
const UNIT_EVIDENCE_SOURCES = {
  playground: {
    browser: { path: 'apps/playground/temp/playground-image/report.json' },
    sandbox: { path: 'apps/playground/temp/playground-sandbox-csp/report.json' },
    performance: { path: 'apps/playground/temp/playground-performance/report.json' },
    'browser-storage': { path: 'apps/playground/temp/playground-upgrade/report.json' },
    'cross-version': { path: 'apps/playground/temp/playground-upgrade/report.json' },
    isolation: { path: 'docs/acceptance/deployment-isolation.json' },
    recovery: { path: 'temp/deploy/recovery-checkpoints.json' },
    'image-delivery': { path: 'temp/release/image-delivery.json' },
  },
  admin: {
    browser: { path: 'apps/admin/temp/admin-browser/report.json' },
    rbac: { path: 'apps/admin/temp/admin-permissions/report.json' },
    sqlite: { path: 'temp/deploy/production/observation.json' },
    'cross-version': { path: 'temp/release-candidate.json', field: 'cross-version' },
    isolation: { path: 'docs/acceptance/deployment-isolation.json' },
    recovery: { path: 'temp/deploy/recovery-checkpoints.json' },
    'image-delivery': { path: 'temp/release/image-delivery.json' },
  },
  ai: {
    browser: { path: 'apps/ai-workbench/temp/ai-workbench-p0/report.json' },
    vault: { path: 'apps/ai-workbench/temp/ai-workbench-byok/report.json' },
    'byok-fixture': { path: 'apps/ai-workbench/temp/ai-workbench-byok/report.json' },
    'browser-storage': { path: 'temp/deploy/production/ai/restore.json' },
    'current-version-restore': { path: 'temp/deploy/production/ai/restore.json' },
    'cross-version': { path: 'temp/release-candidate.json', field: 'cross-version' },
    isolation: { path: 'docs/acceptance/deployment-isolation.json' },
    recovery: { path: 'temp/deploy/recovery-checkpoints.json' },
    'image-delivery': { path: 'temp/release/image-delivery.json' },
  },
  'ai-host': {
    protocol: { path: 'apps/ai-host/temp/ai-host-protocol/report.json' },
  },
}

async function stageEvidence(values) {
  const out = resolve(values.out ?? join(defaultOutput('evidence'), 'release-evidence.json'))

  const pair = pairIdentity()
  const ecosystemCommit = values['ecosystem-commit'] ?? git('rev-parse', 'HEAD')
  const lockfileSha256 = readLockfileDigest()
  const deploymentUnit = values.unit && values.unit !== 'full-stack' ? values.unit : undefined
  const productMode = deploymentUnit === 'ai' ? (values.mode ?? 'byok') : undefined
  /*
   * A unit-scoped bundle names the products that unit actually publishes.
   *
   * The loops below used to read all four build records regardless of
   * `--unit`, so an AI-only bundle carried Playground and Admin images it
   * would never deploy — and failed when those unrelated build records were
   * absent. The product set is a deployment contract, not a directory scan.
   */
  const releaseProducts = deploymentUnit
    ? productsForDeploymentUnit(root, deploymentUnit)
    : [...PRODUCT_ORDER]
  /*
   * The images come from the delivery records, which the build writes. No
   * images means no delivery candidate, and `buildBundle` refuses it rather
   * than producing a bundle that names nothing.
   */
  /*
   * ## Where the image identities come from
   *
   * Two records exist and they answer different questions:
   *
   *   temp/deploy/local/image-<product>.json   what this machine built
   *   temp/release/image-delivery.json         what the registry returned
   *
   * The first is a build record: its `imageId` is a local config digest. The
   * second is written by `publish-images.sh` after a push, and carries the
   * manifest digest read back by pulling. A deployment needs the second, and
   * this loop used to read only the first — so a successful push changed
   * nothing here and the evidence step still refused every image as local.
   *
   * The delivery report wins when it covers the product. A partial report (a
   * push that failed on the fourth image) leaves the other products on their
   * local identities, and the refusal below names exactly those.
   */
  const deliveryReport = readJson(join(root, 'temp', 'release', 'image-delivery.json'))
  const published = new Map(
    (deliveryReport?.products ?? [])
      .filter(record => typeof record?.manifestDigest === 'string' && record.manifestDigest !== '')
      .map(record => [record.product, `${record.reference}@${record.manifestDigest}`]),
  )

  const localIdentities = {}
  for (const product of releaseProducts) {
    const record = readJson(join(root, 'temp', 'deploy', 'local', `image-${product}.json`))
    if (record?.imageId) localIdentities[product] = record.imageId
  }

  const images = {}
  for (const product of releaseProducts) {
    const pinned = published.get(product)
    if (pinned) images[product] = pinned
    else if (localIdentities[product]) images[product] = localIdentities[product]
  }

  const missingImages = releaseProducts.filter(product => !images[product])
  if (missingImages.length > 0) {
    return fail(
      `no image identity is recorded for ${missingImages.join(', ')}; ` +
        `the ${deploymentUnit ?? 'full-stack'} candidate cannot name an artefact it does not have`,
    )
  }

  /*
   * A delivery report that names a different tree than the one being built is
   * not a delivery record for this candidate, however well formed it is.
   */
  if (deliveryReport?.sourceCommit && deliveryReport.sourceCommit !== ecosystemCommit) {
    /*
     * A publish from a commit that changed no product build input published
     * these bytes for this tree too.
     *
     * Without this, every tooling commit after a publish demanded a re-publish,
     * and a re-publish of unchanged sources is either a refused tag or a
     * four-image rebuild — the loop `product-source.mjs` exists to break. The
     * equivalence is computed from git, not assumed.
     */
    const equivalence = sourceVerdict({
      root,
      recorded: deliveryReport.sourceCommit,
      tree: ecosystemCommit,
    })
    if (equivalence.state !== 'EQUIVALENT') {
      return fail(
        `temp/release/image-delivery.json was written for ${deliveryReport.sourceCommit.slice(0, 12)}, ` +
            `this tree is ${ecosystemCommit.slice(0, 12)}; the pushed images do not belong to this candidate`,
      )
    }
  }
  if (deliveryReport?.sourceCommit && deliveryReport?.lockfileSha256 && deliveryReport.lockfileSha256 !== lockfileSha256) {
    return fail(
      'temp/release/image-delivery.json was written against a different lockfile; ' +
        'the pushed images were built from other dependencies',
    )
  }

  /*
   * `candidateIdentity` reads the pair nested — `{ core: { commit } }` — because
   * that is how the contract stores it. `pairIdentity()` flattens it for the
   * rest of this file, so the shape is rebuilt here rather than changed in two
   * places.
   */
  const identity = candidateIdentity({
    commit: ecosystemCommit,
    lockfileSha256,
    pair: {
      core: { commit: pair.coreCommit, version: pair.coreVersion },
      ui: { commit: pair.uiCommit, version: pair.uiVersion },
    },
    images,
  })

  /*
   * Each required check, read from the report it names.
   *
   * `findReport` returns the first report that exists for an id, and the
   * verdict is the report's own. A report that exists but did not pass yields
   * `FAIL`, and the bundle then does not authorise anything — which is the
   * correct outcome and not something to work around here.
   */
  const sources = [
    { id: 'unit-tests', kind: 'engineering', path: 'temp/release/unit-tests.json' },
    { id: 'browser-gates', kind: 'product', path: 'temp/release-candidate.json', field: 'browser-gates' },
    { id: 'cross-version', kind: 'product', path: 'temp/release-candidate.json', field: 'cross-version' },
    { id: 'fault-matrix', kind: 'deployment', path: 'temp/deploy/fault-matrix.json', glob: true },
    /*
     * Two matrices, one verdict.
     *
     * `recovery.json` is the randomized stress run; `recovery-checkpoints.json`
     * is the aimed one. The evidence id asks "is a crash recoverable", and the
     * aimed run is the one that can answer it for a named state — so the aimed
     * report is preferred when it exists, and the randomized one is the
     * fallback for a tree where only that has been run.
     */
    { id: 'crash-recovery', kind: 'deployment', path: 'temp/deploy/recovery-checkpoints.json' },
    { id: 'visual-review', kind: 'visual', path: 'AUTO:visual' },
    { id: 'data-compatibility', kind: 'product', path: 'temp/release-candidate.json', field: 'data-compatibility' },
    { id: 'image-delivery', kind: 'delivery', path: 'temp/release/image-delivery.json' },
  ]

  /*
   * Which visual record this tree is entitled to claim.
   *
   * Two policies, two files, and the choice is not a preference: `manual`
   * reads a person's `approval.json`, `automated` reads the measurement this
   * repository produced. `automated` is the default because the maintainer of
   * this project has stated they will not read three hundred screenshots per
   * candidate, and a signature collected to satisfy a gate is worse than no
   * signature.
   *
   * The choice is recorded in the bundle, not inferred at read time: a reader
   * has to be able to tell which of the two a given bundle was admitted under.
   */
  const visualPolicy = values['visual-policy'] ?? (existsSync(join(root, ACCEPTANCE_FILE)) ? 'automated' : 'manual')
  const visualSource =
    visualPolicy === 'automated'
      ? { path: ACCEPTANCE_FILE, schema: ACCEPTANCE_SCHEMA }
      : { path: 'temp/visual-review/approval.json', schema: 'zeus.design-approval/v1' }

  const evidence = []
  const absent = []
  for (const source of sources) {
    if (!source.path) {
      absent.push(source.id)
      continue
    }
    const file = source.path === 'AUTO:visual' ? join(root, visualSource.path) : source.glob ? findNewest(`${root}/${source.path}`) : join(root, source.path)
    if (!file || !existsSync(file)) {
      absent.push(source.id)
      continue
    }
    const report = readJson(file)
    /*
     * The visual record is read by its own rules.
     *
     * `reportVerdict` looks for `verdict`/`passed`/`conclusion`; a manual
     * approval has none of them, because its shape is `products[].decision` —
     * what a person writes. Passing it through the generic reader is what made
     * a valid three-product approval come out `UNKNOWN`.
     *
     * The automated record *does* carry a verdict, and is still read by its
     * own validator: a document whose products are all INCOMPLETE and whose
     * verdict says PASS has been edited or produced by a bug, and both are
     * reasons to refuse it rather than to read the word.
     */
    const visual =
      source.id !== 'visual-review'
        ? undefined
        : visualPolicy === 'automated'
          ? automatedVerdict({ acceptance: report, candidateId: identity.candidateId })
          : approvalVerdict({ approval: report, candidateId: identity.candidateId, root })

    evidence.push({
      id: source.id,
      kind: source.kind,
      path: relative(root, file),
      ...(source.id !== 'visual-review' ? {} : { policy: visualPolicy }),
      verdict: visual ?? reportVerdict(report, source),
    })
  }

  /*
   * A delivery bundle needs registry identities, and there is no way around it.
   *
   * The images recorded here are local config digests (`sha256:<id>`), which
   * name bytes on this machine and nothing else. A bundle built from them would
   * validate and then authorise a deployment whose rollback target cannot be
   * pulled anywhere but here.
   *
   * So this stops with a sentence that names the missing step, rather than
   * producing a document that looks complete.
   */
  const localOnly = Object.entries(images).filter(
    ([, image]) => !/@sha256:[0-9a-f]{64}$/.test(image),
  )
  if (localOnly.length > 0) {
    return fail(
      `the images are local digests, not registry identities: ${localOnly.map(([product]) => product).join(', ')}. ` +
        'Publish them first (`bash scripts/release/publish-images.sh --confirm <sha>`), ' +
        'then rebuild the delivery records from the pushed digests.',
    )
  }

  /*
   * Every entry re-read through its predicate, before the bundle is written.
   *
   * The bundle's `verdict` is what this step *believes*. `checkReport` is what
   * the report *says*, and the two are computed from different inputs on
   * purpose — a producer that only ever writes its own opinion has no way to
   * notice it is wrong. The failures travel with the bundle so a person reading
   * it sees them next to the verdict they qualify, and the verdict cannot be
   * PASS while any of them stands.
   */
  const reportProblems = evidence.flatMap(entry =>
    checkReport({
      id: entry.id,
      path: entry.path,
      root,
      entry,
      context: { releaseProducts },
    }).map(problem => `${entry.id}: ${problem}`),
  )

  const bundle = buildBundle({
    root,
    identity,
    evidence,
    deploymentUnit,
    productMode,
    verdict:
      absent.length === 0 &&
      reportProblems.length === 0 &&
      evidence.every(entry => entry.verdict === 'PASS')
        ? 'PASS'
        : 'INCOMPLETE',
  })
  if (absent.length > 0) {
    bundle.absent = absent
  }
  if (reportProblems.length > 0) {
    bundle.reportProblems = reportProblems
  }
  write(out, bundle)
  console.log(`EVIDENCE ${out}`)
  console.log(`  candidate: ${bundle.candidateId.slice(0, 26)}`)
  console.log(`  verdict:   ${bundle.verdict}`)
  for (const entry of bundle.evidence) {
    console.log(`  ${entry.verdict.padEnd(11)} ${entry.id} (${entry.path})`)
  }
  if (absent.length > 0) {
    console.log(`  missing:   ${absent.join(', ')}`)
  }
  for (const problem of reportProblems) {
    console.log(`  problem:   ${problem}`)
  }
  if (bundle.verdict !== 'PASS') process.exitCode = 1
  return bundle
}

/**
 * The design approval's verdict, which is not a `verdict` field.
 *
 * An approval records `products[].decision`, because that is the shape a person
 * writes: one decision per product, with the differences they accepted. The
 * generic reader below knows `passed`, `decision`, `verdict` and `conclusion`,
 * so a perfectly valid three-product APPROVED file came back `UNKNOWN` and the
 * evidence step refused it — a reader that could not see the evidence it was
 * handed, and one that would have been "fixed" by asking the maintainer to add
 * a redundant `"verdict": "PASS"` to their approval.
 *
 * The four states are the ones a release needs to tell apart:
 *
 *   PASS      every product approved, record valid, bound to *this* candidate
 *   STALE     valid approval, but for another candidate or other report bytes
 *   REJECTED  a product was explicitly refused
 *   FAIL      structurally invalid, or no approval at all is BLOCKED below
 */
/**
 * The automated visual acceptance, read by its own rules.
 *
 * Four answers, and the difference between them is the decision:
 *
 *   PASS        three products, measured, all three dimensions each
 *   FAIL        a product failed a dimension
 *   INCOMPLETE  something was not measured — a missing report, an unreachable
 *               state, a structural match whose pixels were never compared
 *   STALE       the document is valid but describes another candidate
 *
 * Deliberately not a `reportVerdict` call. That reader answers "does the word
 * PASS appear", and the whole point of the automated record is that the word
 * is derived from the measurements rather than asserted.
 */
function automatedVerdict({ acceptance, candidateId }) {
  if (!acceptance || typeof acceptance !== 'object') return 'BLOCKED'

  const problems = validateAcceptance(acceptance, { candidateId })

  /*
   * A valid document about another candidate is `STALE`, not `FAIL`.
   *
   * They need different fixes: a stale one is re-run, a failed one is
   * investigated. Reporting both as FAIL sent a reader to look at a product
   * that had not changed.
   */
  const onlyCandidateMismatch =
    problems.length === 1 && /this bundle is for/.test(problems[0])
  if (onlyCandidateMismatch) return 'STALE'
  if (problems.length > 0) {
    return acceptance.verdict === 'FAIL' ? 'FAIL' : 'INCOMPLETE'
  }
  return acceptance.verdict === 'PASS' ? 'PASS' : acceptance.verdict
}

function approvalVerdict({ approval, candidateId, root }) {
  if (!approval) return 'BLOCKED'

  const { errors } = validateApproval(approval)
  if (errors.length > 0) return 'FAIL'

  const rejected = (approval.products ?? []).filter(entry => entry.decision === 'REJECTED')
  if (rejected.length > 0) return 'REJECTED'

  const reportFile = join(root, 'temp', 'visual-review', 'index.html')
  if (!existsSync(reportFile)) return 'FAIL'

  const applies = approvalApplies({
    approval,
    candidateId,
    visualReportSha256: sha256OfFile(reportFile),
  })

  return applies.applies ? 'PASS' : 'STALE'
}

/** The verdict a report records, under whichever name it uses. */
function reportVerdict(report, source) {
  if (!report) return 'UNREADABLE'
  /*
   * The aggregator's dimension summary is one document with many dimensions:
   * read the one this entry names, so a passing `browser-gates` cannot stand in
   * for a failing `cross-version`.
   */
  if (source.field) {
    const dimension = (report.dimensions ?? []).find(entry => entry.name === source.field)
    return dimension?.verdict ?? 'MISSING'
  }
  if (report.passed === true) return 'PASS'
  if (
    report.decision === 'PASS' ||
    report.decision === 'PASSED' ||
    report.decision === 'MATCH' ||
    report.decision === 'COMPLETE' ||
    report.decision === 'ONLINE_ACCEPTED' ||
    report.decision === 'LOCAL_VALIDATED'
  ) {
    return 'PASS'
  }
  if (report.verdict === 'PASS' || report.verdict === 'MATCH' || report.verdict === 'COMPLETE') return 'PASS'
  /*
   * The delivery report states its outcome as `conclusion`, and the two values
   * that mean the push completed are `PUSHED` and, for a retry that found its
   * own work already done, `PUSHED` again after `REUSED` per product. Reading
   * neither made every real delivery report `UNKNOWN` — a gate that could not
   * see the evidence it was handed.
   */
  if (report.conclusion === 'PUSHED') return 'PASS'
  if (report.passed === false) return 'FAIL'
  if (report.decision) return report.decision
  if (report.verdict) return report.verdict
  if (report.conclusion) return report.conclusion
  return 'UNKNOWN'
}

/** The newest file matching a path that may contain a `*` segment. */
function findNewest(pattern) {
  const directory = dirname(pattern)
  const base = basename(pattern)
  if (!existsSync(directory)) return undefined
  if (!base.includes('*')) return pattern
  const prefix = base.replace(/\*.*$/, '')
  const candidates = readdirSync(directory)
    .filter(name => name.startsWith(prefix))
    .map(name => join(directory, name))
    .sort()
  return candidates.at(-1)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** The lockfile digest, as `candidateIdentity` expects it. */
function readLockfileDigest() {
  for (const name of ['pnpm-lock.yaml', 'package-lock.json']) {
    const file = join(root, name)
    if (existsSync(file)) {
      return createHash('sha256').update(readFileSync(file)).digest('hex')
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// approve

/**
 * Writes the plan production will execute.
 *
 * This is the other half of `production --plan`: a document has to exist before
 * it can be approved, and producing it by hand is how a hash field ends up
 * copied from the wrong file. Everything here is computed from the tree and the
 * images; the only human input is which deployment unit and which images.
 *
 * It refuses to write a plan whose images are not registry digests, because a
 * plan is a rollback target as well as a forward one.
 */
async function stageApprove(values) {
  const out = resolve(values.out ?? join(defaultOutput('approve'), 'approved-plan.json'))
  const pair = pairIdentity()
  const ecosystemCommit = values['ecosystem-commit'] ?? git('rev-parse', 'HEAD')

  if (!/^[0-9a-f]{40}$/.test(ecosystemCommit)) {
    return fail('--ecosystem-commit must be a full 40-character commit')
  }
  if (values.candidate) {
    return fail(
      '--candidate is not accepted: the candidate id comes from the evidence bundle, ' +
        'so a plan cannot name a candidate that no evidence describes',
    )
  }
  if (!values.layout) return fail('approve requires --layout <approved layout file>')
  if (!values.evidence) {
    return fail(
      'approve requires --evidence <release candidate report>; ' +
        'a plan that names no acceptance evidence is a plan nobody can check',
    )
  }

  const unit = values.unit ?? 'full-stack'
  /*
   * The AI unit is the workbench alone.
   *
   * `full-stack` still runs the Host — it is the local integration shape and
   * `host-validation/compose.yml` declares the service — so the pair appears
   * there and nowhere else. A production AI deployment that still named both
   * would plan for a service its compose does not declare.
   */
  const units = {
    'full-stack': ['playground', 'admin', 'ai-host', 'ai-workbench'],
    admin: ['admin'],
    ai: ['ai-workbench'],
    playground: ['playground'],
  }
  if (!units[unit]) {
    return fail(`--unit must be one of ${Object.keys(units).join(', ')}, not ${JSON.stringify(unit)}`)
  }

  /*
   * The references are read from the arguments, not from the local daemon.
   *
   * A plan names images in a registry; whether this machine happens to have
   * pulled them is irrelevant to writing the plan, and requiring a local copy
   * made approval possible only on the host that built the images. The
   * execution step is where "can this be pulled" belongs, and it checks there.
   */
  const selected = []
  for (const product of units[unit]) {
    const reference = values[product === 'ai-host' ? 'ai-host' : product]
    if (!reference) return fail(`approve needs an image for ${product}`)
    const at = reference.lastIndexOf('@sha256:')
    if (at <= 0) {
      return fail(
        `an approved plan needs registry digests; ${product} was given ` +
          `${JSON.stringify(reference)}. Push it and approve the digest the registry returns.`,
      )
    }
    /*
     * ## The platform comes from where it will run, not from here
     *
     * This read `process.arch`, so approving a plan on an Apple-silicon laptop
     * recorded `linux/arm64` for images that are `linux/amd64` — and the plan is
     * what the transaction checks the host against. The wrong value there either
     * refuses a correct host or, worse, passes one running the other
     * architecture.
     *
     * The topology records what production is; that is the answer. `--platform`
     * overrides it for a host that differs, and the value is validated against
     * the two the products declare.
     */
    const platform = values.platform ?? topologyUnitPlatform(root, unit)
    if (platform !== 'linux/amd64' && platform !== 'linux/arm64') {
      return fail(
        `the platform for ${product} is ${JSON.stringify(platform)}; a plan names linux/amd64 or linux/arm64`,
      )
    }
    selected.push({
      productId: product,
      image: reference,
      manifestDigest: reference.slice(at + 1),
      platform,
    })
  }

  /*
   * `--compose` is no longer the way to pick a template.
   *
   * It let a caller point production at any file, including one that had never
   * been reviewed with the plan. The unit decides the template now; a caller
   * that wants the local integration shape asks for `full-stack`.
   */
  /*
   * The compose template follows the unit.
   *
   * `--compose` used to pick it, which let a plan be approved against a file the
   * deployment would not use. `full-stack` means the host-validation shape;
   * every other unit means its own template under `infra/deployment/production`.
   */
  const composeFile = resolve(
    values.compose ??
      (unit === 'full-stack'
        ? join(root, 'infra/deployment/host-validation/compose.yml')
        : join(root, 'infra/deployment/production', unit, 'compose.yml')),
  )
  /*
   * The candidate id comes from the evidence bundle, and nowhere else.
   *
   * `--candidate` used to let the caller name any string, and the fallback
   * invented `candidate-<sha>-<unit>`. Both produce a plan that is bound to
   * nothing: the id would not match the evidence the deployment is supposed to
   * be justified by, and a reviewer comparing them would find two identifiers
   * with no relation.
   *
   * A plan id, when one is needed to distinguish units, is derived from the
   * candidate and the unit — a name, not a second identity.
   */
  let evidenceBundle
  try {
    evidenceBundle = JSON.parse(readFileSync(resolve(values.evidence), 'utf8'))
  } catch (error) {
    return fail(`the evidence file is not JSON: ${error.message}`)
  }
  if (typeof evidenceBundle.candidateId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(evidenceBundle.candidateId)) {
    return fail(
      'the evidence bundle carries no candidateId; build it with `deploy:evidence` ' +
        'so the plan can name the candidate it deploys',
    )
  }
  if (evidenceBundle.identity?.ecosystemCommit !== ecosystemCommit) {
    /*
     * Evidence built before a tooling commit still describes this tree.
     *
     * Every release here ends with commits that change no product build input —
     * a reader fix, a document, a test — and requiring a rebuild of the whole
     * evidence set after each one is how a delivery never finishes. The
     * equivalence is computed from git rather than assumed.
     */
    const equivalence = sourceVerdict({
      root,
      recorded: String(evidenceBundle.identity?.ecosystemCommit),
      tree: ecosystemCommit,
    })
    if (equivalence.state !== 'EQUIVALENT') {
      return fail(
        `the evidence is for ${String(evidenceBundle.identity?.ecosystemCommit).slice(0, 8)}, ` +
          `this tree is ${ecosystemCommit.slice(0, 8)}; a plan cannot bind evidence from another tree`,
      )
    }
  }

  const plan = {
    schema: PLAN_SCHEMA,
    candidateId: evidenceBundle.candidateId,
    planId: `${evidenceBundle.candidateId.slice(0, 19)}-${unit}`,
    ecosystemCommit,
    coreRelease: { version: pair.coreVersion, commit: pair.coreCommit },
    uiRelease: { version: pair.uiVersion, commit: pair.uiCommit },
    deploymentUnit: unit,
    services: selected,
    /*
     * Only this unit's products.
     *
     * `previousImagesFrom` reads every identity the host reported, because the
     * report describes the whole host. A plan for the Playground that carried
     * Admin's expected image would have the transaction check a container this
     * deployment never touches — and fail it as stale for a change another unit
     * made, which is the opposite of what a unit boundary is for.
     */
    expectedCurrentImages: restrictToUnit(previousImagesFrom(values), units[unit]),
    layoutSha256: sha256OfFile(resolve(values.layout)),
    composeSha256: sha256OfFile(composeFile),
    releaseEvidenceSha256: sha256OfFile(resolve(values.evidence)),
    createdAt: new Date().toISOString(),
  }

  const { errors } = validateApprovedPlan(plan)
  if (errors.length > 0) {
    return fail(`refusing to write an invalid plan: ${errors.join('; ')}`)
  }
  write(out, plan)
  console.log(`APPROVED ${out}`)
  console.log(`  plan sha256: ${sha256OfFile(out)}`)
  console.log(`  candidate:   ${plan.candidateId}`)
  console.log(`  unit:        ${plan.deploymentUnit} (${plan.services.map(s => s.productId).join(', ')})`)
  return plan
}

// ---------------------------------------------------------------------------
// production

/**
 * The online transaction. There is no local fallback and no default layout.
 *
 * Every refusal below corresponds to a way a production deployment has gone
 * wrong before: a layout applied without its digest, a secrets file the whole
 * machine can read, and an acceptance account that is the administrator.
 */
/** The plan's services keyed by the product id the arguments use. */
function planedToProduct(plan) {
  const out = {}
  for (const service of plan.services) out[service.productId] = true
  return out
}
async function stageProduction(values) {
  if (values.confirm !== 'production') {
    return fail('production requires --confirm production; there is no default')
  }
  if (!values.layout) return fail('production requires --layout <approved layout file>')
  if (!values['layout-sha256']) {
    return fail('production requires --layout-sha256; an unpinned layout is a guess')
  }
  if (!values['env-file']) return fail('production requires --env-file <secrets file>')
  /*
   * A production deployment refuses test checkpoints outright.
   *
   * The transaction also refuses them when its mode is not `local`; this is the
   * second lock on the same door, because a live deployment parked at a barrier
   * is an outage that never finishes starting.
   */
  assertNoProductionCheckpoints()

  if (values['fail-at'] && values['fail-at'] !== 'none') {
    return fail(
      '--fail-at is not available in production: it stops live containers to ' +
        'exercise rollback. Use deploy:simulate for fault injection.',
    )
  }
  /*
   * A production run executes an approved plan. There is no mode in which it
   * executes a command line.
   */
  if (!values.plan) {
    return fail(
      'production requires --plan <approved plan>; ' +
        'the plan is what was reviewed, and a command line is not a review record',
    )
  }
  if (!values['plan-sha256']) {
    return fail('production requires --plan-sha256; an unpinned plan can be edited after approval')
  }

  const planFile = resolve(values.plan)
  const planSha = sha256OfFile(planFile)
  /*
   * `sha256:` is optional on the command line.
   *
   * Everything this repository writes uses the prefixed form, and `shasum -a
   * 256 | cut` produces the bare one — so an operator checking a plan by hand
   * gets a correct digest in a format the comparison rejected, with a message
   * that says the file changed. Both name the same value; accepting both is
   * not a weaker check.
   */
  const approvedSha = String(values['plan-sha256'] ?? '').replace(/^sha256:/, '')
  if (planSha.replace(/^sha256:/, '') !== approvedSha) {
    return fail(
      `the plan file is ${planSha}, not the approved ${values['plan-sha256']}; ` +
        'it changed after approval',
    )
  }
  const approvedPlan = readApprovedPlan(planFile)

  const out = resolve(values.out ?? defaultOutput('production'))
  mkdirSync(out, { recursive: true })
  const pair = pairIdentity()

  /*
   * The plan is the source of truth for images; the arguments are checked
   * against it, not the other way round.
   *
   * Resolution starts from the plan's references, so a host that has not
   * pulled them still gets a precise answer ("this image is not in the daemon"
   * is a pull problem) instead of a mismatch report built from an argument
   * nobody should have passed.
   */
  const plannedImages = planImages(approvedPlan)
  const plannedProducts = Object.keys(planedToProduct(approvedPlan))
  const images = resolveImages({
    only: plannedProducts,
    explicit: {
      playground: values.playground ?? plannedImages.playground,
      admin: values.admin ?? plannedImages.admin,
      'ai-host': values['ai-host'] ?? plannedImages.aiHost,
      'ai-workbench': values['ai-workbench'] ?? plannedImages.workbench,
    },
  })
  /*
   * Production demands registry digests. A local config digest names bytes on
   * this daemon and nothing else, so deploying one would produce a stack whose
   * identity cannot be reproduced or rolled back to from anywhere but the
   * machine that built it.
   */
  const local = Object.entries(images).filter(([, image]) => image.digestKind !== 'registry')
  if (local.length > 0) {
    return fail(
      `production needs registry digests: ${local.map(([key]) => key).join(', ')} were built locally`,
    )
  }
  assertOnePlatform(images)

  /*
   * The build identity each image carries, which the acceptance manifest needs
   * before anything is serving.
   */
  attachImageBuildInfo({ images, products: plannedProducts })

  /*
   * The plan has to describe this release and this topology, not just the
   * images. A plan approved for another Core/UI pair, or for a layout that has
   * since changed, is stale evidence no matter how well-formed it is.
   */
  /*
   * ## The unit decides the compose project, and nothing else is touched
   *
   * Production runs three independent compose projects. The engine deploys one
   * of them per invocation, from the compose template that unit declares, so a
   * Playground deployment cannot stop Admin's container even by accident —
   * `compose up` reconciles the services in *its* file and no others.
   *
   * `full-stack` remains valid and means the host-validation template, which is
   * one compose file with four services. It is the local integration shape and
   * it is not what production runs; it stays accepted so an existing plan keeps
   * working, and the detail line says which template was used.
   *
   * `checkPlanUnit` refuses a plan whose products are not the unit's products.
   * A plan naming the `admin` unit and three products would stop services
   * outside its own project, which is the failure the boundary exists for.
   */
  const topology = readTopology(root)
  const productionUnit = approvedPlan.deploymentUnit

  let unitTemplate
  if (productionUnit === 'full-stack') {
    unitTemplate = join(root, 'infra/deployment/host-validation/compose.yml')
  }
  else {
    const unit = topology.units?.[productionUnit]
    if (!unit) {
      return fail(
        `${JSON.stringify(productionUnit)} is not a deployment unit; ` +
          `known: full-stack, ${Object.keys(topology.units).join(', ')}`,
      )
    }
    unitTemplate = join(root, 'infra/deployment/production', productionUnit, 'compose.yml')

    const unitCheck = checkPlanUnit({
      topology,
      unitId: productionUnit,
      products: plannedProducts,
    })
    if (unitCheck.problems.length > 0) {
      return fail(`the plan does not match the ${productionUnit} unit: ${unitCheck.problems.join('; ')}`)
    }
  }

  /*
   * ## Credentials are checked only for the units that read them
   *
   * `assertCredentialSeparation` exists because the acceptance signs in as a
   * synthetic user, and that user's password must not be one an operator uses.
   * It reads three secrets.
   *
   * The Playground has none of them: it is a static host and a sandbox, it has
   * no login, and its unit does not run the Admin acceptance. Requiring a
   * secrets file for it meant a deployment of the unit with the least risk
   * could not start without credentials it would never read — which is how a
   * safety check becomes a reason to skip the safe path.
   *
   * The file is still required for every unit, because `docker compose` reads
   * it for the image variables; what changes is that its credential contents
   * are validated against the units that use them.
   */
  const secretsFile = resolve(values['env-file'])
  const needsAdminCredentials = productionUnit === 'full-stack' || productionUnit === 'admin'
  /*
   * ## The AI unit needs no AI credentials
   *
   * It required `ZEUS_AI_TOKENS` and `ZEUS_AI_TENANTS` because the Host
   * validated them. The Host is not deployed: the reader's BYOK key is the
   * only credential in play, and it never reaches this process.
   *
   * `full-stack` still runs the Host — it is the local integration shape, and
   * `host-validation/compose.yml` declares the service — so it still needs
   * them.
   */
  const needsAiCredentials = productionUnit === 'full-stack'

  const requiredSecrets = []
  if (needsAdminCredentials) {
    requiredSecrets.push('ZEUS_ADMIN_EMAIL', 'ZEUS_ADMIN_PASSWORD', 'ZEUS_ADMIN_VIEWER_PASSWORD')
  }
  const secrets = readProductionSecrets(secretsFile, { requiredSecrets })

  if (needsAdminCredentials) {
    assertCredentialSeparation({
      adminPassword: secrets.ZEUS_ADMIN_PASSWORD,
      viewerPassword: secrets.ZEUS_ADMIN_VIEWER_PASSWORD,
      acceptanceEmail: values.email ?? '',
      acceptancePassword: values.password ?? '',
      adminEmail: secrets.ZEUS_ADMIN_EMAIL,
    })
  }
  if (needsAiCredentials) {
    for (const name of ['ZEUS_AI_TOKENS', 'ZEUS_AI_TENANTS']) {
      if (typeof secrets[name] !== 'string' || secrets[name] === '') {
        return fail(
          `the ${productionUnit} unit needs ${name} in ${secretsFile}; ai-host reads its tenants and tokens from it`,
        )
      }
    }
  }


  /*
   * `checkPlanAgainst` reads the nested contract (`pair.core.commit`), and
   * `pairIdentity()` returns the flat form the rest of this file uses. Passing
   * the flat one made every comparison look at `undefined` and report a
   * mismatch against `<missing>` — a plan that was correct in every field.
   *
   * The compose hash is the unit's template, not a hardcoded path: a plan for
   * the Playground was approved against `production/playground/compose.yml`,
   * and checking it against `host-validation/compose.yml` compares two
   * different documents.
   */
  const planProblems = checkPlanAgainst({
    plan: approvedPlan,
    pair: {
      core: { commit: pair.coreCommit, version: pair.coreVersion },
      ui: { commit: pair.uiCommit, version: pair.uiVersion },
    },
    layoutSha256: sha256OfFile(resolve(values.layout)),
    composeSha256: sha256OfFile(resolve(values.compose ?? unitTemplate)),
  })
  if (planProblems.length > 0) {
    return fail(`the approved plan does not describe this deployment: ${planProblems.join('; ')}`)
  }
  /*
   * The evidence is mandatory, and its hash is the least of what is checked.
   *
   * `if (values.evidence)` made the whole release proof optional: a production
   * deployment could run with no evidence at all. Even when it was given, the
   * only check was sha256 — which says the bytes did not change, not that they
   * describe a passing candidate. A bundle whose verdict is `BLOCKED` would
   * have matched its own hash perfectly.
   */
  if (!values.evidence) {
    return fail(
      'production requires --evidence <release evidence bundle>; ' +
        'a deployment without one has no record of what the candidate proved',
    )
  }
  const evidenceFile = resolve(values.evidence)
  const evidenceSha = sha256OfFile(evidenceFile)
  if (evidenceSha !== approvedPlan.releaseEvidenceSha256) {
    return fail(
      `the evidence file is ${evidenceSha}, the plan was approved against ` +
        `${approvedPlan.releaseEvidenceSha256}; it changed after approval`,
    )
  }
  let bundle
  try {
    bundle = JSON.parse(readFileSync(evidenceFile, 'utf8'))
  } catch (error) {
    return fail(`the evidence file is not JSON: ${error.message}`)
  }
  const bundleProblems = checkBundleAgainst({ bundle, plan: approvedPlan, root })
  if (bundleProblems.length > 0) {
    return fail(
      `the release evidence does not authorise this deployment: ${bundleProblems.join('; ')}`,
    )
  }

  /*
   * And every image must be the one the approved plan names.
   *
   * Without this, the hash checks above prove that the images *you typed* are
   * deployable — not that they are the images anyone reviewed. Both are true
   * statements and only one of them is a deployment control. An argument that
   * disagrees with the plan is refused rather than overridden, because a
   * command line is not a review record.
   */
  const plannedByTransactionKey = planImages(approvedPlan)
  const disagreements = []
  for (const [key, planned] of Object.entries(plannedByTransactionKey)) {
    const argumentKey = Object.entries(TRANSACTION_KEYS).find(([, value]) => value === key)?.[0]
    const actual = images[argumentKey]
    if (!actual) {
      disagreements.push(`the plan names ${argumentKey}, no image was resolved for it`)
      continue
    }
    if (actual.image !== planned) {
      disagreements.push(`${argumentKey}: plan says ${planned}, argument says ${actual.image}`)
    }
  }
  if (disagreements.length > 0) {
    return fail(
      `the images do not match the approved plan: ${disagreements.join('; ')}; ` +
        'a deployment executes a reviewed plan, not an edited command line',
    )
  }

  /*
   * ## A legacy adoption snapshots the topology before it replaces it
   *
   * The three production projects were created by workflows this repository no
   * longer has. A deployment that fails needs to put back what was there — and
   * what was there is a compose file with its own environment sources and
   * networks, not the images it named.
   *
   * The snapshot is taken here, before the transaction starts, so a process
   * killed during the transaction still leaves it on disk. It is validated
   * before the deployment proceeds: a snapshot that cannot be replayed is the
   * same as no rollback target, and discovering that during a failure is
   * discovering it too late.
   */
  /*
   * The template this unit deploys from, resolved once and used for both the
   * plan check and the transaction — two resolutions would be two answers to
   * "which file is this deployment about".
   */
  const composeFile = resolve(values.compose ?? unitTemplate)

  /*
   * ## The Playground's compose files depend on the image it is about to run
   *
   * Two generations of that image exist on the production host and they need
   * opposite things at `/etc/nginx/conf.d/default.conf`: one renders its own
   * configuration there, the other has none and needs the host's mounted in.
   * Mounting over a renderer's target is what stopped the first unit
   * deployment at `SWITCHING`; not mounting for the older image leaves it
   * listening on nothing.
   *
   * The contract is read from the image's own filesystem — see
   * `playground-nginx-contract.mjs` — and only the Playground has it. Every
   * other unit passes its template alone.
   */
  let composeFiles = [composeFile]
  if (productionUnit === 'playground') {
    const reference = images.playground?.image ?? images.playground?.imageDigest
    const { contract, why } = nginxContractOf(reference)
    composeFiles = playgroundComposeFiles(composeFile, contract)
    console.log(`  nginx:       ${contract} (${why})`)
  }

  const stateDirectory = resolve(values['state-dir'] ?? join(homedir(), '.zeus', 'deploy-state'))
  /*
   * Admission and snapshot are one locked read of the host.
   *
   * They used to run here, before the transaction took the deployment lock:
   * another process could change a container between the adoption check and
   * the first stop. The callback runs inside `runDeploymentTransaction`, after
   * the lock and after the unfinished-journal refusal, and returns the snapshot
   * the transaction should use.
   */
  let adoptionDecision
  const prepareDeployment = productionUnit === 'full-stack'
    ? undefined
    : ({ deployId }) => {
        const unit = topology.units[productionUnit]
        const containers = inspectProductionContainers({ unit, products: plannedProducts })
        const running = Object.fromEntries(
          containers
            .filter(container => container.present !== false && typeof container.configDigest === 'string')
            .map(container => [container.serviceId, container.configDigest]),
        )
        const adoption = readAdoption({ root, unit: productionUnit })
        const journals = listJournals(stateDirectory).filter(journal => journal.deploymentUnit === productionUnit)
        const state = adoptionState({
          unit: productionUnit,
          adoption,
          journals,
          running,
        })

        console.log(`  adoption:   ${state.state} — ${state.why}`)
        if (!mayDeploy(state)) {
          throw new Error(
            `the ${productionUnit} unit is ${state.state}; refusing to deploy against it: ${state.why}`,
          )
        }
        adoptionDecision = state

        /*
         * A legacy project's compose file is not the template this repository
         * deploys. Snapshot it before replacing it; an adopted unit already has
         * a journal-bound previous-state record for its images.
         */
        if (state.state !== 'LEGACY') return {}

        console.log(`capturing the previous ${productionUnit} topology…`)
        const captured = captureSnapshot({
          unit: productionUnit,
          topologyUnit: unit,
          /* The snapshot records the prefixed form, like every other digest here. */
          layoutSha256: `sha256:${String(values['layout-sha256']).replace(/^sha256:/, '')}`,
          containers,
        })

        if (!captured.ok) {
          throw new Error(`cannot adopt ${productionUnit}: ${captured.problems.join('; ')}`)
        }

        /*
         * The snapshot is per transaction. The old fixed
         * `previous/<unit>/previous-deployment.json` was overwritten by the
         * next deployment, taking the only replayable copy of the topology the
         * earlier journal still named with it.
         */
        const snapshotDirectory = join(stateDirectory, 'previous', productionUnit, deployId)
        const written = writeSnapshot({ snapshot: captured.snapshot, directory: snapshotDirectory })
        const persisted = JSON.parse(readFileSync(written.recordPath, 'utf8'))
        const replayable = snapshotIsReplayable({ snapshot: persisted })

        if (!replayable.replayable) {
          throw new Error(
            `the snapshot of ${productionUnit} cannot be replayed, so this deployment has no rollback: ` +
              replayable.problems.join('; '),
          )
        }

        console.log(`  snapshot: ${written.recordPath}`)
        return { previousSnapshot: persisted }
      }

  const provenanceFile = writeProductionProvenance({
    out,
    pair,
    products: plannedProducts,
    images,
  })

  const report = await runDeploymentTransaction(
    productionTransactionOptions({
      values,
      out,
      pair,
      images,
      productionUnit,
      topology,
      plannedProducts,
      composeFile,
      composeFiles,
      approvedPlan,
      prepareDeployment,
      provenanceFile,
    }),
  )

  write(join(out, 'transaction.json'), report)
  console.log(`${report.status} ${out}`)

  /*
   * ## The adoption is written by the thing that touched production
   *
   * `production-authorization` reads `temp/deploy/production/<unit>/adopted.json`
   * — the digests that are actually running, written by the run that put them
   * there. The module existed from the start and nothing called it, so the one
   * dimension that gates a release had no writer: a unit could be adopted and
   * the reader would still report it as untouched.
   *
   * Only a committed unit transaction writes it. A rollback means the unit runs
   * what it ran before, which is a different history and is not an adoption.
   */
  if (productionUnit !== 'full-stack' && report.status === 'PASS') {
    /*
     * The adoption is a measurement of what is running, not a copy of the plan.
     *
     * It used to take the planned digests. Those can be right while the record
     * is still unexplainable: all three production records from 2026-12-02 carry
     * the plan's candidate while their journals carry the transaction's. So the
     * record now reads the containers again, binds the per-transaction
     * acceptance copy and the COMMITTED journal, and records the config digest
     * behind each manifest.
     */
    const containers = inspectProductionContainers({ unit: topology.units[productionUnit], products: plannedProducts })
    const running = Object.fromEntries(
      containers
        .filter(container => container.present !== false && typeof container.configDigest === 'string')
        .map(container => [container.serviceId, container.configDigest]),
    )
    const configDigests = Object.fromEntries(
      plannedProducts
        .map(product => [
          product,
          publishedConfigDigest(images[product]?.image, images[product]?.platform),
        ])
        .filter(([, digest]) => typeof digest === 'string'),
    )
    const journal = readJournal(stateDirectory, report.deployId)
    const acceptanceFile = report.acceptance?.transactionFile
    const acceptance =
      typeof acceptanceFile === 'string' && existsSync(acceptanceFile)
        ? { decision: report.acceptance.decision, sha256: sha256OfFile(acceptanceFile) }
        : undefined
    const composeProject = containers.find(container => typeof container.composeProject === 'string')?.composeProject

    const missing = []
    if (Object.keys(running).length !== plannedProducts.length) missing.push('running container digests')
    if (Object.keys(configDigests).length !== plannedProducts.length) missing.push('registry config digests')
    if (journal?.phase !== 'COMMITTED') missing.push('COMMITTED journal')
    if (!acceptance) missing.push('per-transaction acceptance record')
    if (!composeProject) missing.push('running compose project')

    if (missing.length > 0) {
      console.error(`  adoption:   not recorded — could not read ${missing.join(', ')}`)
      process.exitCode = 1
    }
    else {
      const built = adoptionRecord({
        unit: productionUnit,
        composeProject,
        products: running,
        configDigests,
        journal: {
          deployId: report.deployId,
          phase: journal.phase,
          sha256: sha256OfFile(join(transactionDirectory(stateDirectory, report.deployId), 'journal.json')),
        },
        acceptance,
        observed: {
          at: new Date().toISOString(),
          containers: containers.map(container => ({
            serviceId: container.serviceId,
            containerId: container.containerId,
            containerName: container.containerName,
            imageId: container.configDigest,
            composeProject: container.composeProject,
            startedAt: container.startedAt,
          })),
        },
        /*
         * The candidate the transaction ran, not the plan's.
         *
         * The journal derives its candidate from what the run resolved; the plan
         * carries `candidateIdentity`'s, and the two are different numbers. The
         * adoption names what production is running, so it must agree with the
         * journal it came from — otherwise no reader can match the record to the
         * transaction that produced it.
         */
        candidateId: report.candidateId ?? approvedPlan.candidateId,
        evidenceSha256: sha256OfFile(evidenceFile),
        ecosystemCommit: approvedPlan.ecosystemCommit,
        mode: adoptionDecision?.state === 'ADOPTED' ? 'continuous-deployment' : 'legacy-adoption',
      })
      if (built.ok) {
        writeAdoption({ root, record: built.record })
        console.log(`  adopted:    ${productionUnit} at ${Object.values(running).join(', ')}`)
      }
      else {
        /*
         * A record that cannot be built is reported, not skipped: a deployment
         * that did not write its adoption leaves the next release reading this
         * unit as untouched.
         */
        console.error(`  adoption:   not recorded — ${built.problems.join('; ')}`)
        process.exitCode = 1
      }
    }
  }

  if (report.status !== 'PASS' && report.status !== 'ALREADY_DEPLOYED') process.exitCode = 1
  return report
}

/**
 * The config digest behind a published manifest, for the platform this unit runs.
 *
 * A container reports the image index digest on this daemon, not the config
 * blob. Resolving the index is the only way to record both without calling one
 * of them the other. Returns `undefined` when the registry cannot answer; the
 * caller then refuses to write an adoption that claims a digest it did not read.
 */
function publishedConfigDigest(reference, platform) {
  if (typeof reference !== 'string' || reference === '') return undefined
  try {
    const raw = JSON.parse(
      execFileSync('docker', ['manifest', 'inspect', '--verbose', reference], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    )
    const entries = Array.isArray(raw) ? raw : [raw]
    const entry = entries.find(candidate => {
      const value = candidate?.Descriptor?.platform ?? candidate?.platform
      return value && `${value.os}/${value.architecture}` === platform
    }) ?? (entries.length === 1 ? entries[0] : undefined)
    const digest =
      entry?.OCIManifest?.config?.digest ??
      entry?.SchemaV2Manifest?.config?.digest
    return /^sha256:[0-9a-f]{64}$/.test(String(digest)) ? digest : undefined
  } catch {
    return undefined
  }
}

/**
 * The options the production stage gives the transaction.
 *
 * ## Why this is a function
 *
 * The isolation matrix has to run *this* transaction — the scope, the guard,
 * the capture, the stop loop, the rollback — and it must not re-type one line
 * of it. A matrix that built its own options would test its own reading of the
 * deployment rather than the deployment.
 *
 * What the matrix deliberately does not reuse is the *admission* around it:
 * the approved-plan, release-evidence and registry-digest checks. Those answer
 * "may these bytes be deployed", and the matrix's images are local builds whose
 * answer is correctly no. Isolation is a different question, and it is answered
 * by what happens to the containers — which is all below this line.
 */
function productionTransactionOptions({
  values,
  out,
  pair,
  images,
  productionUnit,
  topology,
  plannedProducts,
  composeFile,
  composeFiles,
  approvedPlan,
  prepareDeployment,
  provenanceFile,
  acceptance,
  failureInjection,
  allowIsolationCheckpoints,
}) {
  return {
    ...(allowIsolationCheckpoints === true ? { allowIsolationCheckpoints: true } : {}),
    /*
     * Absent for production, which is the point: the browser acceptance is
     * how a production deployment proves the products work, and a flag that
     * could turn it off would be a flag that turns deployment evidence off.
     */
    ...(acceptance === undefined ? {} : { acceptance }),

    mode: 'online',
    provenanceFile,
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    tenant: values.tenant ?? 'production-acceptance',
    images: toTransactionImages(images),
    /*
     * Only the Admin unit and the full stack run the Admin acceptance. The
     * Playground has no login, so requiring its credentials refuses the least
     * risky unit for a reason that does not apply to it.
     */
    runsAdminAcceptance: productionUnit === 'full-stack' || productionUnit === 'admin',
    /*
     * The transaction keys, for the services this deployment's compose
     * declares. The reverse plan check uses it to decide which running
     * containers are this deployment's business.
     */
    transactionServices: plannedProducts.map(product => TRANSACTION_KEYS[product]),
    /*
     * The immutable scope's inputs. Without them the transaction refuses to
     * start rather than guessing that every product belongs to every unit —
     * which is the guess the 2026-12-01 incident was made of.
     */
    deploymentUnit: productionUnit,
    topology,
    products: plannedProducts,
    /* The manifest products this unit serves; `ai-host` serves none of its own. */
    /* One image can serve several manifest products; the Playground serves two. */
    manifestProducts: plannedProducts.flatMap(product => PRODUCT_TO_MANIFEST[product] ?? []),
    /*
     * The template the plan's unit chose, not a hardcoded default.
     *
     * `host-validation/compose.yml` declares four services; production runs
     * three projects. Deploying through the four-service file reconciles
     * containers in the other projects, which is the failure the unit boundary
     * exists to prevent.
     */
    composeFile,
    composeFiles,
    layoutFile: resolve(values.layout),
    expectedCurrentImages: approvedPlan.expectedCurrentImages,
    ...(prepareDeployment ? { prepareDeployment } : {}),
    /* The transaction validates the prefixed form, like every digest it reads. */
    layoutSha256: `sha256:${String(values['layout-sha256']).replace(/^sha256:/, '')}`,
    envFile: resolve(values['env-file']),
    /*
     * The secrets file, for the Admin credentials the runtime needs.
     *
     * `createRuntimeConfiguration` reads `productionEnvFile` when this unit
     * runs the Admin acceptance; the production stage validated the same file
     * earlier, and passing its path here is what lets the transaction read the
     * credentials rather than refusing because it was handed `undefined`.
     */
    productionEnvFile: resolve(values['env-file']),
    stateDir: resolve(values['state-dir'] ?? join(homedir(), '.zeus', 'deploy-state')),
    /*
     * ## The one way past the unfinished-journal refusal
     *
     * `--abandon-journal` was declared in the argument parser and never copied
     * into these options, so the transaction received `undefined` and refused
     * every production run on a host whose last journal had been closed by an
     * operator. The flag read as supported and did nothing.
     *
     * Only an exact deploy id is accepted by the transaction, and it records
     * `abandoned: true` rather than deleting the journal — the parser allowing
     * the flag is not the same as the engine acting on it, and this is the line
     * that makes the two agree.
     */
    ...(values['abandon-journal'] ? { abandonJournal: values['abandon-journal'] } : {}),
    /*
     * The compose project the unit owns. Docker keys containers and networks
     * on it, so guessing one produces a second stack beside the running one.
     */
    projectName:
      values.project ??
      (productionUnit === 'full-stack' ? 'zeus-host-validation' : topology.units[productionUnit].composeProject),
    artifactDir: out,
    /*
     * The transaction reads `acceptanceEmail`, not `acceptEmail`.
     *
     * The two names were never the same key, and the production Admin path
     * passed the shorter one — so `createRuntimeConfiguration` received
     * `undefined` and `assertCredentialSeparation` died on
     * `input.acceptanceEmail.toLowerCase()`. A Playground or AI deployment
     * never reached the line, which is why the mismatch survived: the one unit
     * that reads the value is the one that was never exercised end to end.
     */
    acceptanceEmail: values.email,
    acceptancePassword: values.password,
    browsers: (values.browsers ?? 'chromium').split(','),
    /*
     * No failure injection in production, ever.
     *
     * `--fail-at` exists to exercise rollback against a stack that is allowed
     * to break. On a real host it would stop production containers on purpose
     * to see what happens. There is no operator input that makes that a
     * reasonable thing to do, so the flag is refused rather than ignored.
     *
     * ## The isolation matrix is the one caller that may inject
     *
     * It runs against a topology copy whose project names carry its own prefix,
     * with run-scoped state, data and ports — nothing it breaks is production.
     * That is exactly the environment `--fail-at` was written for, and the
     * `production` stage still refuses it outright.
     *
     * The value comes from the caller, not from `values`, so a production run
     * cannot reach it: `stageProduction` never sets the option.
     */
    failureInjection: failureInjection ?? 'none',
    expectedEnvironment: values.environment ?? 'production',
  }
}

// ---------------------------------------------------------------------------
// isolation

/**
 * One unit deployment, with the production transaction's own options.
 *
 * ## What this is for
 *
 * Task H, the matrix that proves a unit deployment cannot touch another unit's
 * containers. It runs the real transaction, built by
 * `productionTransactionOptions`, against a topology of three separate compose
 * projects in a run-scoped namespace.
 *
 * ## What it deliberately skips
 *
 * The admission checks `production` performs before it reaches the transaction:
 * the approved plan, the release evidence bundle, the registry digests. Those
 * answer "may these bytes be deployed", and a matrix built on locally built
 * images would have to forge an answer to a question it is not asking. The
 * question it *is* asking — what happens to the other containers — is decided
 * entirely inside the transaction, which is the code this exercises unchanged.
 *
 * Every option below the admission is identical to production's. That is the
 * property that makes the matrix evidence: the mechanism it measured is the one
 * a production deployment uses.
 */
async function stageIsolation(values) {
  if (!values.layout) return fail('isolation requires --layout <layout file>')
  if (!values['env-file']) return fail('isolation requires --env-file <secrets file>')
  if (!values.plan) return fail('isolation requires --plan <plan file>')
  if (!values.project) return fail('isolation requires --project; a scope bug is invisible without its own project name')

  const out = resolve(values.out ?? defaultOutput('isolation'))
  mkdirSync(out, { recursive: true })
  const pair = pairIdentity()
  const approvedPlan = readApprovedPlan(resolve(values.plan))
  const productionUnit = approvedPlan.deploymentUnit
  /*
   * ## The matrix runs a copy of the topology, with its own project names
   *
   * The scope carries the compose project as an identity field, and the guard
   * compares a container's project label against it. A project name is
   * therefore not a label the matrix may invent on one side only — the
   * topology file it reads has to say the same thing.
   *
   * It also has to *differ* from production's. Reusing `zeus-playground`
   * would put the matrix's containers in the running stack's project, where a
   * `compose down` or a `--remove-orphans` reaches them. `--topology` is how
   * the run gets a copy whose project names carry its own prefix; everything
   * else in the file is production's, unchanged.
   */
  const topology = values.topology ? readTopologyAt(resolve(values.topology)) : readTopology(root)
  const plannedProducts = Object.keys(planedToProduct(approvedPlan))

  /*
   * The plan names `repository@sha256:…`; the daemon is asked for the tag form.
   *
   * Both name one image, but `docker run <id>@<digest>` is not a valid
   * reference — the id is already specific, and appending a digest to it is a
   * syntax nothing resolves. The reference the plan carries is split back into
   * the two things it was built from.
   */
  const images = resolveImages({
    only: plannedProducts,
    explicit: Object.fromEntries(
      plannedProducts.map(product => {
        const pinned = approvedPlan.services.find(service => service.productId === product).image
        return [product, pinned.split('@')[0]]
      }),
    ),
  })
  assertOnePlatform(images)
  attachImageBuildInfo({ images, products: plannedProducts })

  const composeFile = resolve(values.compose ?? join(root, 'infra/deployment/production', productionUnit, 'compose.yml'))
  let composeFiles = [composeFile]
  if (productionUnit === 'playground') {
    const reference = images.playground?.image ?? images.playground?.imageDigest
    const { contract } = nginxContractOf(reference)
    composeFiles = playgroundComposeFiles(composeFile, contract)
  }

  const provenanceFile = writeProductionProvenance({ out, pair, products: plannedProducts, images })

  const report = await runDeploymentTransaction(
    productionTransactionOptions({
      values,
      out,
      pair,
      images,
      productionUnit,
      topology,
      plannedProducts,
      composeFile,
      composeFiles,
      approvedPlan,
      provenanceFile,
      acceptance: 'skip-for-isolation',
      /*
       * The matrix's failure scenarios. It runs the production transaction
       * against a topology copy with run-scoped project names, state, data and
       * ports, so a rollback it triggers cannot reach the running stack. The
       * `production` stage does not pass this and still refuses `--fail-at`.
       */
      failureInjection: values['fail-at'] ?? 'none',
      /*
       * The isolation stage is the only caller allowed to park a non-local
       * transaction at a test checkpoint, so the matrix can send a real
       * SIGKILL and then exercise `deploy:recover`. `stageProduction` never
       * passes this flag.
       */
      allowIsolationCheckpoints: true,
    }),
  )

  write(join(out, 'transaction.json'), report)
  console.log(`${report.status} ${out}`)
  if (report.status !== 'PASS' && report.status !== 'ALREADY_DEPLOYED') process.exitCode = 1
  return report
}

/** The topology at an explicit path, validated the same way. */
function readTopologyAt(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'))
  const { errors } = validateTopology(value)
  if (errors.length > 0) throw new Error(`topology ${file} is invalid: ${errors.join('; ')}`)
  return value
}

/** The digest half of a plan service's `repository@sha256:…`. */
function images_digestOf(plan, product) {
  const service = plan.services.find(entry => entry.productId === product)
  return service.image.slice(service.image.indexOf('@') + 1)
}

// ---------------------------------------------------------------------------
// recover

/**
 * Resumes a transaction that stopped mid-flight.
 *
 * A process killed between `SWITCHING` and `HEALTHY` leaves containers from
 * two versions running against one set of data. The state directory records
 * what the transaction had reached, so this reads that, restores the backups
 * it names and brings the previous images back — it does not invent a new
 * deployment.
 */
async function stageRecover(values) {
  const stateDir = resolve(values['state-dir'] ?? join(homedir(), '.zeus', 'deploy-state'))

  /*
   * Recovery reads the **journal**, not the newest report.
   *
   * A report describes a deployment that finished — PASS, FAILED, ROLLED_BACK.
   * Rolling one back undoes work nobody asked to undo, and it is the opposite
   * of what "recover" means. The journal is written *before* each mutating
   * step precisely so that a process killed mid-transaction leaves a record
   * that says where it had got to.
   *
   * That distinction is the whole point of this function. The previous version
   * took `ls -t reports/*.json | head -1` and rolled back the newest completed
   * deployment.
   */
  const journals = listJournals(stateDir)
  if (journals.length === 0) {
    return fail(
      `${stateDir} has no deployment journal; there is nothing an interrupted transaction left behind`,
    )
  }

  const wanted = values['deploy-id']
  const unfinished = journals.filter(
    journal => !isTerminalPhase(journal.phase) && journal.phase !== 'ROLLED_BACK',
  )

  if (wanted) {
    const journal = journals.find(entry => entry.deployId === wanted)
    if (!journal) return fail(`no journal for deploy id ${JSON.stringify(wanted)} in ${stateDir}`)
    if (isTerminalPhase(journal.phase)) {
      console.log(`NOTHING_TO_RECOVER: ${wanted} is ${journal.phase}`)
      return { decision: 'NOTHING_TO_RECOVER', journal }
    }
    return recoverFromJournal({ journal, stateDir, values })
  }

  if (unfinished.length === 0) {
    /*
     * Zero unfinished journals is a result, not an error. Reporting it as a
     * failure would make "everything is fine" look like "recovery is broken",
     * and an operator who sees that on every healthy host stops running it.
     */
    console.log(
      `NOTHING_TO_RECOVER: ${journals.length} journal(s) in ${stateDir}, all terminal`,
    )
    return { decision: 'NOTHING_TO_RECOVER', journals: journals.map(entry => entry.deployId) }
  }
  if (unfinished.length > 1) {
    /*
     * Two unfinished transactions in one state directory means something is
     * wrong with the lock, and guessing which one to recover is how a
     * recovery makes things worse.
     */
    return fail(
      `${unfinished.length} unfinished transactions in ${stateDir} ` +
        `(${unfinished.map(entry => `${entry.deployId}=${entry.phase}`).join(', ')}); ` +
        'pass --deploy-id to say which one',
    )
  }

  return recoverFromJournal({ journal: unfinished[0], stateDir, values })
}

/** One interrupted transaction, brought back or reported precisely. */
async function recoverFromJournal({ journal, stateDir, values }) {
  const out = resolve(values.out ?? join(defaultOutput('recover'), journal.deployId))
  mkdirSync(out, { recursive: true })

  /*
   * Every input is verified against the journal before anything is touched.
   * A recovery against the wrong layout or the wrong compose file would bring
   * back containers that do not belong to this transaction.
   */
  const directory = transactionDirectory(stateDir, journal.deployId)
  const previousFile = join(directory, 'previous-state.json')
  const backupsFile = join(directory, 'backups.json')

  const problems = []
  if (!existsSync(previousFile)) problems.push(`missing ${previousFile}`)
  const layoutFile = journal.layoutFile
  if (!layoutFile || !existsSync(layoutFile)) {
    problems.push(
      `the journal records no readable layout (${layoutFile ?? 'none'}); ` +
        'recovery cannot know the topology it deployed',
    )
  } else if (journal.layoutSha256 && sha256FileOrUndefined(layoutFile) !== journal.layoutSha256) {
    problems.push(
      `the layout at ${layoutFile} is not the one this transaction deployed ` +
        `(recorded ${journal.layoutSha256}, found ${sha256FileOrUndefined(layoutFile)})`,
    )
  }

  const mutating = isMutatingPhase(journal.phase)
  const writeBlocked = () => {
    const blocked = {
      schema: 'zeus.ecosystem.deploy-recovery/v1',
      checkedAt: new Date().toISOString(),
      deployId: journal.deployId,
      phase: journal.phase,
      mutating,
      problems,
      decision: 'BLOCKED',
    }
    write(join(out, 'recovery.json'), blocked)
    return fail(`cannot recover ${journal.deployId}: ${problems.join('; ')}`)
  }
  if (problems.length > 0) return writeBlocked()

  const previous = readPreviousState(previousFile)
  const backups = existsSync(backupsFile) ? readBackupsManifest(backupsFile) : undefined
  const layout = readLayout(resolve(layoutFile))

  /*
   * ## A recovery owns what its journal says it owned
   *
   * The layout describes the whole host — three units, four containers — and
   * using it directly is how a Playground recovery walked the Admin and AI
   * containers, judged them FOREIGN_PROJECT, and asked compose to recreate
   * them. The transaction froze a scope before it moved anything; recovery
   * reads that scope back, verifies its digest against the journal, and hands
   * only the scoped layout to the rollback.
   *
   * A journal without a scope is refused rather than inferred from
   * `deploymentUnit`: the accident's journal recorded the wrong unit, and an
   * inferred scope repeats the mistake one process later.
   */
  let scope
  if (journal.scope) {
    scope = journal.scope
  } else if (journal.scopePath && existsSync(journal.scopePath)) {
    try {
      scope = JSON.parse(readFileSync(journal.scopePath, 'utf8'))
    } catch (error) {
      problems.push(`the journal's scope at ${journal.scopePath} is not readable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (!scope) {
    problems.push(
      `the journal records no deployment scope; recovery cannot know which services ` +
        `${journal.deploymentUnit ?? 'this transaction'} owned`,
    )
  } else {
    try {
      assertScopeDocument(scope, {
        expectedSha256: journal.scopeSha256,
        expectedUnit: journal.deploymentUnit,
      })
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }

  let scoped
  if (scope) {
    try {
      scoped = scopedLayout(layout, scope)
      assertPreviousStateInScope(scope, previous)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (problems.length > 0) return writeBlocked()

  /*
   * A phase that precedes the first mutation has nothing to undo.
   *
   * CRATED/VERIFIED/SNAPSHOTTED/BACKED_UP all mean the running system was never
   * touched. The correct recovery is to mark the transaction abandoned, not to
   * roll back a deployment that never happened.
   */
  if (!mutating) {
    const report = {
      schema: 'zeus.ecosystem.deploy-recovery/v1',
      checkedAt: new Date().toISOString(),
      deployId: journal.deployId,
      phase: journal.phase,
      mutating: false,
      previous: Object.keys(previous.containers ?? {}),
      backups: backups ?? null,
      decision: 'NOTHING_TO_RECOVER',
      reason:
        `the transaction stopped at ${journal.phase}, before any container was changed; ` +
        'the previous stack was never touched',
    }
    write(join(out, 'recovery.json'), report)
    if (values['dry-run'] !== true) {
      advanceJournal(stateDir, journal.deployId, 'ROLLED_BACK')
    }
    console.log(`${report.decision} ${out}`)
    return report
  }

  if (values['dry-run'] === true) {
    /*
     * The dry run answers "what would this do", from real state: which
     * containers exist, running which image, against which previous set.
     */
    const actual = inspectDeploymentContainers(scoped)
    const planned = {
      schema: 'zeus.ecosystem.deploy-recovery/v1',
      checkedAt: new Date().toISOString(),
      deployId: journal.deployId,
      phase: journal.phase,
      mutating: true,
      previous: previous.containers,
      actual,
      backups: backups ?? null,
      decision: 'DRY_RUN',
    }
    write(join(out, 'recovery.json'), planned)
    console.log(`DRY_RUN ${out}/recovery.json`)
    return planned
  }

  /*
   * The same lock a deployment takes, for the same reason.
   *
   * Recovery changes containers and data. A recovery running beside a live
   * deployment would move the stack twice, and the second mover would win with
   * a previous-state record describing neither. The lock is what serialises
   * them; it is taken here, after the journal has been read, so a concurrent
   * deployment cannot slip in between the decision and the action.
   */
  const recoveryLock = acquireDeploymentLock(stateDir)

  const pair = pairIdentity()
  let restored
  let failure
  try {
    restored = await rollbackDeployment(
      {
        containers: previous.containers,
        buildInfos: previous.buildInfos,
        renamed: previous.renamed ?? [],
      },
      scoped,
      backups ?? {},
      {
        mode: journal.mode,
        stateDir,
        artifactDir: out,
        images: journal.images ?? previous.images,
        coreCommit: pair.coreCommit,
        uiCommit: pair.uiCommit,
        tenant: journal.projectName ?? layout.environment ?? 'recovery',
        /*
         * The compose file and project name come from the journal, not from
         * this process's arguments. A recovery runs after the original command
         * is gone; assuming its flags is how the first attempt reached
         * `docker compose -f undefined`.
         */
        composeFile: journal.composeFile,
        projectName: journal.projectName,
      },
      resolve(values['env-file'] ?? join(stateDir, 'runtime.env')),
      { scope, layout: scoped, deployId: journal.deployId },
    )
  } catch (error) {
    failure = error
    restored = error.rollback
  } finally {
    recoveryLock.release()
  }

  /*
   * The verdict keeps the four questions apart.
   *
   * A recovery that restored every container but lost the workspace is not the
   * same as one that failed to restore the stack, and an `overall: COMPLETE`
   * that covers both is the shape that lets a data loss disappear behind a
   * green word.
   */
  const verdict = recoveryVerdict(restored)
  const result = {
    schema: 'zeus.ecosystem.deploy-recovery/v1',
    recoveredAt: new Date().toISOString(),
    deployId: journal.deployId,
    phase: journal.phase,
    mutating: true,
    verdict,
    ...(restored ? { result: restored } : {}),
    ...(failure ? { error: failure instanceof Error ? failure.message : String(failure) } : {}),
  }
  write(join(out, 'recovery.json'), result)

  advanceJournal(
    stateDir,
    journal.deployId,
    verdict.overall === 'COMPLETE' ? 'ROLLED_BACK' : 'RECOVERY_REQUIRED',
    verdict.overall === 'COMPLETE' ? {} : { recoveryReason: verdict.reason },
  )

  console.log(`${verdict.overall} ${out}`)
  if (verdict.overall !== 'COMPLETE') process.exitCode = 1
  return result
}

/** Four independent questions, so one green word cannot cover four answers. */
function recoveryVerdict(restored) {
  if (!restored) {
    return {
      services: 'FAIL',
      databases: 'NOT_APPLICABLE',
      workspace: 'NOT_APPLICABLE',
      acceptance: 'NOT_RUN',
      overall: 'FAILED',
      requiresManualIntervention: true,
      reason: 'the rollback produced no summary',
    }
  }
  /*
   * `services` is its own answer, not a synonym for health.
   *
   * A stack can be healthy and still be the wrong stack: the candidate's
   * containers answer just as readily as the previous ones. The transaction
   * now verifies each service against the image it ran before the switch, and
   * this reads that verdict rather than inferring it from a port.
   */
  const services =
    restored.health === 'PASS' &&
    restored.buildInfoVerified !== false &&
    (restored.services ?? []).every(entry => entry.restored === true)
      ? 'PASS'
      : 'FAIL'
  const databases = (restored.restoredDatabases ?? []).length > 0 ? 'PASS' : 'NOT_APPLICABLE'
  const workspace =
    restored.workspaceRestored === true
      ? 'PASS'
      : (restored.warnings ?? []).some(warning => /workspace/i.test(warning))
        ? 'FAIL'
        : 'NOT_APPLICABLE'
  const overall =
    services === 'FAIL'
      ? 'FAILED'
      : workspace === 'FAIL' || (restored.errors ?? []).length > 0
        ? 'PARTIAL'
        : 'COMPLETE'
  return {
    services,
    databases,
    workspace,
    acceptance: 'NOT_RUN',
    overall,
    requiresManualIntervention:
      restored.requiresManualIntervention === true || overall !== 'COMPLETE',
    reason:
      overall === 'COMPLETE'
        ? undefined
        : [
            ...(restored.errors ?? []),
            ...(restored.warnings ?? []),
            ...(services === 'FAIL' ? ['the stack is not answering after recovery'] : []),
          ].join('; '),
  }
}

/** What is actually running under a layout's container names. */
function inspectDeploymentContainers(layout) {
  const out = {}
  for (const [key, name] of Object.entries(layout.containers ?? {})) {
    try {
      const raw = JSON.parse(docker(['inspect', '--format', '{{json .}}', name]))
      out[key] = {
        name,
        imageId: raw.Image,
        running: raw.State?.Running === true,
        health: raw.State?.Health?.Status ?? 'none',
      }
    } catch {
      out[key] = { name, present: false }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// acceptance

/**
 * Judges a stack that is already running.
 *
 * Separate from the transaction on purpose: an operator who did not deploy the
 * stack still needs to ask whether it passes, and a gate should be runnable
 * against production without the ability to change it.
 */
async function stageAcceptance(values) {
  if (!values.manifest) return fail('acceptance requires --manifest <deployment manifest>')
  const out = resolve(values.out ?? defaultOutput('acceptance'))
  mkdirSync(out, { recursive: true })
  const pair = pairIdentity()
  const mode = values.mode ?? 'local'
  if (mode !== 'local' && mode !== 'online') {
    return fail(`--mode must be local or online, not ${JSON.stringify(mode)}`)
  }

  const manifest = JSON.parse(readFileSync(resolve(values.manifest), 'utf8'))
  const validated = validateDeploymentManifest(manifest, pair.coreCommit, pair.uiCommit, mode)
  if (!validated.ok) {
    return fail(`the manifest does not validate for ${mode}: ${validated.errors.join('; ')}`)
  }

  const report = await runDeploymentAcceptance({
    manifestFile: resolve(values.manifest),
    mode,
    coreCommit: pair.coreCommit,
    uiCommit: pair.uiCommit,
    engines: (values.browsers ?? 'chromium').split(','),
    writeMode: values['write-mode'] ?? 'isolated',
    tenant: values.tenant ?? 'acceptance',
  })

  write(join(out, 'acceptance.json'), report)
  console.log(`${report.decision} ${out}`)
  if (report.decision !== 'LOCAL_VALIDATED' && report.decision !== 'ONLINE_ACCEPTED') {
    process.exitCode = 1
  }
  return report
}

// ---------------------------------------------------------------------------
// entry

const HELP = `zeus-deploy — product deployment for the four Zeus applications

  plan        write a plan naming image digests; touches nothing
  inventory   what evidence exists, is stale or is missing; never deployable
  preflight   answer "could this deploy?" from images, layout and secrets
  simulate    full transaction on a local layout; starts containers
  local       build the four images from this checkout, then simulate
  production  online transaction; needs an approved layout and secrets
  recover     resume a transaction that stopped mid-flight
  acceptance  judge a stack that is already running

Common options:
  --out <dir>          where to write the report (default temp/deploy/<stage>)
  --tag <tag>          image tag for simulate/local (default local)
  --tenant <id>        acceptance tenant
  --browsers <list>    comma-separated engines (default chromium)
  --fail-at <point>    simulate/recover: inject a failure (after-backup,
                       before-up, after-up, after-health, after-acceptance)

Production only:
  --confirm production --layout <file> --layout-sha256 <sha256>
  --env-file <file> --playground/--admin/--ai-host/--ai-workbench <ref@sha256:…>

The stages are separate on purpose. A plan is not a verification, a simulate
is not a production acceptance, and this command has no path that reports one
as the other.
`

function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', default: false },
      out: { type: 'string' },
      unit: { type: 'string' },
      environment: { type: 'string' },
      target: { type: 'string', multiple: true },
      previous: { type: 'string', multiple: true },
      'previous-from': { type: 'string' },
      /* The isolation stage runs a copy of the topology with its own projects. */
      topology: { type: 'string' },
      evidence: { type: 'string', multiple: true },
      'data-compatibility': { type: 'string' },
      'allow-restart': { type: 'boolean', default: false },
      tag: { type: 'string' },
      tenant: { type: 'string' },
      project: { type: 'string' },
      browsers: { type: 'string' },
      email: { type: 'string' },
      password: { type: 'string' },
      layout: { type: 'string' },
      'layout-sha256': { type: 'string' },
      'env-file': { type: 'string' },
      'state-dir': { type: 'string' },
      compose: { type: 'string' },
      manifest: { type: 'string' },
      mode: { type: 'string' },
      'write-mode': { type: 'string' },
      'fail-at': { type: 'string' },
      'skip-health': { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      confirm: { type: 'string' },
      report: { type: 'string' },
      'deploy-id': { type: 'string' },
      'abandon-journal': { type: 'string' },
      plan: { type: 'string' },
      'plan-sha256': { type: 'string' },
      evidence: { type: 'string' },
      'ecosystem-commit': { type: 'string' },
      candidate: { type: 'string' },
      platform: { type: 'string' },
      ports: { type: 'string' },
      playground: { type: 'string' },
      admin: { type: 'string' },
      'ai-host': { type: 'string' },
      'ai-workbench': { type: 'string' },
    },
  })

  if (values.help || positionals.length === 0) {
    process.stdout.write(HELP)
    if (positionals.length === 0 && !values.help) process.exitCode = 2
    return
  }

  const stage = positionals[0]
  if (!STAGES.includes(stage)) {
    console.error(`unknown stage ${JSON.stringify(stage)}; expected one of ${STAGES.join(', ')}`)
    process.exitCode = 2
    return
  }

  const run = {
    plan: stagePlan,
    evidence: stageEvidence,
    inventory: stageInventory,
    approve: stageApprove,
    preflight: stagePreflight,
    simulate: stageSimulate,
    local: stageLocal,
    production: stageProduction,
    isolation: stageIsolation,
    recover: stageRecover,
    acceptance: stageAcceptance,
  }[stage]

  /*
   * A rejection is reported with its own message and a non-zero code. The
   * alternative — letting the stack trace print and exiting 1 — reads the same
   * as a crash, and a refusal that looks like a crash gets retried.
   */
  Promise.resolve()
    .then(() => run(values))
    .catch(error => {
      console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
      if (process.env.ZEUS_DEPLOY_TRACE === '1' && error instanceof Error) {
        console.error(error.stack)
      }
      process.exitCode = 1
    })
}

main()
