/**
 * The closure of an incident the engine must not replay.
 *
 * ## What these cases protect
 *
 * A closure is the document a human and a later audit read instead of the
 * journal, and its whole value is that it does not overstate. The dangerous
 * outcome is not a missing closure — that is visibly missing — but a closure
 * that says `NO_LOSS` because the service came back, which is the substitution
 * the directive forbids in one sentence.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  CLOSURE_STATES,
  DATA_VERDICTS,
  buildIncidentClosure,
  journalIsUnreplayable,
} from '../../deployment/incident-closure.mjs'

const IMAGE = `sha256:${'a'.repeat(64)}`
const CONTAINER = 'c'.repeat(64)

function base(overrides = {}) {
  return {
    deployId: 'c508b035b0ba-56ae16497e24-1796122049660',
    journal: { phase: 'RECOVERY_REQUIRED', deploymentUnit: 'full-stack', updatedAt: '2026-12-01T10:50:15.738Z' },
    recoveredAt: '2026-12-01T11:06:15.554Z',
    recoveredBy: 'operator, by hand',
    services: [
      { name: 'zeus-admin', containerId: CONTAINER, imageId: IMAGE, state: CLOSURE_STATES.RESTORED },
    ],
    data: { verdict: DATA_VERDICTS.DATA_LOSS_UNKNOWN, whyUnknown: 'no pre-incident snapshot' },
    remediation: { commit: 'e0b7fa0' },
    evidence: ['journal.json'],
    ...overrides,
  }
}

describe('a closure that cannot be shown complete', () => {
  test('a missing actor is refused', () => {
    assert.throws(() => buildIncidentClosure(base({ recoveredBy: '' })), /recoveredBy is required/)
  })

  test('a service with no container id is refused', () => {
    assert.throws(
      () =>
        buildIncidentClosure(
          base({ services: [{ name: 'x', imageId: IMAGE, state: CLOSURE_STATES.RESTORED }] }),
        ),
      /containerId is required/,
    )
  })

  test('a service with a tag instead of a digest is refused', () => {
    assert.throws(
      () =>
        buildIncidentClosure(
          base({ services: [{ name: 'x', containerId: CONTAINER, imageId: 'zeus-admin:main', state: CLOSURE_STATES.RESTORED }] }),
        ),
      /imageId must be a sha256 digest/,
    )
  })

  test('an unknown verdict is refused', () => {
    assert.throws(() => buildIncidentClosure(base({ data: { verdict: 'FINE' } })), /data\.verdict must be one of/)
  })

  test('an invalid recovery timestamp is refused', () => {
    assert.throws(() => buildIncidentClosure(base({ recoveredAt: 'yesterday' })), /ISO timestamp/)
  })
})

describe('the claim that requires evidence', () => {
  test('NO_LOSS without a baseline is refused', () => {
    /*
     * This is the substitution the whole document exists to prevent: zero loss
     * is a claim about writes that were in flight, and the only thing that can
     * support it is a snapshot taken before them.
     */
    assert.throws(
      () =>
        buildIncidentClosure(
          base({ data: { verdict: DATA_VERDICTS.NO_LOSS } }),
        ),
      /NO_LOSS requires baselineEvidence/,
    )
  })

  test('NO_LOSS with a named baseline is accepted', () => {
    const closure = buildIncidentClosure(
      base({ data: { verdict: DATA_VERDICTS.NO_LOSS, baselineEvidence: 'pre-incident-snapshot.json' } }),
    )
    assert.equal(closure.data.verdict, DATA_VERDICTS.NO_LOSS)
    assert.equal(closure.overall, 'CLOSED')
  })

  test('DATA_LOSS_UNKNOWN keeps the incident open', () => {
    const closure = buildIncidentClosure(base())
    assert.equal(closure.overall, 'CLOSED_WITH_OPEN_QUESTION')
  })
})

describe('the document a reader gets', () => {
  test('records the journal’s own claim beside the closure', () => {
    /*
     * The journal said `full-stack` for a one-unit deployment. That is part of
     * the record, not something the closure corrects in place.
     */
    const closure = buildIncidentClosure(base())
    assert.equal(closure.journal.deploymentUnit, 'full-stack')
    assert.equal(closure.journal.phase, 'RECOVERY_REQUIRED')
    assert.equal(closure.journal.hasScope, false)
  })

  test('is never called RESOLVED', () => {
    for (const verdict of [DATA_VERDICTS.DATA_LOSS_UNKNOWN, DATA_VERDICTS.KNOWN_LOSS]) {
      const closure = buildIncidentClosure(base({ data: { verdict } }))
      assert.notEqual(closure.overall, 'RESOLVED')
    }
  })

  test('carries a digest over its own content', () => {
    const closure = buildIncidentClosure(base())
    assert.match(closure.closureSha256, /^sha256:[0-9a-f]{64}$/)
    const again = buildIncidentClosure(base())
    assert.equal(closure.closureSha256, again.closureSha256, 'the same inputs must hash the same')
  })
})

describe('why the journal is not replayed', () => {
  test('a journal with no scope is unreplayable', () => {
    const result = journalIsUnreplayable({ phase: 'RECOVERY_REQUIRED' })
    assert.equal(result.unreplayable, true)
    assert.ok(result.problems.some(problem => problem.includes('no scope')))
  })

  test('a journal left in RECOVERY_REQUIRED is unreplayable', () => {
    const result = journalIsUnreplayable({ phase: 'RECOVERY_REQUIRED', scope: {} })
    assert.equal(result.unreplayable, true)
  })

  test('a scoped, finished journal is not flagged', () => {
    assert.equal(journalIsUnreplayable({ phase: 'ROLLED_BACK', scope: {} }).unreplayable, false)
  })
})
