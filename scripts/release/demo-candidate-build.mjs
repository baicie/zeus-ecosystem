/**
 * Builds and publishes one candidate image.
 *
 * Network credentials are deliberately absent from the local build phase:
 * the image is built and inspected first, then published. A tag collision is
 * resolved by reading the existing image and comparing the candidate label; a
 * tag is never overwritten with different bytes.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  CANDIDATE_SET_SCHEMA,
  candidateId,
  candidateTag,
  createCandidateSet,
  sha256Hex,
} from '../deployment/demo-candidate.mjs'
import { publishDelta } from './demo-image-layers.mjs'
import { productForUnit, registryRepository, resolveBuildArgs } from './demo-build.mjs'

export const PLAN_SCHEMA = 'zeus.ecosystem.demo-candidate-build-plan/v1'
export const RESULT_SCHEMA = 'zeus.ecosystem.demo-candidate-image/v1'
export const CANDIDATE_LABEL = 'io.zeus.demo.candidate'
export const SOURCE_MODE_LABEL = 'io.zeus.demo.source'

const FULL_SHA = /^[0-9a-f]{40}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/
const CANDIDATE = /^sha256:[0-9a-f]{64}$/

const BUILD_INFO_PATH = {
  playground: '/usr/share/nginx/html/build-info.json',
  admin: '/app/dist/build-info.json',
  ai: '/usr/share/nginx/html/build-info.json',
}

/**
 * Base images named by a Dockerfile, excluding stage aliases.
 *
 * Candidate identity must include the bytes a mutable tag resolves to. A
 * tag-only identity would let the same candidate name two different builds
 * after `nginx:1.29-alpine` moved.
 */
export function dockerfileBaseImages(source) {
  const stages = new Set()
  const references = []

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.match(
      /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i,
    )
    if (!match) continue
    const reference = match[1]
    const alias = match[2]
    if (!stages.has(reference.toLowerCase())) references.push(reference)
    if (alias) stages.add(alias.toLowerCase())
  }

  return [...new Set(references)]
}

export function productBuildArgs(product, environment = process.env) {
  return resolveBuildArgs(product, environment)
}

export function createPlan({
  unit,
  ecosystemCommit,
  candidateSet,
  install,
  product,
  dockerfile,
  dockerfileSource,
  baseImages,
  environment = process.env,
  runId = 0,
  runUrl = '',
}) {
  if (!FULL_SHA.test(ecosystemCommit ?? '')) {
    throw new Error('ecosystem commit must be a full 40-character SHA')
  }
  if (candidateSet?.schema !== CANDIDATE_SET_SCHEMA) {
    throw new Error(`candidate set schema must be ${CANDIDATE_SET_SCHEMA}`)
  }
  if (Object.keys(baseImages ?? {}).length === 0) {
    throw new Error('candidate build needs resolved base images')
  }
  for (const [reference, digest] of Object.entries(baseImages)) {
    if (!DIGEST.test(digest ?? '')) {
      throw new Error(`base image ${reference} must resolve to a digest`)
    }
  }
  if (typeof install?.lockfileSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(install.lockfileSha256)) {
    throw new Error('install record has no lockfile digest')
  }

  const normalized = createCandidateSet({
    coreManifest: candidateSet.core,
    coreManifestSha256: candidateSet.sources?.core?.manifestSha256,
    uiManifest: candidateSet.ui,
    uiManifestSha256: candidateSet.sources?.ui?.manifestSha256,
    expectedCoreCommit: candidateSet.sources?.core?.commit,
    expectedUiCommit: candidateSet.sources?.ui?.commit,
  })
  const usesUi = unit === 'admin' || unit === 'ai'
  const uiSource = usesUi ? normalized.sources.ui : null
  const buildArgs = productBuildArgs(product, environment)
  const id = candidateId({
    unit,
    ecosystemCommit,
    core: normalized.sources.core,
    ui: uiSource,
    lockfileSha256: install.lockfileSha256,
    dockerfileSha256: sha256Hex(dockerfileSource),
    buildArgs,
    baseImages,
    toolchain: {
      node: process.version,
      pnpm: '10.33.4',
    },
  })
  const repository = registryRepository(product.productId, environment)
  const tag = candidateTag(id)
  return {
    schema: PLAN_SCHEMA,
    unit,
    product: product.productId,
    ecosystemCommit,
    candidateId: id,
    candidateTag: tag,
    localTag: `zeus-demo-candidate-${unit}:${tag}`,
    repository,
    tagReference: `${repository}:${tag}`,
    dockerfile,
    dockerfileSha256: sha256Hex(dockerfileSource),
    baseImages,
    buildArgs,
    lockfileSha256: install.lockfileSha256,
    sources: {
      core: normalized.sources.core,
      ui: uiSource,
    },
    versions: {
      core: normalized.core.coreVersion,
      ui: usesUi && normalized.ui
        ? [...new Set(normalized.ui.packages.map(entry => entry.version))].sort().at(-1) ?? null
        : null,
    },
    packages: install.packages ?? [],
    runId,
    runUrl,
    toolchain: { node: process.version, pnpm: '10.33.4' },
  }
}

