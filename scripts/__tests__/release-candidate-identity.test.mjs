/**
 * Negative tests for the Release Candidate aggregator.
 *
 * ## Why these are the important tests
 *
 * The aggregator's job is to refuse. A positive test — "a green run yields
 * READY" — passes just as well when the reader accepts anything. What has to be
 * exercised is every way a piece of evidence can look like proof and not be:
 *
 *   * a pass from a different commit
 *   * a pass for a different lockfile
 *   * a pass for different images
 *   * this candidate failing while an older one passed
 *   * a browser engine missing
 *   * a scenario repeated instead of a distinct one covered
 *   * the same image on both sides of a "cross-version" rehearsal
 *   * an approval recorded against a different candidate
 *
 * Each case builds the smallest input that should be rejected and asserts the
 * rejection. They are pure: no Docker, no network, no browser.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  candidateIdentity,
  commitVerdict,
  isRealCrossVersion,
  reportMatchesCandidate,
} from '../release/release-candidate.mjs'
import {
  checkPlanAgainst,
  validateApprovedPlan,
} from '../deployment/approved-plan.mjs'

const COMMIT = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const PAIR = {
  core: { version: '0.2.0-rc.8', commit: 'c'.repeat(40) },
  ui: { version: '0.2.0-rc.8', commit: 'd'.repeat(40) },
}
const IMAGE_A = `zeus-playground@sha256:${'1'.repeat(64)}`
const IMAGE_B = `zeus-playground@sha256:${'2'.repeat(64)}`

function identity(overrides = {}) {
  return candidateIdentity({
    commit: COMMIT,
    lockfileSha256: 'e'.repeat(64),
    pair: PAIR,
    images: { playground: IMAGE_A },
    ...overrides,
  })
}

describe('candidate identity', () => {
  it('is derived from inputs, so the same tree gives the same id', () => {
    assert.equal(identity().candidateId, identity().candidateId)
  })

  it('changes when the commit changes', () => {
    assert.notEqual(identity().candidateId, identity({ commit: OTHER }).candidateId)
  })

  it('changes when the lockfile changes', () => {
    assert.notEqual(
      identity().candidateId,
      identity({ lockfileSha256: 'f'.repeat(64) }).candidateId,
    )
  })

  it('changes when an image changes', () => {
    assert.notEqual(
      identity().candidateId,
      identity({ images: { playground: IMAGE_B } }).candidateId,
    )
  })

  it('does not depend on when it was computed', () => {
    /*
     * The whole reason it is a digest over inputs rather than a timestamp: two
     * runs an hour apart of one tree are one candidate.
     */
    const first = identity().candidateId
    const second = identity().candidateId
    assert.equal(first, second)
    assert.match(first, /^sha256:[0-9a-f]{64}$/)
  })
})

describe('report identity', () => {
  it('accepts a report stamped with this commit', () => {
    assert.equal(
      reportMatchesCandidate({ sourceCommit: COMMIT }, identity()),
      'MATCHES',
    )
  })

  it('rejects a report from another commit', () => {
    assert.equal(
      reportMatchesCandidate({ sourceCommit: OTHER }, identity()),
      'STALE',
    )
  })

  it('rejects a report that names no commit at all', () => {
    /*
     * `UNSTAMPED` is not a pass. A report with no commit may well be about this
     * tree, and nothing says so.
     */
    assert.equal(reportMatchesCandidate({ passed: true }, identity()), 'UNSTAMPED')
  })

  it('reads the commit under any of the names reports use', () => {
    for (const field of ['sourceCommit', 'commit', 'ecosystemCommit', 'appCommit']) {
      assert.equal(
        reportMatchesCandidate({ [field]: COMMIT }, identity()),
        'MATCHES',
        `${field} was not read`,
      )
    }
  })

  it('a stale commit is STALE whether or not the report passed', () => {
    assert.equal(commitVerdict(OTHER, COMMIT), 'STALE')
    assert.equal(commitVerdict(undefined, COMMIT), 'UNSTAMPED')
    assert.equal(commitVerdict(COMMIT, COMMIT), 'MATCHES')
  })
})

