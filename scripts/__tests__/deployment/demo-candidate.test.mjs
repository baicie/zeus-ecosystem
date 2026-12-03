import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  CANDIDATE_SET_SCHEMA,
  CORE_SCHEMA,
  UI_SCHEMA,
  candidateId,
  candidateTag,
  canonicalJson,
  createCandidateSet,
  managedPackagesForUnit,
  sha256Hex,
  sha256Value,
  validateCoreCandidate,
  validateUiCandidate,
} from '../../deployment/demo-candidate.mjs'

const CORE = 'a'.repeat(40)
const UI = 'b'.repeat(40)
const ECOSYSTEM = 'c'.repeat(40)
const HEX = 'd'.repeat(64)
const DIGEST = `sha256:${'e'.repeat(64)}`

function coreManifest(overrides = {}) {
  return {
    schema: CORE_SCHEMA,
    repository: 'baicie/zeus',
    sourceCommit: CORE,
    coreVersion: '0.2.0-rc.9',
    target: 'x86_64-unknown-linux-gnu',
    packages: [
      {
        name: '@zeus-js/zeus',
        version: '0.2.0-rc.9',
        repository: 'baicie/zeus',
        commit: CORE,
        file: 'archives/zeus.tgz',
        sha256: HEX,
      },
      {
        name: '@zeus-js/compiler-native-linux-x64-gnu',
        version: '0.2.0-rc.9',
        repository: 'baicie/zeus',
        commit: CORE,
        file: 'archives/native-linux.tgz',
        sha256: 'f'.repeat(64),
      },
    ],
    ...overrides,
  }
}

function uiManifest(core = coreManifest(), overrides = {}) {
  const normalized = validateCoreCandidate(core)
  return {
    schema: UI_SCHEMA,
    repository: 'baicie/zeus-ui',
    sourceCommit: UI,
    coreManifestSha256: sha256Value(normalized),
    consumers: {
      admin: ['@zeus-web/button'],
      ai: ['@zeus-web/ai-core'],
    },
    packages: [
      {
        name: '@zeus-web/button',
        version: '0.2.0-rc.8',
        repository: 'baicie/zeus-ui',
        commit: UI,
        file: 'archives/button.tgz',
        sha256: '1'.repeat(64),
      },
      {
        name: '@zeus-web/ai-core',
        version: '0.2.0-rc.8',
        repository: 'baicie/zeus-ui',
        commit: UI,
        file: 'archives/ai-core.tgz',
        sha256: '2'.repeat(64),
      },
    ],
    ...overrides,
  }
}

function candidateSet() {
  return createCandidateSet({
    coreManifest: coreManifest(),
    uiManifest: uiManifest(),
    expectedCoreCommit: CORE,
    expectedUiCommit: UI,
  })
}

test('canonical JSON does not depend on object insertion order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }))
  assert.notEqual(sha256Value({ a: 1, b: 2 }), sha256Value({ a: 2, b: 1 }))
})

test('a complete Core candidate is accepted and normalised', () => {
  const result = validateCoreCandidate(coreManifest(), CORE)
  assert.equal(result.schema, CORE_SCHEMA)
  assert.equal(result.packages.length, 2)
  assert.match(sha256Value(result), /^sha256:[0-9a-f]{64}$/)
})

test('a candidate with an absolute package path is refused', () => {
  const manifest = coreManifest()
  manifest.packages[0].file = '/tmp/zeus.tgz'
  assert.throws(() => validateCoreCandidate(manifest), /must be relative/)
})

test('a candidate whose source commit is another tree is refused', () => {
  assert.throws(() => validateCoreCandidate(coreManifest(), '9'.repeat(40)), /this run resolved/)
})

test('a Core manifest cannot name the same package twice', () => {
  const manifest = coreManifest()
  manifest.packages.push({ ...manifest.packages[0], file: 'archives/again.tgz' })
  assert.throws(() => validateCoreCandidate(manifest), /more than once/)
})

