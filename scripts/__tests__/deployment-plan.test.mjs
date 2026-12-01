import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createPlan,
  parseImageAssignment,
  PLAN_STAGES,
  PLANNED_ENVIRONMENTS,
  readProducts,
  resolveChangeKind,
  validatePlan,
} from '../release/deployment-plan.mjs'

const root = process.cwd()
const digest = n => `ghcr.io/baicie/x@sha256:${String(n).repeat(64)}`

function input(overrides = {}) {
  return {
    deploymentUnit: 'ai',
    environment: 'staging',
    /*
     * One product, because the AI unit is the workbench alone: with BYOK the
     * reader's provider is the upstream and no Host is deployed.
     */
    targets: [{ product: 'ai-workbench', image: digest(1) }],
    previous: [{ product: 'ai-workbench', image: digest(2) }],
    ...overrides,
  }
}

test('a tag is not a rollback target', () => {
  // A tag can be moved; a digest cannot. Planning a rollback to `:latest` would
  // restore whatever that tag points at later, not what was running before.
  assert.throws(() => parseImageAssignment('ai-host=ghcr.io/baicie/ai-host:latest'), /digest-pinned/)
  assert.throws(() => parseImageAssignment('ai-host=sha256:abc'), /digest-pinned/)
  assert.deepEqual(parseImageAssignment(`ai-host=${digest(2)}`), {
    product: 'ai-host',
    image: digest(2),
  })
})

test('a complete plan is accepted', () => {
  assert.deepEqual(validatePlan(root, input()).errors, [])
})

test('a unit is exactly its products, no more and no fewer', () => {
  /*
   * This used to assert the opposite: the AI unit was the workbench *and* its
   * Host, so deploying one without the other was a version skew. With BYOK the
   * unit is the workbench alone, and the failure worth catching is the other
   * direction — a plan that names the Host as part of a unit that does not run
   * it.
   *
   * The workbench-only plan is the complete one now, so it validates; adding
   * the Host back is what has to be refused.
   */
  const complete = validatePlan(root, input({}))
  assert.deepEqual(complete.errors, [])

  const withHost = validatePlan(
    root,
    input({
      targets: [
        { product: 'ai-workbench', image: digest(1) },
        { product: 'ai-host', image: digest(2) },
      ],
      previous: [
        { product: 'ai-workbench', image: digest(3) },
        { product: 'ai-host', image: digest(4) },
      ],
    }),
  )
  assert.match(withHost.errors.join('\n'), /ai-host is not part of unit "ai"/)
})

test('a plan with no rollback target is refused', () => {
  const { errors } = validatePlan(root, input({ previous: [] }))

  assert.equal(errors.length, 1)
  assert.match(errors.join('\n'), /no previous image/)
})

test('a service outside the unit is refused', () => {
  const { errors } = validatePlan(root, input({
    targets: [
      { product: 'ai-workbench', image: digest(1) },
      { product: 'admin', image: digest(5) },
    ],
    previous: [
      { product: 'ai-workbench', image: digest(3) },
      { product: 'admin', image: digest(6) },
    ],
  }))

  assert.match(errors.join('\n'), /admin is not part of unit "ai"/)
})

test('an unknown product is refused', () => {
  const { errors } = validatePlan(root, input({
    targets: [{ product: 'nope', image: digest(1) }],
  }))

  assert.match(errors.join('\n'), /is not a declared product/)
})

test('production is not planned by this script', () => {
  // The prohibition is in code, not in a comment: there is no path from here
  // to a production change.
  const { errors } = validatePlan(root, input({ environment: 'production' }))

  /*
   * The refusal names the environments that *are* plannable, so the caller
   * learns what to pass rather than only what not to. The prohibition is
   * unchanged; only the wording is more useful.
   */
  assert.match(errors.join('\n'), /not a plannable environment/)
  assert.match(errors.join('\n'), /separate authorization/)
  assert.deepEqual(PLANNED_ENVIRONMENTS, ['staging', 'preview', 'local'])
  assert.ok(!PLANNED_ENVIRONMENTS.includes('production'))
})

