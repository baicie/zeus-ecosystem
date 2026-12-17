import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  attemptFromState,
  normalizeBaseline,
  readPublicInfo,
  successfulRecordFromState,
} from '../../deployment/demo-baseline.mjs'

const COMMIT = 'a'.repeat(40)
const CORE = 'b'.repeat(40)
const UI = 'c'.repeat(40)
const DIGEST = `sha256:${'d'.repeat(64)}`
const CANDIDATE = `sha256:${'e'.repeat(64)}`

function publicInfo(overrides = {}) {
  return {
    schema: 'zeus.ecosystem.deployment-info/v1',
    product: 'admin',
    deploymentUnit: 'admin',
    status: 'success',
    commit: COMMIT,
    candidateId: CANDIDATE,
    coreCommit: CORE,
    uiCommit: UI,
    imageDigest: DIGEST,
    deployedAt: '2026-12-03T00:00:00Z',
    runId: 100,
    ...overrides,
  }
}

test('public deployment-info is the preferred baseline', () => {
  const result = normalizeBaseline({
    unit: 'admin',
    publicInfo: publicInfo(),
    hostState: { lastSuccessful: { commit: '9'.repeat(40), imageDigest: DIGEST } },
  })
  assert.equal(result.status, 'KNOWN')
  assert.equal(result.baseline.candidateId, CANDIDATE)
  assert.equal(result.baseline.coreCommit, CORE)
  assert.equal(result.baseline.uiCommit, UI)
  assert.deepEqual(result.sources, ['public'])
})

test('host state is the fallback when public readback is unavailable', () => {
  const result = normalizeBaseline({
    unit: 'admin',
    hostState: {
      lastSuccessful: {
        status: 'SUCCESS',
        commit: COMMIT,
        imageDigest: DIGEST,
        candidateId: CANDIDATE,
      },
    },
  })
  assert.equal(result.status, 'KNOWN')
  assert.deepEqual(result.sources, ['host-state'])
})

test('an existing container initializes a baseline when no state file was written', () => {
  const result = normalizeBaseline({
    unit: 'admin',
    hostStatus: {
      units: {
        admin: {
          state: null,
          current: {
            revision: COMMIT,
            candidateId: null,
            imageDigest: DIGEST,
            imageReference: `ccr.example/admin@${DIGEST}`,
            health: 'healthy',
            running: true,
            startedAt: '2026-12-03T00:00:00Z',
          },
        },
      },
    },
  })
  assert.equal(result.status, 'KNOWN')
  assert.equal(result.baseline.appCommit, COMMIT)
  assert.equal(result.baseline.imageDigest, DIGEST)
  assert.deepEqual(result.sources, ['host-container'])
})

test('legacy successful state is understood', () => {
  assert.equal(
    successfulRecordFromState({ status: 'SUCCESS', commit: COMMIT }).commit,
    COMMIT,
  )
  assert.equal(successfulRecordFromState({ status: 'FAILED' }), undefined)
})

test('the last failed attempt keeps its source identities', () => {
  const attempt = attemptFromState({
    status: 'FAILED_ROLLED_BACK',
    lastSuccessful: { commit: COMMIT, imageDigest: DIGEST },
    lastAttempt: {
      status: 'FAILED_ROLLED_BACK',
      candidateId: CANDIDATE,
      commit: COMMIT,
      coreCommit: CORE,
      uiCommit: UI,
      imageDigest: DIGEST,
      failure: 'health verification failed',
    },
  })
  assert.equal(attempt.status, 'FAILED_ROLLED_BACK')
  assert.equal(attempt.candidateId, CANDIDATE)
  assert.equal(attempt.coreCommit, CORE)
  assert.equal(attempt.uiCommit, UI)

  const normalized = normalizeBaseline({
    unit: 'admin',
    hostState: {
      lastSuccessful: { commit: COMMIT, imageDigest: DIGEST },
      lastAttempt: {
        status: 'FAILED_ROLLED_BACK',
        candidateId: CANDIDATE,
        commit: COMMIT,
        coreCommit: CORE,
        uiCommit: UI,
        imageDigest: DIGEST,
      },
    },
  })
  assert.equal(normalized.lastAttempt.status, 'FAILED_ROLLED_BACK')
})

test('a public endpoint for another unit is UNKNOWN rather than a baseline', () => {
  const result = normalizeBaseline({
    unit: 'admin',
    publicInfo: publicInfo({ deploymentUnit: 'playground', product: 'playground' }),
  })
  assert.equal(result.status, 'UNKNOWN')
  assert.equal(result.baseline, null)
  assert.match(result.problems.join('\n'), /belongs to playground/)
})

test('a health-failed public state is not promoted to a baseline', () => {
  const result = normalizeBaseline({
    unit: 'admin',
    publicInfo: publicInfo({ status: 'deploying' }),
  })
  assert.equal(result.status, 'UNKNOWN')
  assert.match(result.problems.join('\n'), /status is deploying/)
})

test('a public success record with unhealthy measurement is not a baseline', () => {
  const result = normalizeBaseline({
    unit: 'admin',
    publicInfo: publicInfo({ health: 'unhealthy' }),
  })
  assert.equal(result.status, 'UNKNOWN')
  assert.match(result.problems.join('\n'), /health is unhealthy/)
})

test('public readback retries a transient failure and rejects a persistent one', async () => {
  let calls = 0
  const transient = async () => {
    calls += 1
    if (calls < 2) throw new Error('temporary')
    return { ok: true, status: 200, json: async () => publicInfo() }
  }
  const first = await readPublicInfo('https://example.test', transient, 2)
  assert.equal(first.ok, true)
  assert.equal(calls, 2)

  const failed = await readPublicInfo(
    'https://example.test',
    async () => ({ ok: false, status: 503 }),
    2,
  )
  assert.equal(failed.ok, false)
  assert.match(failed.why, /HTTP 503/)
})

test('a different running digest blocks a stale host record even when the public endpoint is absent', () => {
  const result = normalizeBaseline({
    unit: 'ai',
    hostStatus: { units: { ai: {
      state: { lastSuccessful: { commit: COMMIT, imageDigest: DIGEST, candidateId: CANDIDATE } },
      current: { running: true, health: 'healthy', revision: UI, imageDigest: 'sha256:' + 'f'.repeat(64) },
    } } },
  })
  assert.equal(result.status, 'UNKNOWN')
  assert.equal(result.baseline, null)
  assert.match(result.problems.join(' '), /digest/)
})

test('only a matching running host can supply layer IDs for a baseline', () => {
  const current = { running: true, imageDigest: DIGEST, candidateId: CANDIDATE, diffIds: [DIGEST] }
  const normalize = current => normalizeBaseline({
    unit: 'admin',
    publicInfo: publicInfo({ diffIds: [CANDIDATE] }),
    hostStatus: { units: { admin: { current } } },
  }).baseline
  assert.deepEqual(normalize(current).diffIds, [DIGEST])
  assert.equal(normalize(undefined).diffIds, undefined)
  assert.equal(normalize({ ...current, running: false }).diffIds, undefined)
  assert.equal(normalize({ ...current, diffIds: ['invalid'] }).diffIds, undefined)
  assert.equal(normalize({ ...current, imageDigest: CANDIDATE }), null)
})
