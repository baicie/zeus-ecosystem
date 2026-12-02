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
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

  test('a sibling product change does not invalidate this product\'s revision', () => {
    const root = mkdtempSync(join(tmpdir(), 'zeus-verify-artifact-'))
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
        { cwd: root, encoding: 'utf8' },
      ).trim()
    const write = (path, content) => {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }

    try {
      git('init', '--quiet')
      write('package.json', '{}\n')
      write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
      write('pnpm-workspace.yaml', 'packages: []\n')
      write('apps/playground/src/main.ts', 'export const p = 1\n')
      write('apps/admin/src/main.ts', 'export const a = 1\n')
      git('add', '-A')
      git('commit', '--quiet', '--message', 'base')
      const base = git('rev-parse', 'HEAD')

      write('apps/admin/src/main.ts', 'export const a = 2\n')
      git('add', '-A')
      git('commit', '--quiet', '--message', 'sibling')
      const head = git('rev-parse', 'HEAD')

      const artifact = {
        id: CONFIG,
        platform: 'linux/arm64',
        revision: base,
      }
      const scoped = verifyPublishedArtifact({
        root,
        productId: 'playground',
        repository: 'ghcr.io/baicie/zeus-playground',
        manifestDigest: DIGEST,
        expectedImageId: CONFIG,
        expectedPlatform: 'linux/arm64',
        expectedRevision: head,
        docker: args => fakeDocker(args, artifact),
      })
      const global = verifyPublishedArtifact({
        root,
        repository: 'ghcr.io/baicie/zeus-playground',
        manifestDigest: DIGEST,
        expectedImageId: CONFIG,
        expectedPlatform: 'linux/arm64',
        expectedRevision: head,
        docker: args => fakeDocker(args, artifact),
      })

      assert.equal(scoped.ok, true, scoped.problems?.join('; '))
      assert.equal(global.ok, false)
      assert.match(global.problems.join('; '), /carries revision/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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