test('the UI candidate is bound to the exact Core manifest digest', () => {
  assert.doesNotThrow(() => validateUiCandidate(uiManifest(), UI, coreManifest()))
  assert.throws(
    () =>
      validateUiCandidate(
        uiManifest(coreManifest(), { coreManifestSha256: `sha256:${'0'.repeat(64)}` }),
        UI,
        coreManifest(),
      ),
    /built against Core manifest/,
  )
})

test('the UI candidate cannot claim a consumer package it does not contain', () => {
  const manifest = uiManifest()
  manifest.consumers.admin.push('@zeus-web/missing')
  assert.throws(() => validateUiCandidate(manifest, UI, coreManifest()), /candidate does not contain/)
})

test('the UI manifest may carry the closure form and a raw file digest', () => {
  const core = coreManifest()
  const normalized = validateCoreCandidate(core)
  const rawCoreDigest = '4'.repeat(64)
  const manifest = uiManifest(core, {
    coreManifestSha256: rawCoreDigest,
    consumers: [
      { consumer: 'admin', direct: ['@zeus-web/button'], closure: ['@zeus-web/button'] },
      { consumer: 'ai', direct: ['@zeus-web/ai-core'], closure: ['@zeus-web/ai-core'] },
    ],
  })
  const result = validateUiCandidate(manifest, UI, core, {
    coreManifestSha256: rawCoreDigest,
  })
  assert.equal(result.coreManifestSha256, `sha256:${rawCoreDigest}`)
  assert.deepEqual(result.consumers.admin, ['@zeus-web/button'])
  assert.equal(normalized.sourceCommit, CORE)
})

test('the candidate set has stable source digests and filters UI for Playground', () => {
  const set = candidateSet()
  assert.equal(set.schema, CANDIDATE_SET_SCHEMA)
  assert.equal(set.sources.ui.commit, UI)
  assert.deepEqual(
    managedPackagesForUnit(set, 'playground').map(entry => entry.name),
    ['@zeus-js/compiler-native-linux-x64-gnu', '@zeus-js/zeus'],
  )
  assert.deepEqual(
    managedPackagesForUnit(set, 'admin').map(entry => entry.name),
    [
      '@zeus-js/compiler-native-linux-x64-gnu',
      '@zeus-js/zeus',
      '@zeus-web/ai-core',
      '@zeus-web/button',
    ],
  )
})

test('candidate identity is deterministic and sensitive to every build input', () => {
  const identity = {
    unit: 'admin',
    ecosystemCommit: ECOSYSTEM,
    core: candidateSet().sources.core,
    ui: candidateSet().sources.ui,
    lockfileSha256: '1'.repeat(64),
    dockerfileSha256: '2'.repeat(64),
    buildArgs: { B: '2', A: '1' },
    baseImages: { 'node:24.18.0-bookworm-slim': DIGEST },
    toolchain: { node: 'v24.18.0', pnpm: '10.33.4' },
  }

  const first = candidateId(identity)
  assert.equal(first, candidateId({ ...identity, buildArgs: { A: '1', B: '2' } }))
  assert.notEqual(first, candidateId({ ...identity, lockfileSha256: '3'.repeat(64) }))
  assert.notEqual(
    first,
    candidateId({
      ...identity,
      baseImages: { 'node:24.18.0-bookworm-slim': `sha256:${'f'.repeat(64)}` },
    }),
  )
  assert.match(candidateTag(first), /^demo-[0-9a-f]{64}$/)
})

test('Playground identity refuses a UI source', () => {
  const set = candidateSet()
  assert.throws(
    () =>
      candidateId({
        unit: 'playground',
        ecosystemCommit: ECOSYSTEM,
        core: set.sources.core,
        ui: set.sources.ui,
        lockfileSha256: '1'.repeat(64),
        dockerfileSha256: '2'.repeat(64),
        buildArgs: {},
        baseImages: { nginx: DIGEST },
        toolchain: { pnpm: '10.33.4' },
      }),
    /Playground has no UI source/,
  )
})

test('a candidate ID cannot be shortened or fabricated', () => {
  assert.throws(() => candidateTag(`sha256:${sha256Hex('x').slice(0, 63)}`), /candidate id/)
})
