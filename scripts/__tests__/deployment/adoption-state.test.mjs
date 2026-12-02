/**
 * The unit's adoption state, from facts.
 *
 * `topology.json` says `legacyAdoption: true` for all three units and will keep
 * saying it: that field describes how the projects were created. Reading it as
 * "this deployment is a first adoption" makes every later deployment replay the
 * adoption sequence, and it cannot express the state that actually needs
 * attention — a unit whose containers no longer match its record.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ADOPTION_STATES, adoptionState, mayDeploy } from '../../deployment/adoption-state.mjs'

const DIGEST = `sha256:${'a'.repeat(64)}`
const OTHER = `sha256:${'b'.repeat(64)}`

const adoption = products => ({ schema: 'zeus.ecosystem.production-adoption/v1', unit: 'ai', products })
const committed = { phase: 'COMMITTED' }

describe('adoptionState', () => {
  it('LEGACY: no record and no committed journal', () => {
    const result = adoptionState({ unit: 'ai', adoption: undefined, journals: [], running: { 'ai-workbench': DIGEST } })
    assert.equal(result.state, 'LEGACY')
    assert.equal(mayDeploy(result), true)
  })

  it('ADOPTED: the record is what is running', () => {
    const result = adoptionState({
      unit: 'ai',
      adoption: adoption({ 'ai-workbench': DIGEST }),
      journals: [committed],
      running: { 'ai-workbench': DIGEST },
    })
    assert.equal(result.state, 'ADOPTED')
    assert.equal(result.committedJournals, 1)
    assert.equal(mayDeploy(result), true)
  })

  it('DRIFTED: something else is running', () => {
    const result = adoptionState({
      unit: 'ai',
      adoption: adoption({ 'ai-workbench': DIGEST }),
      journals: [committed],
      running: { 'ai-workbench': OTHER },
    })
    assert.equal(result.state, 'DRIFTED')
    assert.match(result.why, /adopted .* running /)
    assert.equal(mayDeploy(result), false)
  })

  it('DRIFTED: the adoption names a product that is not running', () => {
    const result = adoptionState({
      unit: 'ai',
      adoption: adoption({ 'ai-workbench': DIGEST, admin: DIGEST }),
      journals: [committed],
      running: { 'ai-workbench': DIGEST },
    })
    assert.equal(result.state, 'DRIFTED')
    assert.match(result.why, /admin: the adoption names it, nothing is running/)
  })

  it('DRIFTED: something runs that the adoption does not name', () => {
    const result = adoptionState({
      unit: 'ai',
      adoption: adoption({ 'ai-workbench': DIGEST }),
      journals: [committed],
      running: { 'ai-workbench': DIGEST, 'ai-host': OTHER },
    })
    assert.equal(result.state, 'DRIFTED')
    assert.match(result.why, /ai-host: running and not in the adoption/)
  })

  it('UNKNOWN: a committed journal with no record', () => {
    /*
     * The difference from LEGACY decides whether a deployment may proceed. A
     * project this repository never touched is safe to adopt; one whose record
     * was lost is not, because adopting it again would capture a topology this
     * repository produced itself.
     */
    const result = adoptionState({ unit: 'ai', adoption: undefined, journals: [committed], running: { 'ai-workbench': DIGEST } })
    assert.equal(result.state, 'UNKNOWN')
    assert.match(result.why, /committed journal exists .* but no adoption record/)
    assert.equal(mayDeploy(result), false)
  })

  it('UNKNOWN: nothing was measured', () => {
    const result = adoptionState({ unit: 'ai', adoption: adoption({ 'ai-workbench': DIGEST }), journals: [], running: undefined })
    assert.equal(result.state, 'UNKNOWN')
    assert.equal(mayDeploy(result), false)
  })

  it('UNKNOWN: the measurement failed', () => {
    const result = adoptionState({
      unit: 'ai',
      adoption: adoption({ 'ai-workbench': DIGEST }),
      journals: [],
      running: { 'ai-workbench': DIGEST },
      why: 'ssh host unreachable',
    })
    assert.equal(result.state, 'UNKNOWN')
    assert.equal(result.why, 'ssh host unreachable')
  })

  it('UNKNOWN: the record names no products', () => {
    const result = adoptionState({ unit: 'ai', adoption: adoption({}), journals: [committed], running: { 'ai-workbench': DIGEST } })
    assert.equal(result.state, 'UNKNOWN')
    assert.match(result.why, /names no products/)
  })

  it('rollback and other phases are not committed journals', () => {
    const result = adoptionState({
      unit: 'ai',
      adoption: undefined,
      journals: [{ phase: 'ROLLED_BACK' }, { phase: 'RECOVERY_REQUIRED' }],
      running: { 'ai-workbench': DIGEST },
    })
    assert.equal(result.state, 'LEGACY')
  })

  it('the vocabulary is closed', () => {
    assert.deepEqual([...ADOPTION_STATES].sort(), ['ADOPTED', 'DRIFTED', 'LEGACY', 'UNKNOWN'])
  })
})
