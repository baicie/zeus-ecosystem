/**
 * Each deployment unit asks for the evidence it can actually produce.
 *
 * The legacy full-stack list stays for a full-stack bundle. A unit bundle must
 * not be refused because it lacks another unit's browser or database evidence,
 * and it must not be admitted because the missing evidence was never asked for.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  REQUIRED_EVIDENCE,
  requiredEvidenceForBundle,
  requiredEvidenceForUnit,
  validateBundle,
} from '../../deployment/release-evidence.mjs'

const ids = requirements => requirements.map(entry => entry.id)

describe('unit evidence contracts', () => {
  test('playground asks for browser, sandbox, performance, storage, cross-version, isolation, recovery, delivery', () => {
    const requirements = requiredEvidenceForUnit('playground')
    assert.deepEqual(ids(requirements), [
      'browser',
      'sandbox',
      'performance',
      'browser-storage',
      'cross-version',
      'isolation',
      'recovery',
      'image-delivery',
    ])
  })

  test('admin asks for browser, RBAC, SQLite, cross-version, isolation, recovery, delivery', () => {
    assert.deepEqual(ids(requiredEvidenceForUnit('admin')), [
      'browser',
      'rbac',
      'sqlite',
      'cross-version',
      'isolation',
      'recovery',
      'image-delivery',
    ])
  })

  test('AI BYOK asks for vault, fixture, storage and current-version restore', () => {
    assert.deepEqual(ids(requiredEvidenceForUnit('ai', { mode: 'byok' })), [
      'browser',
      'vault',
      'byok-fixture',
      'browser-storage',
      'current-version-restore',
      'isolation',
      'recovery',
      'image-delivery',
    ])
  })

  test('AI Host is a reference profile, not production BYOK', () => {
    const reference = requiredEvidenceForUnit('ai', { mode: 'host' })
    assert.deepEqual(ids(reference), [
      'protocol',
      'sqlite',
      'workspace',
      'host-backed-integration',
    ])
    assert.ok(!ids(reference).includes('byok-fixture'))
    assert.ok(!ids(reference).includes('vault'))
  })

  test('an unknown unit or mode is refused, not treated as an empty list', () => {
    assert.throws(() => requiredEvidenceForUnit('router'), /no evidence contract/)
    assert.throws(() => requiredEvidenceForUnit('ai', { mode: 'demo' }), /unknown AI product mode/)
  })

  test('a bundle without a unit keeps the legacy full-stack list', () => {
    assert.deepEqual(requiredEvidenceForBundle({}), REQUIRED_EVIDENCE)
    assert.deepEqual(
      ids(requiredEvidenceForBundle({ deploymentUnit: 'ai', productMode: 'byok' })),
      ids(requiredEvidenceForUnit('ai', { mode: 'byok' })),
    )
  })
})

describe('bundle shape', () => {
  const identity = {
    ecosystemCommit: 'a'.repeat(40),
    lockfileSha256: 'b'.repeat(64),
    coreCommit: 'c'.repeat(40),
    uiCommit: 'd'.repeat(40),
    images: { 'ai-workbench': `example.test/ai@sha256:${'e'.repeat(64)}` },
  }
  const candidateId = `sha256:${'f'.repeat(64)}`

  const bundle = overrides => ({
    schema: 'zeus.release-evidence/v1',
    candidateId,
    identity,
    evidence: [],
    verdict: 'INCOMPLETE',
    ...overrides,
  })

  test('accepts a known unit and mode', () => {
    const { errors } = validateBundle(bundle({ deploymentUnit: 'ai', productMode: 'byok' }))
    assert.deepEqual(errors, [])
  })

  test('rejects an unknown unit', () => {
    const { errors } = validateBundle(bundle({ deploymentUnit: 'router' }))
    assert.ok(errors.some(error => error.includes('deploymentUnit must be one of')))
  })

  test('rejects a host profile on a non-AI unit', () => {
    const { errors } = validateBundle(bundle({ deploymentUnit: 'admin', productMode: 'host' }))
    assert.ok(errors.some(error => error.includes('only meaningful for the ai unit')))
  })
})
