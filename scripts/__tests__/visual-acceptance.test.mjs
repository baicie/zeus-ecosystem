/**
 * The automated visual acceptance, against documents built to fail.
 *
 * ## What these cases are
 *
 * The brief replaces a signature with a measurement, which only holds if the
 * measurement cannot be talked into a pass. Each case here is one way a
 * document could claim PASS while a dimension did not:
 *
 *   * a structural match whose pixels were never compared
 *   * a product missing from the set
 *   * a top-level PASS over INCOMPLETE products
 *   * a product marked PASS with an INCOMPLETE dimension
 *   * an acceptance about a different candidate
 *   * a `policy` outside the two the code knows
 *
 * The first is the one this repository actually shipped: eight Admin scenarios
 * whose landmarks matched and whose pixels were `NOT_RUN` because the two
 * builds render different languages, and nothing said a structural match is
 * not a visual pass.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  ACCEPTANCE_PRODUCTS,
  ACCEPTANCE_SCHEMA,
  validateAcceptance,
} from '../release/visual-acceptance.mjs'

const CANDIDATE = `sha256:${'a'.repeat(64)}`
const OTHER = `sha256:${'b'.repeat(64)}`

/** A document that passes, so each case can break exactly one thing. */
function document(overrides = {}) {
  const products = ACCEPTANCE_PRODUCTS.map(productId => ({
    productId,
    structuralVerdict: 'PASS',
    pixelVerdict: 'PASS',
    interactionVerdict: 'PASS',
    baselineKind: 'historical',
    findings: [],
    verdict: 'PASS',
  }))
  return {
    schema: ACCEPTANCE_SCHEMA,
    candidateId: CANDIDATE,
    policy: 'automated',
    visualReportSha256: `sha256:${'c'.repeat(64)}`,
    products,
    verdict: 'PASS',
    ...overrides,
  }
}

describe('a complete automated acceptance', () => {
  test('three measured products pass', () => {
    assert.deepEqual(validateAcceptance(document(), { candidateId: CANDIDATE }), [])
  })

  test('a product with no pixels measured is not a pass', () => {
    /*
     * The defect this module exists for. The Admin baseline is in exactly this
     * state: structure matched in all eight scenarios, pixels were never
     * compared. A validator that let it through would be endorsing the
     * overstatement the brief names.
     */
    const doc = document()
    doc.products[0].pixelVerdict = 'INCOMPLETE'
    doc.products[0].verdict = 'INCOMPLETE'
    doc.verdict = 'INCOMPLETE'

    const problems = validateAcceptance(doc, { candidateId: CANDIDATE })
    assert.ok(problems.some(problem => /not PASS/.test(problem)), problems.join('; '))
  })

  test('a structural match is not a visual pass', () => {
    const doc = document()
    doc.products[1].pixelVerdict = 'INCOMPLETE'
    doc.products[1].verdict = 'PASS'
    doc.verdict = 'PASS'

    const problems = validateAcceptance(doc)
    assert.ok(
      problems.some(problem => /claims PASS while a dimension did not pass/.test(problem)),
      problems.join('; '),
    )
  })

  test('two of three products is not a complete acceptance', () => {
    const doc = document()
    doc.products = doc.products.slice(0, 2)

    const problems = validateAcceptance(doc)
    assert.ok(problems.some(problem => /no acceptance for/.test(problem)), problems.join('; '))
  })

  test('a top-level PASS over an INCOMPLETE product is refused', () => {
    const doc = document()
    doc.products[2].interactionVerdict = 'INCOMPLETE'
    doc.products[2].verdict = 'INCOMPLETE'
    /* The verdict was not updated with the product. */
    doc.verdict = 'PASS'

    const problems = validateAcceptance(doc)
    assert.ok(problems.some(problem => /disagrees with the products/.test(problem)), problems.join('; '))
  })

  test('an acceptance about another candidate is refused by name', () => {
    const problems = validateAcceptance(document(), { candidateId: OTHER })
    assert.ok(problems.some(problem => /this bundle is for/.test(problem)), problems.join('; '))
  })

  test('a policy the code does not know is refused', () => {
    const problems = validateAcceptance(document({ policy: 'whatever' }))
    assert.ok(problems.some(problem => /policy must be one of/.test(problem)), problems.join('; '))
  })

  test('a duplicate product does not stand in for a missing one', () => {
    const doc = document()
    doc.products[2].productId = 'admin'

    const problems = validateAcceptance(doc)
    assert.ok(problems.some(problem => /appears more than once/.test(problem)), problems.join('; '))
    assert.ok(problems.some(problem => /no acceptance for playground/.test(problem)), problems.join('; '))
  })

  test('a FAIL product fails the whole acceptance', () => {
    const doc = document()
    doc.products[0].pixelVerdict = 'FAIL'
    doc.products[0].verdict = 'FAIL'
    doc.verdict = 'FAIL'

    const problems = validateAcceptance(doc)
    assert.ok(problems.some(problem => /is FAIL, not PASS/.test(problem)), problems.join('; '))
  })

  test('an unknown baseline kind is refused', () => {
    /*
     * `baselineKind` is read by whoever reads the document to know whether a
     * claim of pixel equality with the previous release can be made. An
     * invented value there is a claim nobody can check.
     */
    const doc = document()
    doc.products[0].baselineKind = 'probably-fine'
    const problems = validateAcceptance(doc)
    assert.ok(problems.some(problem => /baselineKind must be/.test(problem)), problems.join('; '))
  })
})
