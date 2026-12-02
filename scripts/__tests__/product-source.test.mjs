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
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

import { BUILD_INPUT_PATHS, productBuildClosure, sourceVerdict } from '../release/product-source.mjs'

const root = process.cwd()

/**
 * A throwaway repository with three commits: base, a tooling change, a source
 * change.
 *
 * Built with `git` in a temporary directory, so the objects it compares exist
 * wherever the test runs. The paths are the real ones the predicate reads —
 * `scripts/release/` for tooling, `apps/admin/src/` for product bytes — so a
 * change to the path list still fails these cases.
 */
function historyFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-product-source-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  fs.mkdirSync(path.join(directory, 'scripts', 'release'), { recursive: true })
  fs.mkdirSync(path.join(directory, 'apps', 'admin', 'src'), { recursive: true })
  fs.mkdirSync(path.join(directory, 'apps', 'playground', 'src'), { recursive: true })
  fs.writeFileSync(path.join(directory, 'package.json'), '{}\n')
  fs.writeFileSync(path.join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  fs.writeFileSync(path.join(directory, 'pnpm-workspace.yaml'), 'packages: []\n')
  fs.writeFileSync(path.join(directory, 'scripts', 'release', 'build-info.mjs'), 'export const v = 1\n')
  fs.writeFileSync(path.join(directory, 'apps', 'admin', 'src', 'main.tsx'), 'export const a = 1\n')
  fs.writeFileSync(path.join(directory, 'apps', 'playground', 'src', 'main.ts'), 'export const p = 1\n')

  git('init', '--quiet')
  git('add', '.')
  git('commit', '--quiet', '--message', 'base')
  const base = git('rev-parse', 'HEAD').trim()

  /* Tooling only: a release script, which no product build reads. */
  fs.writeFileSync(path.join(directory, 'scripts', 'release', 'deploy.mjs'), 'export const d = 1\n')
  git('add', '.')
  git('commit', '--quiet', '--message', 'tooling')
  const tooling = git('rev-parse', 'HEAD').trim()

  /* Product bytes: a file under an app's src, which every build reads. */
  fs.writeFileSync(path.join(directory, 'apps', 'admin', 'src', 'main.tsx'), 'export const a = 2\n')
  git('add', '.')
  git('commit', '--quiet', '--message', 'source')
  const source = git('rev-parse', 'HEAD').trim()

  /* A sibling product's bytes, which are not Admin's build inputs. */
  fs.writeFileSync(path.join(directory, 'apps', 'playground', 'src', 'main.ts'), 'export const p = 2\n')
  git('add', '.')
  git('commit', '--quiet', '--message', 'sibling source')
  const sibling = git('rev-parse', 'HEAD').trim()

  return { root: directory, base, tooling, source, sibling }
}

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

  /*
   * ## The commits these cases compare are made, not named
   *
   * They used to be three literal SHAs from this repository's history —
   * `e1353da0`, `d9b479de`, `96d1e26` — which exist on a developer's clone and
   * not in CI. `actions/checkout` fetches the branch tip, so `git diff` there
   * answered `fatal: bad object`, the verdict was `UNKNOWN`, and the two cases
   * failed on every push while passing locally. The failure message named the
   * assertion, not the missing object, which is why it read as a logic bug.
   *
   * The predicate is about which paths changed between two commits, so the
   * commits are built here: a base, a tooling-only change on top of it, and a
   * source change on top of that. The property under test — a tooling commit
   * does not invalidate an image, a source commit does — is the same, and it
   * no longer depends on history a shallow clone does not have.
   */
  test('a commit that changed only tooling is equivalent', () => {
    const fixture = historyFixture()
    const result = sourceVerdict({
      root: fixture.root,
      recorded: fixture.base,
      tree: fixture.tooling,
    })
    assert.equal(result.state, 'EQUIVALENT', result.why)
    assert.deepEqual(result.changed, [])
  })

  test('a commit that changed an app source file is stale', () => {
    const fixture = historyFixture()
    const result = sourceVerdict({
      root: fixture.root,
      recorded: fixture.tooling,
      tree: fixture.source,
    })
    assert.equal(result.state, 'STALE')
    assert.ok(result.changed.some(file => file.startsWith('apps/')), result.changed.join(', '))
  })

  test('a sibling product change is equivalent for this product', () => {
    const fixture = historyFixture()
    const playground = sourceVerdict({
      root: fixture.root,
      recorded: fixture.source,
      tree: fixture.sibling,
      product: 'playground',
    })
    const admin = sourceVerdict({
      root: fixture.root,
      recorded: fixture.source,
      tree: fixture.sibling,
      product: 'admin',
    })

    assert.equal(playground.state, 'STALE', 'the playground source did change')
    assert.equal(admin.state, 'EQUIVALENT', 'admin did not read the sibling source')
    assert.deepEqual(admin.changed, [])
  })

  test('a record with no commit is unstamped rather than assumed current', () => {
    assert.equal(sourceVerdict({ root, recorded: undefined, tree: 'a'.repeat(40) }).state, 'UNSTAMPED')
  })
})