export function appCandidateRecord(plan) {
  return {
    schema: 'zeus.ecosystem.demo-app-candidate/v1',
    source: 'candidate',
    unit: plan.unit,
    candidateId: plan.candidateId,
    ecosystem: {
      repository: 'baicie/zeus-ecosystem',
      commit: plan.ecosystemCommit,
    },
    core: {
      repository: plan.sources.core.repository,
      commit: plan.sources.core.commit,
      manifestSha256: plan.sources.core.manifestSha256,
      version: plan.versions.core,
    },
    ui: plan.sources.ui
      ? {
          repository: plan.sources.ui.repository,
          commit: plan.sources.ui.commit,
          manifestSha256: plan.sources.ui.manifestSha256,
          version: plan.versions.ui,
        }
      : null,
    lockfileSha256: plan.lockfileSha256,
    packages: plan.packages.map(entry => ({
      name: entry.name,
      version: entry.version,
      source: entry.source,
      sha256: entry.sha256,
    })),
  }
}

export function resolveBaseImageDigests(references, inspect = inspectBaseImage) {
  return Object.fromEntries(
    references
      .map(reference => [reference, inspect(reference)])
      .sort(([left], [right]) => left.localeCompare(right)),
  )
}

function docker(args, options = {}) {
  const output = execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    ...options,
  })
  return typeof output === 'string' ? output.trim() : ''
}

function tryDocker(args, options = {}) {
  try {
    return { ok: true, value: docker(args, options) }
  } catch (error) {
    return {
      ok: false,
      why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 800),
    }
  }
}

function inspectBaseImage(reference) {
  const result = tryDocker([
    'buildx',
    'imagetools',
    'inspect',
    reference,
    '--format',
    '{{json .Manifest}}',
  ])
  if (!result.ok) throw new Error(`cannot resolve base image ${reference}: ${result.why}`)
  let manifest
  try {
    manifest = JSON.parse(result.value)
  } catch {
    throw new Error(`base image ${reference} returned an unreadable manifest`)
  }
  const digest = manifest.digest ?? manifest.Digest
  if (!DIGEST.test(digest ?? '')) {
    throw new Error(`base image ${reference} resolved without a digest`)
  }
  return digest
}

