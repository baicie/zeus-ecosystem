/**
 * The contract between the three repositories in candidate mode.
 *
 * Core and UI each produce a manifest of tarballs. This module validates those
 * manifests and derives the identity the image, host state and public version
 * endpoints all share. The identity is a digest over inputs, never a timestamp:
 * rebuilding the same sources and bytes must name the same candidate.
 *
 * Paths in both manifests are relative to the candidate artifact root. An
 * absolute path made a prepared candidate unusable after the workflow uploaded
 * it from one runner job and downloaded it in another.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import { pathToFileURL } from 'node:url'

export const CORE_SCHEMA = 'zeus.demo-core-candidate/v1'
export const UI_SCHEMA = 'zeus.demo-ui-candidate/v1'
export const CANDIDATE_SET_SCHEMA = 'zeus.demo-candidate-set/v1'

export const SOURCE_REPOSITORIES = {
  core: 'baicie/zeus',
  ui: 'baicie/zeus-ui',
  ecosystem: 'baicie/zeus-ecosystem',
}

export const MANAGED_SCOPES = ['@zeus-js/', '@zeus-web/']

const FULL_SHA = /^[0-9a-f]{40}$/
const SHA256 = /^sha256:[0-9a-f]{64}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertObject(value, label) {
  if (!isObject(value)) throw new Error(`${label} must be an object`)
}

function assertFullSha(value, label) {
  if (typeof value !== 'string' || !FULL_SHA.test(value)) {
    throw new Error(`${label} must be a full 40-character lowercase SHA`)
  }
}

/**
 * A stable JSON representation for hashing.
 *
 * `JSON.stringify` preserves insertion order, so two callers that assembled
 * the same facts in a different order would produce different candidates.
 * Objects are sorted recursively; array order remains significant.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`

  const keys = Object.keys(value).sort()
  return `{${keys
    .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function sha256Value(value) {
  return `sha256:${sha256Hex(canonicalJson(value))}`
}

export function sha256File(file) {
  return `sha256:${sha256Hex(readFileSync(file))}`
}

function normalizeSha256(value, label) {
  if (typeof value === 'string' && SHA256_HEX.test(value)) return `sha256:${value}`
  if (typeof value === 'string' && SHA256.test(value)) return value
  throw new Error(`${label} must be sha256:<64 hex> or 64 lowercase hex characters`)
}

function relativePackagePath(file, label) {
  if (typeof file !== 'string' || file.length === 0) {
    throw new Error(`${label} package file is missing`)
  }
  if (file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file)) {
    throw new Error(`${label} package file must be relative: ${file}`)
  }

  const normalized = posix.normalize(file.replaceAll('\\', '/'))
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`${label} package file escapes the artifact root: ${file}`)
  }
  if (normalized.includes('\\')) {
    throw new Error(`${label} package file must use forward slashes: ${file}`)
  }
  return normalized
}

function validatePackages(manifest, label) {
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error(`${label} candidate has no packages`)
  }

  const seen = new Set()
  return manifest.packages.map((entry, index) => {
    assertObject(entry, `${label}.packages[${index}]`)
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      throw new Error(`${label}.packages[${index}].name is missing`)
    }
    if (seen.has(entry.name)) {
      throw new Error(`${label} candidate contains ${entry.name} more than once`)
    }
    seen.add(entry.name)

    if (typeof entry.version !== 'string' || !VERSION.test(entry.version)) {
      throw new Error(`${entry.name} has no usable candidate version`)
    }
    if (entry.repository !== SOURCE_REPOSITORIES[label]) {
      throw new Error(
        `${entry.name} comes from ${String(entry.repository)}, expected ${SOURCE_REPOSITORIES[label]}`,
      )
    }
    assertFullSha(entry.commit, `${entry.name} commit`)
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) {
      throw new Error(`${entry.name} sha256 must be 64 lowercase hex characters`)
    }

    return {
      name: entry.name,
      version: entry.version,
      repository: entry.repository,
      commit: entry.commit,
      file: relativePackagePath(entry.file, label),
      sha256: entry.sha256,
    }
  })
}

export function validateCoreCandidate(manifest, expectedCommit) {
  assertObject(manifest, 'Core candidate')
  if (manifest.schema !== CORE_SCHEMA) {
    throw new Error(`Core candidate schema must be ${CORE_SCHEMA}`)
  }
  if (manifest.repository !== SOURCE_REPOSITORIES.core) {
    throw new Error(`Core candidate must come from ${SOURCE_REPOSITORIES.core}`)
  }
  assertFullSha(manifest.sourceCommit, 'Core sourceCommit')
  if (expectedCommit && manifest.sourceCommit !== expectedCommit) {
    throw new Error(
      `Core candidate is for ${manifest.sourceCommit}, this run resolved ${expectedCommit}`,
    )
  }
  if (typeof manifest.coreVersion !== 'string' || !VERSION.test(manifest.coreVersion)) {
    throw new Error('Core candidate has no usable coreVersion')
  }
  if (manifest.target !== 'x86_64-unknown-linux-gnu') {
    throw new Error(
      `Core candidate target is ${String(manifest.target)}, expected x86_64-unknown-linux-gnu`,
    )
  }

  return {
    schema: CORE_SCHEMA,
    repository: SOURCE_REPOSITORIES.core,
    sourceCommit: manifest.sourceCommit,
    coreVersion: manifest.coreVersion,
    target: manifest.target,
    packages: validatePackages(manifest, 'core'),
  }
}

export function validateUiCandidate(
  manifest,
  expectedCommit,
  coreManifest,
  options = {},
) {
  assertObject(manifest, 'UI candidate')
  if (manifest.schema !== UI_SCHEMA) {
    throw new Error(`UI candidate schema must be ${UI_SCHEMA}`)
  }
  if (manifest.repository !== SOURCE_REPOSITORIES.ui) {
    throw new Error(`UI candidate must come from ${SOURCE_REPOSITORIES.ui}`)
  }
  assertFullSha(manifest.sourceCommit, 'UI sourceCommit')
  if (expectedCommit && manifest.sourceCommit !== expectedCommit) {
    throw new Error(
      `UI candidate is for ${manifest.sourceCommit}, this run resolved ${expectedCommit}`,
    )
  }

  const core = validateCoreCandidate(coreManifest)
  const expectedCoreDigest = options.coreManifestSha256
    ? normalizeSha256(options.coreManifestSha256, 'Core manifest digest')
    : sha256Value(core)
  const actualCoreDigest = normalizeSha256(
    manifest.coreManifestSha256,
    'UI candidate coreManifestSha256',
  )
  if (actualCoreDigest !== expectedCoreDigest) {
    throw new Error(
      `UI candidate was built against Core manifest ${actualCoreDigest}, expected ${expectedCoreDigest}`,
    )
  }

  const packages = validatePackages(manifest, 'ui')
  const versions = new Map(packages.map(entry => [entry.name, entry.version]))
  for (const entry of core.packages) {
    if (entry.name.startsWith('@zeus-web/')) {
      throw new Error(`Core candidate contains UI package ${entry.name}`)
    }
  }

  const consumers = Array.isArray(manifest.consumers)
    ? Object.fromEntries(
        manifest.consumers
          .filter(entry => entry && typeof entry === 'object')
          .map(entry => [
            String(entry.consumer),
            [...new Set(Array.isArray(entry.closure) ? entry.closure : [])]
              .filter(name => typeof name === 'string')
              .sort(),
          ])
          .sort(([left], [right]) => left.localeCompare(right)),
      )
    : manifest.consumers && typeof manifest.consumers === 'object'
      ? Object.fromEntries(
          Object.entries(manifest.consumers)
            .filter(([, names]) => Array.isArray(names))
            .map(([consumer, names]) => [
              consumer,
              names.filter(name => typeof name === 'string').sort(),
            ])
            .sort(([left], [right]) => left.localeCompare(right)),
        )
      : {}

  for (const [consumer, names] of Object.entries(consumers)) {
    for (const name of names) {
      if (!versions.has(name)) {
        throw new Error(`UI consumer ${consumer} names ${name}, which the candidate does not contain`)
      }
    }
  }

  return {
    schema: UI_SCHEMA,
    repository: SOURCE_REPOSITORIES.ui,
    sourceCommit: manifest.sourceCommit,
    coreManifestSha256: expectedCoreDigest,
    consumers,
    packages,
    ...(typeof manifest.lockfileSha256 === 'string' && SHA256_HEX.test(manifest.lockfileSha256)
      ? { lockfileSha256: manifest.lockfileSha256 }
      : {}),
  }
}

export function createCandidateSet({
  coreManifest,
  coreManifestSha256,
  uiManifest,
  uiManifestSha256,
  expectedCoreCommit,
  expectedUiCommit,
}) {
  const core = validateCoreCandidate(coreManifest, expectedCoreCommit)
  const coreDigest = coreManifestSha256
    ? normalizeSha256(coreManifestSha256, 'Core manifest digest')
    : sha256Value(core)
  const ui = uiManifest
    ? validateUiCandidate(uiManifest, expectedUiCommit, core, {
        coreManifestSha256: coreDigest,
      })
    : null
  const uiDigest = ui
    ? uiManifestSha256
      ? normalizeSha256(uiManifestSha256, 'UI manifest digest')
      : sha256Value(ui)
    : null

  return {
    schema: CANDIDATE_SET_SCHEMA,
    sources: {
      core: {
        repository: core.repository,
        commit: core.sourceCommit,
        manifestSha256: coreDigest,
      },
      ui: ui
        ? {
            repository: ui.repository,
            commit: ui.sourceCommit,
            manifestSha256: uiDigest,
          }
        : null,
    },
    core,
    ui,
  }
}

function unitUsesUi(unit) {
  return unit === 'admin' || unit === 'ai'
}

export function managedPackagesForUnit(candidateSet, unit) {
  assertObject(candidateSet, 'candidate set')
  if (candidateSet.schema !== CANDIDATE_SET_SCHEMA) {
    throw new Error(`candidate set schema must be ${CANDIDATE_SET_SCHEMA}`)
  }
  const core = validateCoreCandidate(candidateSet.core)
  const ui = candidateSet.ui
    ? validateUiCandidate(candidateSet.ui, undefined, core, {
        coreManifestSha256: candidateSet.sources?.core?.manifestSha256,
      })
    : null

  if (unitUsesUi(unit) && !ui) {
    throw new Error(`${unit} consumes UI packages, but the candidate has no UI manifest`)
  }

  const packages = unitUsesUi(unit) ? [...core.packages, ...ui.packages] : core.packages
  const byName = new Map()
  for (const entry of packages) {
    if (byName.has(entry.name)) {
      throw new Error(`candidate names ${entry.name} from both Core and UI`)
    }
    byName.set(entry.name, {
      ...entry,
      source: entry.name.startsWith('@zeus-web/') ? 'ui' : 'core',
    })
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name))
}

export function candidateId(parts) {
  assertObject(parts, 'candidate identity')
  if (!['playground', 'admin', 'ai'].includes(parts.unit)) {
    throw new Error(`unknown demo unit ${String(parts.unit)}`)
  }
  assertFullSha(parts.ecosystemCommit, 'ecosystem commit')
  assertObject(parts.core, 'Core identity')
  assertFullSha(parts.core.commit, 'Core commit')
  if (typeof parts.core.manifestSha256 !== 'string' || !SHA256.test(parts.core.manifestSha256)) {
    throw new Error('Core manifest digest must be sha256:<64 hex>')
  }
  if (unitUsesUi(parts.unit)) {
    assertObject(parts.ui, `${parts.unit} UI identity`)
    assertFullSha(parts.ui.commit, 'UI commit')
    if (typeof parts.ui.manifestSha256 !== 'string' || !SHA256.test(parts.ui.manifestSha256)) {
      throw new Error('UI manifest digest must be sha256:<64 hex>')
    }
  } else if (parts.ui !== null && parts.ui !== undefined) {
    throw new Error('Playground has no UI source')
  }
  if (typeof parts.lockfileSha256 !== 'string' || !SHA256_HEX.test(parts.lockfileSha256)) {
    throw new Error('candidate lockfile digest must be 64 lowercase hex characters')
  }
  if (typeof parts.dockerfileSha256 !== 'string' || !SHA256_HEX.test(parts.dockerfileSha256)) {
    throw new Error('Dockerfile digest must be 64 lowercase hex characters')
  }
  assertObject(parts.buildArgs, 'build arguments')
  assertObject(parts.baseImages, 'base images')
  if (Object.keys(parts.baseImages).length === 0) {
    throw new Error('candidate identity needs at least one resolved base image')
  }
  for (const [reference, digest] of Object.entries(parts.baseImages)) {
    if (typeof digest !== 'string' || !SHA256.test(digest)) {
      throw new Error(`base image ${reference} must resolve to sha256:<64 hex>`)
    }
  }
  if (!parts.toolchain || typeof parts.toolchain.pnpm !== 'string' || parts.toolchain.pnpm.length === 0) {
    throw new Error('candidate identity needs the pnpm toolchain version')
  }

  return sha256Value({
    schema: 'zeus.demo-candidate-identity/v1',
    unit: parts.unit,
    ecosystemCommit: parts.ecosystemCommit,
    core: {
      commit: parts.core.commit,
      manifestSha256: parts.core.manifestSha256,
    },
    ui:
      parts.ui === null || parts.ui === undefined
        ? null
        : {
            commit: parts.ui.commit,
            manifestSha256: parts.ui.manifestSha256,
          },
    lockfileSha256: parts.lockfileSha256,
    dockerfileSha256: parts.dockerfileSha256,
    buildArgs: parts.buildArgs,
    baseImages: parts.baseImages,
    toolchain: {
      node: parts.toolchain.node ?? null,
      pnpm: parts.toolchain.pnpm,
    },
  })
}

export function candidateTag(id) {
  if (typeof id !== 'string' || !SHA256.test(id)) {
    throw new Error('candidate tag needs a sha256:<64 hex> candidate id')
  }
  return `demo-${id.slice('sha256:'.length)}`
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${label} is not readable JSON: ${error instanceof Error ? error.message : error}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command] = process.argv.slice(2)
    const args = process.argv.slice(2)

    if (command === 'set') {
      const coreFile = flag(args, '--core')
      const uiFile = flag(args, '--ui')
      const out = flag(args, '--out')
      if (!coreFile || !out) throw new Error('set needs --core <manifest> and --out <file>')

      const set = createCandidateSet({
        coreManifest: readJson(coreFile, 'Core candidate'),
        coreManifestSha256: sha256File(coreFile),
        uiManifest: uiFile ? readJson(uiFile, 'UI candidate') : null,
        uiManifestSha256: uiFile ? sha256File(uiFile) : undefined,
        expectedCoreCommit: flag(args, '--core-sha'),
        expectedUiCommit: flag(args, '--ui-sha'),
      })
      const text = `${JSON.stringify(set, null, 2)}\n`
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, text)
      process.stdout.write(text)
    } else if (command === 'id') {
      const candidateSet = readJson(flag(args, '--set') ?? '', 'candidate set')
      const set = createCandidateSet({
        coreManifest: candidateSet.core,
        uiManifest: candidateSet.ui,
      })
      const id = candidateId({
        unit: flag(args, '--unit'),
        ecosystemCommit: flag(args, '--ecosystem-sha'),
        core: set.sources.core,
        ui: set.sources.ui,
        lockfileSha256: flag(args, '--lockfile-sha'),
        dockerfileSha256: flag(args, '--dockerfile-sha'),
        buildArgs: JSON.parse(flag(args, '--build-args') ?? '{}'),
        baseImages: JSON.parse(flag(args, '--base-images') ?? '{}'),
        toolchain: {
          node: process.version,
          pnpm: flag(args, '--pnpm-version') ?? '10.33.4',
        },
      })
      process.stdout.write(`${id}\n`)
    } else {
      throw new Error('usage: demo-candidate.mjs set|id [options]')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
