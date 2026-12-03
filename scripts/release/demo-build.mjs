/**
 * Builds one demo unit for linux/amd64, pushes it to TCR, and records the
 * registry digest the deploy step must pin.
 *
 * The R26 publication path is deliberately heavier: it preflights a release
 * candidate, verifies published pairs and refuses a tag that already names
 * other bytes. The demo path needs the same immutability property — deploy by
 * digest, never by tag — without the release ceremony.
 *
 * Usage:
 *   node scripts/release/demo-build.mjs --unit playground \
 *     --commit <40-hex> --run-id 123 --out temp/demo/playground.json
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readImageBuildInfo } from './build-image.mjs'

export const SCHEMA = 'zeus.ecosystem.demo-image/v1'
const FULL_SHA = /^[0-9a-f]{40}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/

/**
 * The unit-to-product mapping is read from the deployment topology rather than
 * repeated here. `products.json` is the product contract; a unit with a second
 * product would be a contract change, not a workflow edit.
 */
const UNIT_PRODUCT = {
  playground: 'playground',
  admin: 'admin',
  ai: 'ai-workbench',
}

function docker(args, options = {}) {
  const output = execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    ...options,
  })
  return typeof output === 'string' ? output.trim() : ''
}

export function registryRepository(product, environment = process.env) {
  const host = environment.ZEUS_PRIMARY_REGISTRY_HOST?.trim() || 'ccr.ccs.tencentyun.com'
  const namespace = environment.ZEUS_PRIMARY_NAMESPACE?.trim() || 'zeus123'
  return `${host}/${namespace}/${product}`
}

export function productForUnit(unit, root = process.cwd()) {
  const productId = UNIT_PRODUCT[unit]
  if (!productId) throw new Error(`unknown deployment unit: ${unit}`)

  const file = resolve(root, 'infra/contracts/products.json')
  if (!existsSync(file)) throw new Error(`${file} is missing`)

  const products = JSON.parse(readFileSync(file, 'utf8')).products ?? []
  const product = products.find(entry => entry.productId === productId)
  if (!product) throw new Error(`products.json does not declare ${productId}`)
  if (product.deploymentUnit !== unit) {
    throw new Error(`${productId} declares deploymentUnit ${product.deploymentUnit}, not ${unit}`)
  }
  return product
}

/**
 * Build arguments declared by the product.
 *
 * Playground's sandbox origin is compiled into the bundle, so a missing value
 * is a build error rather than a default. The workflow supplies the three
 * production values; this function refuses to guess them.
 */
export function resolveBuildArgs(product, environment = process.env) {
  const args = {}
  for (const name of product.buildArgs ?? []) {
    const value = environment[name]
    if (value === undefined || value === '') {
      throw new Error(`${product.productId} requires build argument ${name}`)
    }
    args[name] = value
  }
  return args
}

export function buildPlan({ unit, commit, root = process.cwd(), environment = process.env }) {
  if (!FULL_SHA.test(commit ?? '')) throw new Error('--commit must be a full 40-character SHA')
  const product = productForUnit(unit, root)
  const repository = registryRepository(product.productId, environment)
  return {
    unit,
    product,
    commit,
    repository,
    tag: `${repository}:${commit}`,
    buildArgs: resolveBuildArgs(product, environment),
  }
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const unit = flag(args, '--unit') ?? ''
  const commit = flag(args, '--commit') ?? ''
  const runId = Number(flag(args, '--run-id') ?? '0')
  const runUrl = flag(args, '--run-url') ?? ''
  const out = flag(args, '--out')
  const startedAt = Date.now()

  const plan = buildPlan({ unit, commit })
  const root = process.cwd()
  const metadataDir = resolve('temp/demo-build')
  if (!existsSync(metadataDir)) mkdirSync(metadataDir, { recursive: true })
  const metadataFile = resolve(metadataDir, `${unit}.buildx.json`)

  const buildArgs = [
    'buildx',
    'build',
    '--platform',
    'linux/amd64',
    '--provenance=false',
    '--push',
    '--file',
    plan.product.dockerfile,
    '--tag',
    plan.tag,
    '--build-arg',
    `ZEUS_APP_COMMIT=${commit}`,
    '--metadata-file',
    metadataFile,
  ]

  for (const [name, value] of Object.entries(plan.buildArgs)) {
    buildArgs.push('--build-arg', `${name}=${value}`)
  }
  buildArgs.push(plan.product.context)

  console.error(`[demo-build] ${unit}: ${plan.tag}`)
  docker(buildArgs, { cwd: root, stdio: 'inherit' })

  if (!existsSync(metadataFile)) throw new Error('buildx produced no metadata file')
  const metadata = JSON.parse(readFileSync(metadataFile, 'utf8'))
  const digest =
    metadata['containerimage.digest'] ??
    metadata['containerimage.descriptor']?.digest ??
    metadata.digest
  if (!DIGEST.test(digest ?? '')) {
    throw new Error(`buildx recorded no registry digest: ${JSON.stringify(metadata)}`)
  }

  /*
   * Read the image back from the registry, not from the build cache.
   *
   * A push can succeed and still produce an unusable image (wrong platform,
   * missing label). The deploy host will pull this exact digest, so this is
   * the last place where a bad artifact can be stopped without touching the
   * running demo.
   */
  const reference = `${plan.repository}@${digest}`
  docker(['pull', '--platform', 'linux/amd64', reference], { stdio: 'inherit' })

  const verifyTag = `zeus-demo-${unit}:verify`
  docker(['tag', reference, verifyTag])

  const revision = docker([
    'image',
    'inspect',
    verifyTag,
    '--format',
    '{{index .Config.Labels "org.opencontainers.image.revision"}}',
  ])
  if (revision !== commit) {
    throw new Error(`${reference} records revision ${revision || '(none)'}, expected ${commit}`)
  }

  const artifact = plan.product.staticArtifact
    ? readImageBuildInfo(plan.product, verifyTag, root)
    : undefined
  if (artifact) {
    if (!artifact.present) {
      throw new Error(`${reference} carries no usable build-info: ${artifact.reason}`)
    }
    if (artifact.info.app?.commit !== commit) {
      throw new Error(
        `${reference} build-info records ${artifact.info.app?.commit}, expected ${commit}`,
      )
    }
    if (artifact.info.synthetic === true) {
      throw new Error(`${reference} build-info is synthetic`)
    }
  }

  const buildInfo = artifact?.present ? artifact.info : undefined

  const result = {
    schema: SCHEMA,
    unit,
    product: plan.product.productId,
    commit,
    imageDigest: digest,
    imageReference: reference,
    tagReference: plan.tag,
    platform: 'linux/amd64',
    buildSeconds: Math.round((Date.now() - startedAt) / 1000),
    runId,
    runUrl,
    buildArgs: plan.buildArgs,
    buildInfo: buildInfo
      ? {
          commit: buildInfo.app?.commit ?? null,
          builtAt: buildInfo.builtAt ?? null,
          version: buildInfo.version ?? null,
          coreVersion: buildInfo.core?.version ?? null,
          uiVersion: buildInfo.ui?.version ?? null,
          artifactDigest: buildInfo.artifactDigest ?? null,
        }
      : null,
  }

  const text = `${JSON.stringify(result, null, 2)}\n`
  if (out) {
    const absolute = resolve(out)
    if (!existsSync(dirname(absolute))) mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, text)
  }
  process.stdout.write(text)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