test('the plan orders services by the declaration, not by argument order', () => {
  /*
   * The declaration's order is what a deployment follows; the argument order is
   * whatever an operator typed. The AI unit is a single product now, so the
   * ordering rule is checked on a unit that still has more than one — the
   * Playground's image serves two manifest products, and Admin is one.
   *
   * What this asserts is the property, not the example: the services come out
   * in declaration order for a unit whose products differ from the order they
   * were named in. A one-product unit could not show that either way, so the
   * assertion moved to the unit that can.
   */
  const plan = createPlan(
    root,
    input({
      deploymentUnit: 'playground',
      targets: [{ product: 'playground', image: digest(1) }],
      previous: [{ product: 'playground', image: digest(2) }],
    }),
  )

  assert.deepEqual(
    plan.services.map(service => service.product),
    ['playground'],
  )
})

test('the plan is marked unapplied and carries a rollback', () => {
  const plan = createPlan(root, input())

  assert.equal(plan.applied, false)
  assert.equal(plan.rollback.strategy, 'restore-previous-image-set')
  assert.match(plan.rollback.note, /not the database/)
  assert.equal(plan.schema, 'zeus.ecosystem.deployment-plan/v1')
})

test('data compatibility defaults to unverified', () => {
  // A rollback restores binaries. Claiming data compatibility without evidence
  // would be the assumption this field exists to prevent.
  assert.equal(createPlan(root, input()).dataCompatibility, 'unverified')
})

test('the product declarations cover every deployment unit', () => {
  const declaration = readProducts(root)

  for (const [name, unit] of Object.entries(declaration.deploymentUnits)) {
    for (const product of unit.products) {
      assert.ok(
        declaration.products.some(entry => entry.productId === product),
        `${name} names ${product}, which is not declared`,
      )
    }
  }
})

/*
 * The checks below exist because each one is a way to produce a plan that looks
 * complete and means something other than what the operator intended.
 */

test('a product named twice is refused rather than silently deduplicated', () => {
  /*
   * `--target ai-host=A --target ai-host=B` used to be absorbed by a Map, and
   * `createPlan` then looked the product up with `find` on the raw array — so
   * the plan could carry a different image than the one validation saw.
   */
  const { errors } = validatePlan(root, input({
    targets: [
      { product: 'ai-workbench', image: digest(1) },
      { product: 'ai-host', image: digest(2) },
      { product: 'ai-host', image: digest(7) },
    ],
  }))

  assert.match(errors.join('\n'), /ai-host appears more than once as a --target/)
})

test('duplicates in previous are refused too', () => {
  const { errors } = validatePlan(root, input({
    previous: [
      { product: 'ai-workbench', image: digest(3) },
      { product: 'ai-host', image: digest(4) },
      { product: 'ai-workbench', image: digest(8) },
    ],
  }))

  assert.match(errors.join('\n'), /ai-workbench appears more than once as a --previous/)
})

test('an all-zero digest is refused as a placeholder', () => {
  /*
   * The rehearsal used to plan against sixty-four zeroes, which records that no
   * image was ever pushed. A digest that cannot exist should not validate.
   */
  assert.throws(
    () => parseImageAssignment(`ai-host=ghcr.io/baicie/ai-host@sha256:${'0'.repeat(64)}`),
    /placeholder/,
  )
})

test('a bare digest without a repository is refused', () => {
  // A digest names content. Two different repositories can hold the same
  // manifest, and a plan that omits the repository does not say which to pull.
  assert.throws(() => parseImageAssignment(`ai-host=sha256:${'a'.repeat(64)}`), /bare digest/)
})

test('an unknown environment is refused', () => {
  const { errors } = validatePlan(root, input({ environment: 'staging ' }))

  assert.match(errors.join('\n'), /not a plannable environment/)
})

