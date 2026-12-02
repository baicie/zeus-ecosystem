/**
 * The push path, driven by a daemon that answers without a registry.
 *
 * ## Why this file exists
 *
 * `pushProduct` had a `ReferenceError` after a refactor: the function read a
 * `repository` binding that no longer existed at that scope. `node --check`
 * passes a reference error — it is valid syntax — and every test that existed
 * covered modules the publish path *uses* rather than the publish path itself.
 * The first thing to notice was a real push that had already landed one image
 * in a registry.
 *
 * The function takes its answers from the Docker CLI, so a fake `docker`
 * executable on `PATH` is the narrowest seam: it can succeed, fail, or report a
 * digest, and the assertions are about what the publish path records.
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'

const DIGEST = `sha256:${'a'.repeat(64)}`
const CONFIG = `sha256:${'b'.repeat(64)}`

const cleanups = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/**
 * A `docker` that answers from a script and records what it was asked.
 *
 * The real publish path shells out to `docker`, so this is the same seam a
 * registry would sit behind — minus the network.
 */
function fakeDocker({ failOn = undefined } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'zeus-fake-docker-'))
  const log = join(directory, 'calls.log')
  const binary = join(directory, 'docker')

  const script = `#!/bin/sh
echo "$@" >> ${JSON.stringify(log)}
case "$1" in
  tag) exit 0 ;;
  push) ${failOn === 'push' ? 'echo "denied" >&2; exit 1' : 'exit 0'} ;;
  pull) ${failOn === 'pull' ? 'echo "not found" >&2; exit 1' : 'exit 0'} ;;
  image)
    case "$*" in
      *RepoDigests*) echo "ghcr.io/example/x@${DIGEST}" ;;
      *) echo "${CONFIG}" ;;
    esac
    exit 0 ;;
  *) exit 0 ;;
esac
`
  writeFileSync(binary, script)
  chmodSync(binary, 0o755)
  cleanups.push(() => execFileSync('rm', ['-rf', directory]))

  return {
    path: directory,
    calls: () => (readFileSync(log, 'utf8') ?? '').split('\n').filter(Boolean),
  }
}

/**
 * Loads `publish-images.mjs` with the fake daemon first on PATH.
 *
 * The module reads PATH at call time, not at import time, so setting it before
 * the import is enough and importing once per test would not help.
 */
async function withFakeDocker(options, body) {
  const fake = fakeDocker(options)
  const previous = process.env.PATH
  process.env.PATH = `${fake.path}:${previous}`
  try {
    return await body(fake)
  } finally {
    process.env.PATH = previous
  }
}

describe('pushing one product', () => {
  test('the repository comes from the plan, not from what the daemon reports', async () => {
    /*
     * The defect this pins. `RepoDigests` can hold several entries once an
     * image is tagged for more than one registry; reading the repository back
     * out of the first one verifies whichever registry the daemon happens to
     * list, which is not necessarily the one being published to.
     *
     * The fake reports `ghcr.io/example/x` for the digest. The plan says
     * `ccr.example.com/zeus123/admin`, and that is what must be pulled back.
     */
    await withFakeDocker({}, async fake => {
      const { pushProduct } = await import('../release/publish-images.mjs')
      const result = pushProduct({
        product: 'admin',
        tag: 'ccr.example.com/zeus123/admin:abc123',
        repository: 'ccr.example.com/zeus123/admin',
      })

      assert.equal(result.ok, true, result.why)
      assert.equal(result.digest, DIGEST)

      const pulled = fake.calls().filter(call => call.startsWith('pull '))
      assert.deepEqual(
        pulled,
        [`pull ccr.example.com/zeus123/admin@${DIGEST}`],
        'the pull-back must target the plan\'s repository',
      )
    })
  })

  test('the pull-back names the platform, so a foreign-architecture image can be verified', async () => {
    /*
     * A bare `docker pull` resolves for the host running it. Publishing amd64
     * from an arm64 machine failed verification with `no matching manifest for
     * linux/arm64/v8` *after* a successful push — the image was there, and what
     * was asked for was an architecture it does not have.
     */
    await withFakeDocker({}, async fake => {
      const { pushProduct } = await import('../release/publish-images.mjs')
      pushProduct({
        product: 'admin',
        tag: 'ccr.example.com/zeus123/admin:abc123',
        repository: 'ccr.example.com/zeus123/admin',
        platform: 'linux/amd64',
      })

      const pulled = fake.calls().filter(call => call.startsWith('pull '))
      assert.deepEqual(pulled, [`pull --platform linux/amd64 ccr.example.com/zeus123/admin@${DIGEST}`])
    })
  })

  test('a push the registry refuses is reported with the daemon\'s own words', async () => {
    await withFakeDocker({ failOn: 'push' }, async () => {
      const { pushProduct } = await import('../release/publish-images.mjs')
      const result = pushProduct({
        product: 'admin',
        tag: 'ccr.example.com/zeus123/admin:abc123',
        repository: 'ccr.example.com/zeus123/admin',
      })

      assert.equal(result.ok, false)
      assert.match(result.why, /docker push failed/)
      assert.match(result.why, /denied/)
    })
  })

  test('a push that cannot be pulled back is a failure, not a success', async () => {
    /*
     * "docker push printed success" is a weaker claim than "the registry has
     * the bytes". `verify-artifact.mjs` makes the same argument for the digest
     * path; this is the push path saying it too.
     */
    await withFakeDocker({ failOn: 'pull' }, async () => {
      const { pushProduct } = await import('../release/publish-images.mjs')
      const result = pushProduct({
        product: 'admin',
        tag: 'ccr.example.com/zeus123/admin:abc123',
        repository: 'ccr.example.com/zeus123/admin',
      })

      assert.equal(result.ok, false)
      assert.match(result.why, /cannot be pulled back/)
    })
  })
})

describe('classifying a present tag', () => {
  const identity = { revision: 'a'.repeat(40), platform: 'linux/amd64' }

  test('reuses only when the registry config digest is the local one', async () => {
    /*
     * Revision and platform say the tag names the same source and
     * architecture, not the same bytes. `verifyPublishedArtifact` compares the
     * config digest after pulling, so a dry-run REUSE that skipped it could
     * report success and fail after a real push.
     */
    const { classifyPresentTag } = await import('../release/publish-images.mjs')
    const same = classifyPresentTag({
      tag: 'ccr.example.com/zeus123/admin:abc123',
      remoteIdentity: identity,
      localIdentity: identity,
      remoteConfigDigest: CONFIG,
      localConfigDigest: CONFIG,
    })
    assert.equal(same.action, 'REUSE')

    const rebuilt = classifyPresentTag({
      tag: 'ccr.example.com/zeus123/admin:abc123',
      remoteIdentity: identity,
      localIdentity: identity,
      remoteConfigDigest: `sha256:${'c'.repeat(64)}`,
      localConfigDigest: CONFIG,
    })
    assert.equal(rebuilt.action, 'REFUSE')
    assert.match(rebuilt.why, /config digest/)
    assert.match(rebuilt.why, /not overwritten/)
  })

  test('refuses a different revision or platform before considering the digest', async () => {
    const { classifyPresentTag } = await import('../release/publish-images.mjs')
    const verdict = classifyPresentTag({
      tag: 'ccr.example.com/zeus123/admin:abc123',
      remoteIdentity: { revision: 'b'.repeat(40), platform: 'linux/amd64' },
      localIdentity: identity,
      remoteConfigDigest: CONFIG,
      localConfigDigest: CONFIG,
    })

    assert.equal(verdict.action, 'REFUSE')
    assert.match(verdict.why, /a published tag is not overwritten/)
  })
})
