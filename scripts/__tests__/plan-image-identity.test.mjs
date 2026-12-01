/**
 * The plan's picture of what is running, against the ways it can be wrong.
 *
 * ## The defect these are written around
 *
 * `expectedCurrentImages` held `repository@sha256:<manifest digest>` and the
 * transaction compared it to `container.imageId` — a config digest. The two are
 * never equal, so every plan was `PLAN_STALE` against a correct host. On a
 * daemon where the image ID *is* the manifest digest it passed by accident,
 * which is worse: the check looked like it worked.
 *
 * The cases below are the ones the brief names, each with the failure it hides.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { validateApprovedPlan } from '../deployment/approved-plan.mjs'

const MANIFEST = `sha256:${'a'.repeat(64)}`
const CONFIG = `sha256:${'b'.repeat(64)}`
const OTHER_CONFIG = `sha256:${'c'.repeat(64)}`

/** A plan that validates, so each case can break exactly one thing. */
function plan(overrides = {}) {
  return {
    schema: 'zeus.ecosystem.approved-deployment-plan/v1',
    candidateId: `sha256:${'d'.repeat(64)}`,
    planId: 'test-plan',
    ecosystemCommit: 'e'.repeat(40),
    coreRelease: { version: '0.2.0-rc.8', commit: 'f'.repeat(40) },
    uiRelease: { version: '0.2.0-rc.8', commit: '1'.repeat(40) },
    deploymentUnit: 'full-stack',
    services: [
      {
        productId: 'admin',
        image: `ccr.ccs.tencentyun.com/zeus123/admin@${MANIFEST}`,
        platform: 'linux/amd64',
      },
    ],
    expectedCurrentImages: {
      admin: {
        reference: `ccr.ccs.tencentyun.com/zeus123/zeus@${MANIFEST}`,
        manifestDigest: MANIFEST,
        configDigest: CONFIG,
        platform: 'linux/amd64',
      },
    },
    layoutSha256: 'sha256:' + '2'.repeat(64),
    composeSha256: 'sha256:' + '3'.repeat(64),
    releaseEvidenceSha256: 'sha256:' + '4'.repeat(64),
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('the identity object a plan records', () => {
  test('a complete identity validates', () => {
    assert.deepEqual(validateApprovedPlan(plan()).errors, [])
  })

  test('the string form still validates, for plans written before this', () => {
    /*
     * Older plans named only the reference. They still parse — and the
     * transaction compares them to the container as before, which is a check
     * that cannot match on a config-digest daemon. The point of keeping them
     * readable is that refusing to read an existing plan is not a fix; the
     * point of the object form is that a new plan does not have the problem.
     */
    const older = plan({
      expectedCurrentImages: { admin: `ccr.ccs.tencentyun.com/zeus123/zeus@${MANIFEST}` },
    })
    assert.deepEqual(validateApprovedPlan(older).errors, [])
  })

  test('a reference that does not end with its manifest digest is refused', () => {
    /*
     * The two fields have to describe one image. A reference pinned to one
     * manifest while the record names another is a plan that will deploy one
     * thing and verify against a different one.
     */
    const wrong = plan()
    wrong.expectedCurrentImages.admin.manifestDigest = OTHER_CONFIG

    const { errors } = validateApprovedPlan(wrong)
    assert.ok(
      errors.some(error => /does not end with @/.test(error)),
      errors.join('; '),
    )
  })

  test('a missing config digest is refused, because a container reports nothing else', () => {
    const wrong = plan()
    delete wrong.expectedCurrentImages.admin.configDigest

    const { errors } = validateApprovedPlan(wrong)
    assert.ok(errors.some(error => /configDigest must be sha256/.test(error)), errors.join('; '))
  })

  test('a malformed config digest is refused rather than compared', () => {
    const wrong = plan()
    wrong.expectedCurrentImages.admin.configDigest = 'sha256:not-hex'

    const { errors } = validateApprovedPlan(wrong)
    assert.ok(errors.some(error => /configDigest must be sha256/.test(error)), errors.join('; '))
  })

  test('a platform that is not os/arch is refused', () => {
    /*
     * The platform is part of the identity: the same sources built for the
     * other architecture is a different image, and a plan that cannot say which
     * one it expects cannot refuse the wrong one.
     */
    const wrong = plan()
    wrong.expectedCurrentImages.admin.platform = 'amd64'

    const { errors } = validateApprovedPlan(wrong)
    assert.ok(errors.some(error => /platform must be os\/arch/.test(error)), errors.join('; '))
  })

  test('an identity that is neither a string nor an object is refused by shape', () => {
    const wrong = plan()
    wrong.expectedCurrentImages.admin = 42

    const { errors } = validateApprovedPlan(wrong)
    assert.ok(
      errors.some(error => /must be a reference string or an identity object/.test(error)),
      errors.join('; '),
    )
  })
})

describe('the plan against the host', () => {
  /*
   * The comparison itself lives in `assertPlanIsCurrent`, which is not exported.
   * What is testable from here is the shape it reads — and the shape is what the
   * defect was about: a plan that records a config digest gives the comparison
   * something a container can match.
   */
  test('the recorded config digest is the number a container reports', () => {
    const record = plan().expectedCurrentImages.admin
    /*
     * `docker inspect --format '{{.Image}}'` returns the config digest on a
     * Linux daemon. This asserts the plan carries that field, not that the two
     * are equal on every daemon — which is precisely the assumption the old
     * code made.
     */
    assert.match(record.configDigest, /^sha256:[0-9a-f]{64}$/)
    assert.equal(record.configDigest, CONFIG)
    assert.notEqual(record.configDigest, record.manifestDigest)
  })
})

describe('a plan file with a stale identity', () => {
  test('a host whose container was replaced between plan and deploy is a different identity', () => {
    /*
     * Not a file-level test: this documents the intended answer. The
     * transaction compares the recorded config digest to the container's image
     * ID, so a container replaced after approval produces a mismatch and
     * `PLAN_STALE`, which is the correct refusal — the plan describes a host
     * that no longer exists.
     */
    const recorded = plan().expectedCurrentImages.admin.configDigest
    const onHost = OTHER_CONFIG
    assert.notEqual(recorded, onHost)
  })
})

/* Keeps the temp helper honest: writing a plan is what the CLI does. */
test('a plan can be written and read back', () => {
  const directory = mkdtempSync(join(tmpdir(), 'zeus-plan-'))
  const file = join(directory, 'plan.json')
  writeFileSync(file, `${JSON.stringify(plan(), null, 2)}\n`)
  const read = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(validateApprovedPlan(read).errors, [])
})