describe('cross-version rehearsal', () => {
  const steps = {
    wrote: { name: 'the baseline persisted its project to IndexedDB', ok: true },
    read: { name: 'the candidate reads the project the baseline wrote', ok: true },
    survived: {
      name: 'the project content survived the round trip byte for byte',
      ok: true,
    },
  }
  const report = (overrides = {}) => ({
    schema: 'zeus.playground-upgrade-rehearsal/v1',
    passed: true,
    baseline: { imageIds: ['sha256:base'] },
    candidate: { imageIds: ['sha256:candidate'] },
    steps: [steps.wrote, steps.read, steps.survived],
    ...overrides,
  })

  it('accepts two different images with data read across the boundary', () => {
    assert.equal(isRealCrossVersion(report()).real, true)
  })

  it('rejects the same image on both sides', () => {
    const verdict = isRealCrossVersion(
      report({
        baseline: { imageIds: ['sha256:same'] },
        candidate: { imageIds: ['sha256:same'] },
      }),
    )
    assert.equal(verdict.real, false)
    assert.match(verdict.reason, /one build compared with itself|same/i)
  })

  it('rejects a run where the baseline never wrote anything', () => {
    /*
     * `ok: true` on "the candidate read what the baseline wrote" is satisfied
     * by two empty lists. The baseline writing first is what makes the
     * comparison non-vacuous.
     */
    const verdict = isRealCrossVersion(
      report({ steps: [{ ...steps.wrote, ok: false }, steps.read, steps.survived] }),
    )
    assert.equal(verdict.real, false)
  })

  it('rejects a run where the read step did not run', () => {
    const verdict = isRealCrossVersion(report({ steps: [steps.wrote, steps.survived] }))
    assert.equal(verdict.real, false)
  })
})

describe('approved plan', () => {
  const plan = (overrides = {}) => ({
    schema: 'zeus.ecosystem.approved-deployment-plan/v1',
    candidateId: 'candidate-1',
    ecosystemCommit: COMMIT,
    coreRelease: { version: '0.2.0-rc.8', commit: PAIR.core.commit },
    uiRelease: { version: '0.2.0-rc.8', commit: PAIR.ui.commit },
    deploymentUnit: 'playground',
    services: [
      { productId: 'playground', image: IMAGE_A, platform: 'linux/arm64' },
    ],
    expectedCurrentImages: { playground: IMAGE_B },
    layoutSha256: `sha256:${'3'.repeat(64)}`,
    composeSha256: `sha256:${'4'.repeat(64)}`,
    releaseEvidenceSha256: `sha256:${'5'.repeat(64)}`,
    ...overrides,
  })

  it('accepts a well-formed plan', () => {
    assert.deepEqual(validateApprovedPlan(plan()).errors, [])
  })

  it('rejects an image named by tag', () => {
    const errors = validateApprovedPlan(
      plan({
        services: [{ productId: 'playground', image: 'zeus-playground:main', platform: 'linux/arm64' }],
      }),
    ).errors
    assert.ok(errors.some(error => /repository@sha256/.test(error)), errors.join('; '))
  })

  it('rejects a duplicated product', () => {
    const errors = validateApprovedPlan(
      plan({
        services: [
          { productId: 'playground', image: IMAGE_A, platform: 'linux/arm64' },
          { productId: 'playground', image: IMAGE_B, platform: 'linux/arm64' },
        ],
      }),
    ).errors
    assert.ok(errors.some(error => /more than once/.test(error)), errors.join('; '))
  })

  it('rejects a plan approved for a different Core release', () => {
    const problems = checkPlanAgainst({
      plan: plan({ coreRelease: { version: '0.2.0-rc.5', commit: 'f'.repeat(40) } }),
      pair: PAIR,
      layoutSha256: plan().layoutSha256,
      composeSha256: plan().composeSha256,
    })
    assert.ok(problems.length >= 2, problems.join('; '))
    assert.ok(problems.some(problem => /Core/.test(problem)))
  })

  it('rejects a plan approved for a different layout', () => {
    const problems = checkPlanAgainst({
      plan: plan(),
      pair: PAIR,
      layoutSha256: `sha256:${'9'.repeat(64)}`,
      composeSha256: plan().composeSha256,
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0], /layout/)
  })

  it('rejects a plan approved for a different compose file', () => {
    const problems = checkPlanAgainst({
      plan: plan(),
      pair: PAIR,
      layoutSha256: plan().layoutSha256,
      composeSha256: `sha256:${'9'.repeat(64)}`,
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0], /compose/)
  })

  it('accepts a plan that matches the release and the topology', () => {
    assert.deepEqual(
      checkPlanAgainst({
        plan: plan(),
        pair: PAIR,
        layoutSha256: plan().layoutSha256,
        composeSha256: plan().composeSha256,
      }),
      [],
    )
  })
})
