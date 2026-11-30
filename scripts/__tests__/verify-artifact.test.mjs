/**
 * Published-artifact verification, against a daemon that answers however a case needs.
 *
 * ## Why the daemon is faked and the registry is not
 *
 * The verification's registry half is `registry-tag-state.mjs`, which already
 * has tests against a real local HTTP server. What this file tests is the other
 * half: given a manifest digest, does the *pull* prove the bytes are the ones
 * that were accepted? That question is answered by Docker, and the cases that
 * matter — the pull returns a different image, the pull fails, the platform
 * differs, the revision label is another commit — are all about what the
 * daemon reports.
 *
 * Faking `docker` here is the narrowest seam: the function under test takes its
 * answers from the CLI, and the CLI's answers are what a broken publication
 * changes.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { verifyPublishedArtifact } from '../release/verify-artifact.mjs'

const DIGEST = `sha256:${'a'.repeat(64)}`
const CONFIG = `sha256:${'b'.repeat(64)}`
const OTHER_CONFIG = `sha256:${'c'.repeat(64)}`
const REVISION = 'd'.repeat(40)

describe('published artifact verification', () => {
  test('a matching artifact verifies and records the pull', () => {
    /*
     * The case the REUSE path never reached: the same check a PUSH performs,
     * applied to an artifact that already existed. `pulledByDigest` is true
     * because a pull actually happened, not because a code path set a flag.
     */
    const result = verifyPublishedArtifact({
      repository: 'ghcr.io/baicie/zeus-admin',
      manifestDigest: DIGEST,
      expectedImageId: CONFIG,
      expectedPlatform: 'linux/arm64',
      expectedRevision: REVISION,
      docker: args => fakeDocker(args, { id: CONFIG, platform: 'linux/arm64', revision: REVISION }),
    })

    assert.equal(result.ok, true, result.problems?.join('; '))
    assert.equal(result.pulledByDigest, true)
    assert.equal(result.manifestDigest, DIGEST)
    assert.equal(result.reference, `ghcr.io/baicie/zeus-admin@${DIGEST}`)
  })

  test('a pull that returns different bytes is refused', () => {
    /*
     * The registry's digest resolves, the pull succeeds, and the image is not
     * the build that was accepted. This is the case a tag lookup cannot see.
     */
    const result = verifyPublishedArtifact({
      repository: 'ghcr.io/baicie/zeus-admin',
      manifestDigest: DIGEST,
      expectedImageId: CONFIG,
      expectedPlatform: 'linux/arm64',
      expectedRevision: REVISION,
      docker: args => fakeDocker(args, { id: OTHER_CONFIG, platform: 'linux/arm64', revision: REVISION }),
    })

    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /pulls to/)
  })

  test('a pull that fails is refused', () => {
    const result = verifyPublishedArtifact({
      repository: 'ghcr.io/baicie/zeus-admin',
      manifestDigest: DIGEST,
      expectedImageId: CONFIG,
      expectedPlatform: 'linux/arm64',
      expectedRevision: REVISION,
      docker: args => {
        if (args[0] === 'pull') throw Object.assign(new Error('denied'), { stderr: 'denied: requested access to the resource is denied' })
        return fakeDocker(args, { id: CONFIG, platform: 'linux/arm64', revision: REVISION })
      },
    })

    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /cannot be pulled/)
  })

  test('the wrong platform is refused', () => {
    /*
     * The reason this matters: an arm64 build published where amd64 is expected
     * pulls and runs, and fails at the first instruction.
     */
    const result = verifyPublishedArtifact({
      repository: 'ghcr.io/baicie/zeus-admin',
      manifestDigest: DIGEST,
      expectedImageId: CONFIG,
      expectedPlatform: 'linux/amd64',
      expectedRevision: REVISION,
      docker: args => fakeDocker(args, { id: CONFIG, platform: 'linux/arm64', revision: REVISION }),
    })

    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /is linux\/arm64, the accepted platform is linux\/amd64/)
  })

  test('a revision label naming another commit is refused', () => {
    const result = verifyPublishedArtifact({
      repository: 'ghcr.io/baicie/zeus-admin',
      manifestDigest: DIGEST,
      expectedImageId: CONFIG,
      expectedPlatform: 'linux/arm64',
      expectedRevision: REVISION,
      docker: args => fakeDocker(args, { id: CONFIG, platform: 'linux/arm64', revision: 'e'.repeat(40) }),
    })

    assert.equal(result.ok, false)
    assert.match(result.problems.join('; '), /carries revision/)
  })

  test('a tag reference is refused before any pull', () => {
    /*
     * `manifestDigest` has to be a digest. A tag here would make the whole
     * check "the tag resolves to something", which is the claim the module
     * exists to avoid making.
     */
    const calls = []
    const result = verifyPublishedArtifact({
      repository: 'ghcr.io/baicie/zeus-admin',
      manifestDigest: 'sha256:not-a-digest',
      expectedImageId: CONFIG,
      expectedPlatform: 'linux/arm64',
      expectedRevision: REVISION,
      docker: args => {
        calls.push(args)
        return fakeDocker(args, { id: CONFIG, platform: 'linux/arm64', revision: REVISION })
      },
    })

    assert.equal(result.ok, false)
    assert.equal(calls.length, 0, 'nothing should be pulled when the digest is not a digest')
  })
})

/**
 * A daemon that answers `pull` with success and `inspect` with one image.
 *
 * The shape mirrors what `docker image inspect --format '{{json .}}'` prints for
 * the fields the verifier reads.
 */
function fakeDocker(args, { id, platform, revision }) {
  if (args[0] === 'pull') return args[args.length - 1]
  if (args[0] === 'image' && args[1] === 'inspect') {
    const [os, architecture] = platform.split('/')
    return JSON.stringify({
      Id: id,
      Os: os,
      Architecture: architecture,
      Config: { Labels: { 'org.opencontainers.image.revision': revision } },
    })
  }
  throw new Error(`unexpected docker command: ${args.join(' ')}`)
}
