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
import { resolvePublicationSelection } from '../../release/publish-images.mjs'
import { releaseScope, requiredEvidenceForUnit } from '../../release/product-release-identity.mjs'
import { filterDirtyPathsForProducts } from '../../release/product-source.mjs'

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

  it('supports the all spelling the error message advertises', () => {
    assert.deepEqual(productsForUnit(root, 'all'), RELEASE_PRODUCTS)
  })

  it('turns the AI unit into a candidate that names only the workbench', () => {
    /*
     * The publication test asks the same question as the publish plan: a
     * candidate for `--unit ai` must not pull in Playground, Admin or ai-host
     * just because they share a repository and a lockfile.
     */
    const scope = releaseScope(root, productsForUnit(root, 'ai'))
    assert.deepEqual(scope.deploymentUnits, ['ai'])
    assert.deepEqual(scope.requiredProducts, ['ai-workbench'])
    assert.deepEqual(
      scope.requiredEvidence.map(requirement => requirement.id),
      requiredEvidenceForUnit('ai', { root }).map(requirement => requirement.id),
    )
  })

  it('keeps ai-host publishable as an independent reference artefact', () => {
    const scope = releaseScope(root, ['ai-host'])
    assert.deepEqual(scope.deploymentUnits, [])
    assert.deepEqual(scope.requiredProducts, ['ai-host'])
    assert.deepEqual(
      scope.requiredEvidence.map(requirement => requirement.id),
      ['protocol', 'sqlite', 'workspace', 'host-backed-integration'],
    )
  })

  it('derives the AI unit evidence without the host-backed unit', () => {
    const ids = requiredEvidenceForUnit('ai', { root }).map(requirement => requirement.id)

    assert.ok(ids.includes('browser'))
    assert.ok(ids.includes('isolation'))
    assert.ok(ids.includes('image-delivery'))
    assert.ok(!ids.includes('protocol'))
  })
})

describe('the command line selection', () => {
  it('treats --all as the whole release set', () => {
    assert.deepEqual(resolvePublicationSelection({ args: ['--all'], root }), RELEASE_PRODUCTS)
  })

  it('accepts --unit all as the same set', () => {
    assert.deepEqual(resolvePublicationSelection({ args: ['--unit', 'all'], root }), RELEASE_PRODUCTS)
  })

  it('refuses --all combined with --unit or --products', () => {
    assert.throws(
      () => resolvePublicationSelection({ args: ['--all', '--unit', 'admin'], root }),
      /cannot be combined/,
    )
    assert.throws(
      () => resolvePublicationSelection({ args: ['--all', '--products', 'admin'], root }),
      /cannot be combined/,
    )
  })

  it('refuses a flag with no value instead of falling back to everything', () => {
    assert.throws(() => resolvePublicationSelection({ args: ['--unit'], root }), /needs a deployment unit/)
    assert.throws(() => resolvePublicationSelection({ args: ['--products'], root }), /needs a comma-separated/)
  })
})

describe('dirty build inputs', () => {
  it('ignores another product\'s uncommitted source', () => {
    const dirty = [
      ' M apps/ai-workbench/src/main.ts',
      'M apps/ai-workbench/src/main.ts',
      ' M apps/playground/src/main.ts',
      'M apps/playground/src/main.ts',
      ' M pnpm-lock.yaml',
      ' M infra/deployment/production/ai/byok-baseline.json',
    ]

    assert.deepEqual(
      filterDirtyPathsForProducts({ root, products: ['playground'], dirtyPaths: dirty }),
      [
        ' M apps/playground/src/main.ts',
        'M apps/playground/src/main.ts',
        ' M pnpm-lock.yaml',
      ],
    )
  })

  it('keeps shared manifests for every selected product', () => {
    for (const product of ['playground', 'admin', 'ai-host', 'ai-workbench']) {
      assert.deepEqual(
        filterDirtyPathsForProducts({
          root,
          products: [product],
          dirtyPaths: [' M infra/contracts/products.json'],
        }),
        [' M infra/contracts/products.json'],
      )
    }
  })
})
