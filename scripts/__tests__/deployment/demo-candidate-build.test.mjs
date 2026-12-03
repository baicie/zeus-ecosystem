import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  CANDIDATE_LABEL,
  PLAN_SCHEMA,
  appCandidateRecord,
  createPlan,
  dockerfileBaseImages,
  isMissingTagError,
} from '../../release/demo-candidate-build.mjs'
import {
  CANDIDATE_SET_SCHEMA,
  CORE_SCHEMA,
  sha256Value,
  validateCoreCandidate,
} from '../../deployment/demo-candidate.mjs'

const CORE = 'a'.repeat(40)
const UI = 'b'.repeat(40)
const ECO = 'c'.repeat(40)
const IMAGE = `sha256:${'d'.repeat(64)}`

function candidateSet() {
  const normalizedCore = validateCoreCandidate({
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
        sha256: 'e'.repeat(64),
      },
    ],
  })
  return {
    schema: CANDIDATE_SET_SCHEMA,
    sources: {
      core: {
        repository: 'baicie/zeus',
        commit: CORE,
        manifestSha256: sha256Value(normalizedCore),
      },
      ui: {
        repository: 'baicie/zeus-ui',
        commit: UI,
        manifestSha256: `sha256:${'f'.repeat(64)}`,
      },
    },
    core: {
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
          sha256: 'e'.repeat(64),
        },
      ],
    },
    ui: {
      schema: 'zeus.demo-ui-candidate/v1',
      repository: 'baicie/zeus-ui',
      sourceCommit: UI,
      coreManifestSha256: sha256Value(normalizedCore),
      consumers: { admin: ['@zeus-web/button'] },
      packages: [
        {
          name: '@zeus-web/button',
          version: '0.2.0-rc.8',
          repository: 'baicie/zeus-ui',
          commit: UI,
          file: 'archives/button.tgz',
          sha256: '1'.repeat(64),
        },
      ],
    },
  }
}

const product = {
  productId: 'admin',
  buildArgs: [],
}

function planInput(overrides = {}) {
  return {
    unit: 'admin',
    ecosystemCommit: ECO,
    candidateSet: candidateSet(),
    install: {
      lockfileSha256: '2'.repeat(64),
      packages: [
        {
          name: '@zeus-js/zeus',
          version: '0.2.0-rc.9',
          source: 'core',
          file: '.demo-candidates/core/zeus.tgz',
          sha256: 'e'.repeat(64),
        },
        {
          name: '@zeus-web/button',
          version: '0.2.0-rc.8',
          source: 'ui',
          file: '.demo-candidates/ui/button.tgz',
          sha256: '1'.repeat(64),
        },
      ],
    },
    product,
    dockerfile: 'apps/admin/Dockerfile',
    dockerfileSource: 'FROM node:24.18.0-bookworm-slim AS build\nFROM nginx:1.29-alpine\n',
    baseImages: {
      'node:24.18.0-bookworm-slim': IMAGE,
      'nginx:1.29-alpine': `sha256:${'3'.repeat(64)}`,
    },
    environment: {
      ZEUS_PRIMARY_REGISTRY_HOST: 'ccr.example',
      ZEUS_PRIMARY_NAMESPACE: 'zeus',
    },
    runId: 100,
    runUrl: 'https://example.test/run/100',
    ...overrides,
  }
}

test('base image parsing ignores stage aliases and records each external ref once', () => {
  const refs = dockerfileBaseImages(`
    # syntax=docker/dockerfile:1
    FROM --platform=linux/amd64 node:24.18.0-bookworm-slim AS build
    FROM build AS test
    FROM nginx:1.29-alpine
    FROM nginx:1.29-alpine AS duplicate
  `)
  assert.deepEqual(refs, ['node:24.18.0-bookworm-slim', 'nginx:1.29-alpine'])
})

test('a candidate plan binds sources, bytes, build args and base digests', () => {
  const first = createPlan(planInput())
  const second = createPlan(planInput())
  assert.equal(first.schema, PLAN_SCHEMA)
  assert.equal(first.candidateId, second.candidateId)
  assert.match(first.candidateId, /^sha256:[0-9a-f]{64}$/)
  assert.match(first.candidateTag, /^demo-[0-9a-f]{64}$/)
  assert.equal(first.versions.core, '0.2.0-rc.9')
  assert.equal(first.versions.ui, '0.2.0-rc.8')
  const changed = createPlan(
    planInput({
      install: { ...planInput().install, lockfileSha256: '4'.repeat(64) },
    }),
  )
  assert.notEqual(changed.candidateId, first.candidateId)
})

test('a missing base digest is refused instead of weakening identity', () => {
  const input = planInput()
  input.baseImages = { ...input.baseImages, 'node:24.18.0-bookworm-slim': undefined }
  assert.throws(() => createPlan(input), /must resolve to a digest/)
})

test('the app record names the exact candidate and its packages', () => {
  const plan = createPlan(planInput())
  const record = appCandidateRecord(plan)
  assert.equal(record.candidateId, plan.candidateId)
  assert.equal(record.source, 'candidate')
  assert.equal(record.ecosystem.commit, ECO)
  assert.equal(record.core.version, '0.2.0-rc.9')
  assert.equal(record.ui.version, '0.2.0-rc.8')
  assert.deepEqual(record.packages.map(entry => entry.name), ['@zeus-js/zeus', '@zeus-web/button'])
  assert.equal(CANDIDATE_LABEL, 'io.zeus.demo.candidate')
})

test('Playground plans carry no UI identity', () => {
  const input = planInput({
    unit: 'playground',
    product: { productId: 'playground', buildArgs: [] },
  })
  input.candidateSet.ui = null
  input.candidateSet.sources.ui = null
  input.install.packages = [input.install.packages[0]]
  const plan = createPlan(input)
  assert.equal(plan.sources.ui, null)
  assert.equal(plan.versions.ui, null)
  assert.equal(appCandidateRecord(plan).ui, null)
})

test('only an explicit missing-manifest answer permits a tag push', () => {
  assert.equal(isMissingTagError('manifest unknown'), true)
  assert.equal(isMissingTagError('no such manifest: ccr/repo:demo-x'), true)
  assert.equal(isMissingTagError('HTTP 404: Not Found'), true)
  assert.equal(isMissingTagError('unauthorized: authentication required'), false)
  assert.equal(isMissingTagError('net/http: TLS handshake timeout'), false)
})