export function writeAppCandidateRecord({ root, plan }) {
  const file = resolve(root, 'infra/contracts/demo-candidate.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(appCandidateRecord(plan), null, 2)}\n`)
  return file
}

export function buildLocalImage({ plan, root = process.cwd() }) {
  const metadataDir = resolve(root, 'temp/demo-candidate-build')
  mkdirSync(metadataDir, { recursive: true })
  const metadataFile = resolve(metadataDir, `${plan.unit}.buildx.json`)
  const args = [
    'buildx',
    'build',
    '--platform',
    'linux/amd64',
    '--provenance=false',
    '--load',
    '--file',
    plan.dockerfile,
    '--tag',
    plan.localTag,
    '--metadata-file',
    metadataFile,
    '--label',
    `org.opencontainers.image.revision=${plan.ecosystemCommit}`,
    '--label',
    `${CANDIDATE_LABEL}=${plan.candidateId}`,
    '--label',
    `${SOURCE_MODE_LABEL}=candidate`,
    '--build-arg',
    `ZEUS_APP_COMMIT=${plan.ecosystemCommit}`,
    '--build-arg',
    `ZEUS_DEMO_CANDIDATE_ID=${plan.candidateId}`,
    '--build-arg',
    `ZEUS_DEMO_SOURCE=candidate`,
  ]
  if (process.env.GITHUB_ACTIONS === 'true') {
    args.push(
      '--cache-from',
      `type=gha,scope=demo-candidate-${plan.unit}`,
      '--cache-to',
      `type=gha,mode=max,scope=demo-candidate-${plan.unit}`,
    )
  }
  for (const [name, value] of Object.entries(plan.buildArgs)) {
    args.push('--build-arg', `${name}=${value}`)
  }
  args.push('.')

  docker(args, { cwd: root, stdio: 'inherit' })
  const labels = inspectLabels(plan.localTag)
  if (labels[CANDIDATE_LABEL] !== plan.candidateId) {
    throw new Error(
      `${plan.localTag} carries candidate ${labels[CANDIDATE_LABEL] ?? '(none)'}, expected ${plan.candidateId}`,
    )
  }
  const buildInfo = readImageBuildInfo(plan)
  return {
    localTag: plan.localTag,
    labels,
    buildInfo,
  }
}

function inspectLabels(reference) {
  const result = tryDocker(['image', 'inspect', reference, '--format', '{{json .Config.Labels}}'])
  if (!result.ok) throw new Error(`cannot inspect ${reference}: ${result.why}`)
  try {
    return JSON.parse(result.value || '{}')
  } catch {
    throw new Error(`${reference} has unreadable labels`)
  }
}

function readImageBuildInfo(plan) {
  const path = BUILD_INFO_PATH[plan.unit]
  if (!path) throw new Error(`unknown build-info path for ${plan.unit}`)
  const result = tryDocker([
    'run',
    '--rm',
    '--entrypoint',
    'cat',
    plan.localTag,
    path,
  ])
  if (!result.ok) throw new Error(`candidate image has no readable build-info: ${result.why}`)
  let info
  try {
    info = JSON.parse(result.value)
  } catch {
    throw new Error('candidate build-info is not JSON')
  }
  assertBuildInfo(plan, info)
  return info
}

function assertBuildInfo(plan, info) {
  if (info.candidateId !== plan.candidateId) {
    throw new Error(
      `build-info records candidate ${String(info.candidateId)}, expected ${plan.candidateId}`,
    )
  }
  if (info.sourceMode !== 'candidate') {
    throw new Error(`build-info source is ${String(info.sourceMode)}, expected candidate`)
  }
  if (info.app?.commit !== plan.ecosystemCommit) {
    throw new Error(
      `build-info records app ${String(info.app?.commit)}, expected ${plan.ecosystemCommit}`,
    )
  }
  if (info.coreCommit !== plan.sources.core.commit) {
    throw new Error(
      `build-info records Core ${String(info.coreCommit)}, expected ${plan.sources.core.commit}`,
    )
  }
  if (plan.sources.ui && info.uiCommit !== plan.sources.ui.commit) {
    throw new Error(
      `build-info records UI ${String(info.uiCommit)}, expected ${plan.sources.ui.commit}`,
    )
  }
  if (!plan.sources.ui && info.uiCommit !== null) {
    throw new Error(`build-info records UI ${String(info.uiCommit)}, expected null`)
  }
  if (info.lockfileSha256 !== plan.lockfileSha256) {
    throw new Error(
      `build-info records lockfile ${String(info.lockfileSha256)}, expected ${plan.lockfileSha256}`,
    )
  }
}

function repoDigest(reference) {
  const result = tryDocker([
    'image',
    'inspect',
    reference,
    '--format',
    '{{json .RepoDigests}}',
  ])
  if (!result.ok) return undefined
  let digests
  try {
    digests = JSON.parse(result.value)
  } catch {
    return undefined
  }
  for (const value of digests ?? []) {
    const match = String(value).match(/@(sha256:[0-9a-f]{64})$/)
    if (match) return { reference: value, digest: match[1] }
  }
  return undefined
}

function registryDigest(reference) {
  const result = tryDocker([
    'buildx',
    'imagetools',
    'inspect',
    reference,
    '--format',
    '{{json .Manifest}}',
  ])
  if (!result.ok) return undefined
  try {
    const manifest = JSON.parse(result.value)
    const digest = manifest.digest ?? manifest.Digest
    return DIGEST.test(digest ?? '') ? { reference, digest } : undefined
  } catch {
    return undefined
  }
}

function verifyPublishedImage({ plan, digest }) {
  const reference = `${plan.repository}@${digest}`
  docker(['pull', '--platform', 'linux/amd64', reference], {
    stdio: 'inherit',
  })
  const labels = inspectLabels(reference)
  if (labels[CANDIDATE_LABEL] !== plan.candidateId) {
    throw new Error(
      `${reference} carries candidate ${labels[CANDIDATE_LABEL] ?? '(none)'}, expected ${plan.candidateId}`,
    )
  }
  const info = (() => {
    const result = tryDocker([
      'run',
      '--rm',
      '--entrypoint',
      'cat',
      reference,
      BUILD_INFO_PATH[plan.unit],
    ])
    if (!result.ok) throw new Error(`${reference} has no readable build-info: ${result.why}`)
    return JSON.parse(result.value)
  })()
  assertBuildInfo(plan, info)
  return {
    imageReference: reference,
    imageDigest: digest,
    labels,
    buildInfo: info,
  }
}

export function publishImage({ plan, baseline, staged }) {
  const existing = tryDocker(['manifest', 'inspect', plan.tagReference])
  if (existing.ok) {
    const pulled = tryDocker(['pull', '--platform', 'linux/amd64', plan.tagReference])
    if (!pulled.ok) {
      throw new Error(`tag ${plan.tagReference} exists but cannot be read: ${pulled.why}`)
    }
    const labels = inspectLabels(plan.tagReference)
    if (labels[CANDIDATE_LABEL] !== plan.candidateId) {
      throw new Error(
        `tag ${plan.tagReference} belongs to candidate ${labels[CANDIDATE_LABEL] ?? '(none)'}, expected ${plan.candidateId}`,
      )
    }
    const published = repoDigest(plan.tagReference)
    if (!published) {
      throw new Error(`tag ${plan.tagReference} has no digest-pinned repository reference`)
    }
    const verified = verifyPublishedImage({ plan, digest: published.digest })
    return {
      reused: true,
      ...verified,
    }
  }
  if (!isMissingTagError(existing.why)) {
    throw new Error(
      `cannot determine whether ${plan.tagReference} exists: ${existing.why}`,
    )
  }

  const digest = publishDelta(plan, baseline, staged)
  if (digest) {
    return { reused: false, ...verifyPublishedImage({ plan, digest }) }
  }
  docker(['tag', plan.localTag, plan.tagReference])
  docker(['push', plan.tagReference], { stdio: 'inherit' })
  const published = registryDigest(plan.tagReference) ?? repoDigest(plan.tagReference)
  if (!published) {
    throw new Error(`pushed tag ${plan.tagReference} has no repository digest`)
  }
  const verified = verifyPublishedImage({ plan, digest: published.digest })
  return {
    reused: false,
    ...verified,
  }
}

export function isMissingTagError(message) {
  return /(manifest unknown|no such manifest|not found|HTTP 404)/i.test(message ?? '')
}

export function createResult({ plan, build, published, startedAt = Date.now() }) {
  const info = published.buildInfo ?? build.buildInfo
  return {
    schema: RESULT_SCHEMA,
    unit: plan.unit,
    product: plan.product,
    sourceMode: 'candidate',
    ecosystemCommit: plan.ecosystemCommit,
    core: plan.sources.core,
    ui: plan.sources.ui,
    candidateId: plan.candidateId,
    candidateTag: plan.candidateTag,
    imageDigest: published.imageDigest,
    imageReference: published.imageReference,
    tagReference: plan.tagReference,
    reused: published.reused,
    platform: 'linux/amd64',
    buildSeconds: Math.round((Date.now() - startedAt) / 1000),
    runId: plan.runId,
    runUrl: plan.runUrl,
    buildArgs: plan.buildArgs,
    baseImages: plan.baseImages,
    lockfileSha256: plan.lockfileSha256,
    packages: plan.packages,
    labels: published.labels,
    buildInfo: {
      candidateId: info.candidateId ?? null,
      commit: info.app?.commit ?? null,
      builtAt: info.builtAt ?? null,
      version: info.version ?? null,
      coreVersion: info.core?.version ?? null,
      uiVersion: info.ui?.version ?? null,
      artifactDigest: info.artifactDigest ?? null,
    },
  }
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${label} is not readable JSON: ${error instanceof Error ? error.message : error}`)
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const [command] = args
  const root = resolve(flag(args, '--root') ?? process.cwd())

  if (command === 'plan') {
    const unit = flag(args, '--unit')
    const dockerfile = flag(args, '--dockerfile')
    const setFile = flag(args, '--set')
    const installFile = flag(args, '--install')
    const out = flag(args, '--out')
    if (!unit || !dockerfile || !setFile || !installFile || !out) {
      throw new Error('plan needs --unit, --dockerfile, --set, --install and --out')
    }

    const product = productForUnit(unit, root)
    const source = readFileSync(resolve(root, dockerfile), 'utf8')
    const references = dockerfileBaseImages(source)
    if (references.length === 0) throw new Error(`${dockerfile} has no base image`)
    const plan = createPlan({
      unit,
      ecosystemCommit: flag(args, '--ecosystem-sha') ?? '',
      candidateSet: readJson(setFile, 'candidate set'),
      install: readJson(installFile, 'install record'),
      product,
      dockerfile,
      dockerfileSource: source,
      baseImages: resolveBaseImageDigests(references),
      runId: Number(flag(args, '--run-id') ?? '0'),
      runUrl: flag(args, '--run-url') ?? '',
    })
    writeAppCandidateRecord({ root, plan })
    writeJson(resolve(out), plan)
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return
  }

  const planFile = flag(args, '--plan')
  if (!planFile) throw new Error(`${command} needs --plan`)
  const plan = readJson(planFile, 'build plan')
  if (plan.schema !== PLAN_SCHEMA) throw new Error(`build plan schema must be ${PLAN_SCHEMA}`)

  if (command === 'build') {
    const startedAt = Date.now()
    const build = buildLocalImage({ plan, root })
    const out = flag(args, '--out')
    const state = { startedAt, ...build }
    if (out) writeJson(resolve(out), state)
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
    return
  }

  if (command === 'publish') {
    const buildFile = flag(args, '--build')
    if (!buildFile) throw new Error('publish needs --build')
    const build = readJson(buildFile, 'local build')
    const file = flag(args, '--baselines')
    const baseline = file && process.env.REFRESH_LAYERS !== 'true'
      ? readJson(file, 'host baselines').units[plan.unit]?.baseline : null
    const staged = JSON.parse(process.env.DEMO_RUNTIME_LAYERS || '{}')[plan.unit]
    const published = publishImage({ plan, baseline, staged })
    const result = createResult({ plan, build, published, startedAt: build.startedAt })
    const out = flag(args, '--out')
    if (out) writeJson(resolve(out), result)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  throw new Error('usage: demo-candidate-build.mjs plan|build|publish [options]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