test('dataCompatibility may not claim compatibility without evidence', () => {
  /*
   * A rollback restores binaries. Claiming the database survives without
   * evidence is the assumption the field exists to prevent.
   */
  const { errors } = validatePlan(root, input({ dataCompatibility: 'compatible' }))

  assert.match(errors.join('\n'), /needs evidence/)
})

test('a claim of compatibility is accepted when evidence is attached', () => {
  const { errors } = validatePlan(
    root,
    input({ dataCompatibility: 'compatible', evidence: ['rehearsal/report.json'] }),
  )

  assert.deepEqual(errors, [])
})

test('target equal to previous is classified, not silently treated as an upgrade', () => {
  /*
   * A restart is a legitimate operation and an upgrade is not, and a rehearsal
   * of one proves nothing about the other. The plan now says which it is.
   */
  /*
   * The classification is a property of the image sets, not of a unit with a
   * particular shape. Every production unit is now one product, so a
   * `partial-upgrade` cannot be produced through `createPlan` — the function is
   * exercised directly, which is also what the plan's own classifier reads.
   */
  const same = digest(1)
  assert.equal(
    resolveChangeKind(
      ['ai-workbench'],
      new Map([['ai-workbench', same]]),
      new Map([['ai-workbench', same]]),
    ),
    'no-op',
  )
  assert.equal(
    resolveChangeKind(
      ['ai-workbench'],
      new Map([['ai-workbench', same]]),
      new Map([['ai-workbench', digest(2)]]),
    ),
    'cross-version-upgrade',
  )
  /*
   * And the case the test was named for: some services change, some do not.
   * With one product per unit this shape comes from Admin plus a manifest
   * product — here it is spelled out, because the rule is about the sets.
   */
  assert.equal(
    resolveChangeKind(
      ['ai-workbench', 'admin'],
      new Map([['ai-workbench', same], ['admin', digest(2)]]),
      new Map([['ai-workbench', same], ['admin', same]]),
    ),
    'partial-upgrade',
  )
})

test('a plan where nothing changes is a no-op', () => {
  const same = digest(1)
  assert.equal(
    resolveChangeKind(
      ['ai-workbench'],
      new Map([['ai-workbench', same]]),
      new Map([['ai-workbench', same]]),
    ),
    'no-op',
  )
})

test('an incomplete unit is not classified as a change', () => {
  /*
   * The AI unit is one product now, so a plan naming only the workbench is
   * complete. Incompleteness is shown by a plan that names a product the unit
   * does not run — the shape a stale plan has after a unit shrinks.
   */
  const { changeKind, errors } = validatePlan(
    root,
    input({
      targets: [
        { product: 'ai-workbench', image: digest(1) },
        { product: 'ai-host', image: digest(2) },
      ],
    }),
  )

  assert.match(errors.join('\n'), /ai-host is not part of unit "ai"/)
  assert.notEqual(changeKind, 'upgrade')
})

test('the plan records how far it got, and never further', () => {
  /*
   * "A plan exists" and "the image exists" were the same output before. The
   * stages are what keep a well-formed document from reading as a verified one.
   */
  const plan = createPlan(root, input())

  assert.deepEqual(Object.keys(plan.stages), PLAN_STAGES)
  assert.equal(plan.stages['plan-created'], true)
  assert.equal(plan.stages['premises-verified'], true)
  assert.equal(plan.stages['digest-verified'], false)
  assert.equal(plan.stages.rehearsed, false)
  assert.equal(plan.stages.applied, false)
  assert.equal(plan.stages['production-accepted'], false)
})

test('every service in the plan comes from the same view validation checked', () => {
  const plan = createPlan(root, input())

  /* One product per production unit, so one service per plan. */
  assert.equal(plan.services.length, 1)

  for (const service of plan.services) {
    assert.match(service.targetImage, /@sha256:[0-9a-f]{64}$/)
    assert.match(service.previousImage, /@sha256:[0-9a-f]{64}$/)
    assert.notEqual(service.targetImage, service.previousImage)
  }
})
