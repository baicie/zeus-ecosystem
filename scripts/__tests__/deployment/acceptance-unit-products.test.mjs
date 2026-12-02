/**
 * The verdict for a deployment that runs fewer than four products.
 *
 * ## The failure on 2026-12-02
 *
 * Both Playground products came back `ONLINE_PASS` with every check green,
 * `blockers: []`, and the acceptance still decided `NOT_ACCEPTED`. The reason
 * was one comparison: `results.length === DEPLOYMENT_PRODUCTS.length` — two
 * results against the four a full stack runs.
 *
 * The report and the decision disagreed in the way that is hardest to act on:
 * nothing had failed, and the deployment was refused. An operator reading the
 * products sees success; reading the decision sees a refusal; and the only
 * trace is a count nobody printed.
 *
 * A unit declares what it runs. `decideAcceptance` now takes that declaration
 * and falls back to the full stack only when there is none, which is what a
 * local simulation is.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { decideAcceptance } from '../../deployment/acceptance.mjs'

const passed = product => ({ product, status: 'ONLINE_PASS' })

const PLAYGROUND = ['webc-studio', 'native-lab']

describe('decideAcceptance', () => {
  it('accepts a unit whose own products all passed', () => {
    assert.equal(decideAcceptance('online', PLAYGROUND.map(passed), PLAYGROUND), 'ONLINE_ACCEPTED')
  })

  it('still wants the full stack when the caller names none', () => {
    /* A local simulation runs all four; two is not a stack. */
    assert.equal(decideAcceptance('local', PLAYGROUND.map(passed)), 'NOT_ACCEPTED')
    assert.equal(
      decideAcceptance('local', ['webc-studio', 'native-lab', 'admin', 'ai-workbench'].map(passed)),
      'LOCAL_VALIDATED',
    )
  })

  it('still refuses when a product in the unit failed', () => {
    const results = [{ product: 'webc-studio', status: 'ONLINE_PASS' }, { product: 'native-lab', status: 'FAIL' }]
    assert.equal(decideAcceptance('online', results, PLAYGROUND), 'NOT_ACCEPTED')
  })

  it('still refuses a unit that covered only one of its products', () => {
    /*
     * The count is the deployment's, not the stack's — one of two is still a
     * partial run, and passing it would accept a product nobody checked.
     */
    assert.equal(decideAcceptance('online', [passed('webc-studio')], PLAYGROUND), 'NOT_ACCEPTED')
  })

  it('reports BLOCKED before completeness', () => {
    const results = [{ product: 'webc-studio', status: 'BLOCKED' }]
    assert.equal(decideAcceptance('online', results, PLAYGROUND), 'BLOCKED')
  })
})
