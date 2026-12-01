/**
 * Which commits describe the same product.
 *
 * ## Why the boundary is narrow on purpose
 *
 * This predicate decides whether a published image set still describes a tree
 * after a commit. If it is too wide it refuses a correct deploy and the only way
 * forward is rebuilding four images — which is what it exists to prevent. If it
 * is too narrow it accepts an image that does not match the tree, which is the
 * failure that ships the wrong product.
 *
 * Both directions have a real case, so both are tested: a change to an app's
 * *source* must be caught, and a change to a test assertion or a deployment
 * template must not be.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, test } from 'node:test'

import { BUILD_INPUT_PATHS, productBuildClosure, sourceVerdict } from '../release/product-source.mjs'

const root = process.cwd()

describe('the build-input paths', () => {
  test('include the things a product build reads', () => {
    for (const required of [
      'apps/*/src/',
      'apps/*/vite.config.ts',
      'apps/*/package.json',
      'apps/*/Dockerfile',
      'infra/contracts/',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'package.json',
    ]) {
      assert.ok(BUILD_INPUT_PATHS.includes(required), `${required} must be a build input`)
    }
  })

  test('exclude the things only tooling reads', () => {
    /*
     * Each of these was in the list at some point and each made a test change
     * look like a product change:
     *
     *   apps/                contains every app's gate scripts
     *   infra/               contains the deployment topology and compose files
     *   infra/deployment/    same, after splitting the directory
     */
    for (const excluded of ['apps/', 'infra/', 'infra/deployment/']) {
      assert.ok(!BUILD_INPUT_PATHS.includes(excluded), `${excluded} must not be a build input`)
    }
  })

  test('the closure reaches a release script through a vite config', () => {
    /*
     * The other half of the rule. `scripts/release/build-info.mjs` is not in the
     * path list, and every app's vite config imports it — so it is a build input
     * by reachability. A list-only implementation would miss it and accept an
     * image built before a change to it.
     */
    const closure = productBuildClosure(root, ['admin', 'ai-workbench', 'playground', 'ai-host'])
    assert.ok(
      closure.has('scripts/release/build-info.mjs'),
      'build-info.mjs must be reachable from a vite config',
    )
  })

  test('the closure does not reach the gate scripts', () => {
    /*
     * The failure that made this distinction necessary: a change to a browser
     * gate's assertion marked all four published images stale.
     */
    const closure = productBuildClosure(root, ['playground'])
    const gates = [...closure].filter(file => file.includes('/scripts/checks/'))
    assert.deepEqual(gates, [], `gate scripts must not be build inputs: ${gates.join(', ')}`)
  })
})

describe('comparing two commits', () => {
  test('the same commit is current', () => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    assert.equal(sourceVerdict({ root, recorded: head, tree: head }).state, 'CURRENT')
  })

  test('a commit that changed only tooling is equivalent', () => {
    /*
     * `e1353da0` → `d9b479de` is #33, which changed two release scripts and
     * nothing else. Every image built at the first still describes the second.
     */
    const result = sourceVerdict({
      root,
      recorded: 'e1353da0d8827fac6fa83fe5470f2011ad33833c',
      tree: 'd9b479de4bd0e7d168f8a18bd0f5c38f01cdfd6d',
    })
    assert.equal(result.state, 'EQUIVALENT', result.why)
    assert.deepEqual(result.changed, [])
  })

  test('a commit that changed an app source file is stale', () => {
    /*
     * `d9b479de` → `96d1e26` carries the Admin locale fix: real product bytes.
     * An implementation that treated any tooling commit as equivalent would pass
     * the previous case and fail this one.
     */
    const result = sourceVerdict({
      root,
      recorded: 'd9b479de4bd0e7d168f8a18bd0f5c38f01cdfd6d',
      tree: '96d1e26fdaa2622221b291a4ea1df38960289ea6',
    })
    assert.equal(result.state, 'STALE')
    assert.ok(result.changed.some(file => file.startsWith('apps/')), result.changed.join(', '))
  })

  test('a record with no commit is unstamped rather than assumed current', () => {
    assert.equal(sourceVerdict({ root, recorded: undefined, tree: 'a'.repeat(40) }).state, 'UNSTAMPED')
  })
})
