/**
 * A publication names its own product set.
 *
 * ## The defect this covers
 *
 * `checkProductSet` required every release product in every publication and
 * refused any set that was not exactly the four. `preflightRelease` took a
 * `products` argument and then looped over the constant anyway, and
 * `publish-images` built its plan from the constant too. Asking to publish the
 * AI unit therefore required Playground's delivery evidence — a thing the AI
 * unit cannot produce, because it does not run Playground.
 *
 * That is not a nuisance. Three deployment units with independent production
 * histories cannot share one release set without one of them blocking the
 * others every time it ships, which is the coupling this repository exists to
 * remove.
 *
 * ## What still refuses
 *
 * An unknown product, a duplicate and an empty set. Each one is a publication
 * that looks successful and is not.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  RELEASE_PRODUCTS,
  checkProductSet,
  productsForUnit,
} from '../../release/publish-preflight.mjs'

const root = process.cwd()

describe('checkProductSet', () => {
  it('accepts one unit\'s products', () => {
    assert.deepEqual(checkProductSet(['ai-workbench']), [])
  })

  it('accepts the whole stack', () => {
    assert.deepEqual(checkProductSet(RELEASE_PRODUCTS), [])
  })

  it('refuses an empty set', () => {
    /*
     * A publication that names nothing is not a publication; without this the
     * "every product is present" rule could be satisfied by publishing zero
     * images and reporting success.
     */
    assert.match(checkProductSet([]).join(' '), /empty/)
  })

  it('refuses an unknown product', () => {
    assert.match(checkProductSet(['ai-workbench', 'playgroud']).join(' '), /not a release product/)
  })

  it('refuses a duplicate', () => {
    assert.match(checkProductSet(['admin', 'admin']).join(' '), /more than once/)
  })
})

describe('productsForUnit', () => {
  it('reads the AI unit from the contract', () => {
    /*
     * The AI unit is the workbench alone. `ai-host` is a reference
     * implementation, not a production dependency, and a release that pulled it
     * in would tie a BYOK deployment to a service it does not run.
     */
    assert.deepEqual(productsForUnit(root, 'ai'), ['ai-workbench'])
  })

  it('reads the other units too', () => {
    assert.deepEqual(productsForUnit(root, 'playground'), ['playground'])
    assert.deepEqual(productsForUnit(root, 'admin'), ['admin'])
  })

  it('refuses a unit that does not exist, and names the ones that do', () => {
    assert.throws(() => productsForUnit(root, 'ai-host'), /is not a deployment unit; known/)
  })
})
