/**
 * Where an image is published, and the ways that configuration can be wrong.
 *
 * ## Why these are worth a test file
 *
 * The publish path had `ghcr.io` in two files and no way to say otherwise, so a
 * deployment host that cannot reach GHCR had nothing to configure. Adding the
 * setting is small; the ways it can be misconfigured are not, and each of them
 * produces a push that *succeeds* and an image nothing can pull:
 *
 *   * a namespace that is really a repository, so four products collide on one
 *     name
 *   * half the setting, so the host is set and the namespace is not
 *   * a primary that is absent while an archive is configured, which produces a
 *     release that looks complete and that a deployment must override to pull
 *   * an archive turned off, which must be distinguishable from an archive left
 *     unconfigured
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  archiveConfig,
  archiveRepository,
  identityRepository,
  primaryConfig,
  primaryRepository,
  pullRepository,
  registryStatus,
} from '../release/registry-config.mjs'

const tcr = {
  ZEUS_PRIMARY_REGISTRY_HOST: 'ccr.ccs.tencentyun.com',
  ZEUS_PRIMARY_NAMESPACE: 'zeus123',
}

describe('the primary registry', () => {
  test('one repository per product under the namespace', () => {
    /*
     * The distinction a single `TCR_IMAGE` could not express. It held
     * `ccr.ccs.tencentyun.com/zeus123/zeus`, so every product produced
     * `.../zeus123/zeus:tag` — four products in one repository, distinguished
     * only by tag, where the second overwrites the first's meaning.
     */
    const config = primaryConfig(tcr)
    assert.equal(primaryRepository('playground', config), 'ccr.ccs.tencentyun.com/zeus123/playground')
    assert.equal(primaryRepository('admin', config), 'ccr.ccs.tencentyun.com/zeus123/admin')
    assert.notEqual(primaryRepository('admin', config), primaryRepository('playground', config))
  })

  test('an unset primary is a readable absence, not an error', () => {
    assert.equal(primaryConfig({}), undefined)
    assert.equal(primaryRepository('admin', undefined), undefined)
  })

  test('half a configuration is refused with both values named', () => {
    /*
     * `ZEUS_PRIMARY_REGISTRY_HOST` without a namespace would otherwise produce
     * `ccr.ccs.tencentyun.com/undefined/admin`, which pushes successfully on a
     * registry that accepts it and reads as a working repository.
     */
    const status = registryStatus({ ZEUS_PRIMARY_REGISTRY_HOST: 'ccr.ccs.tencentyun.com' })
    assert.equal(status.primary.configured, false)
    assert.equal(status.primary.invalid, true)
    assert.match(status.primary.why, /both/)
    assert.match(status.primary.why, /namespace=null/)
  })

  test('a namespace containing a slash is refused, because it is a repository', () => {
    const status = registryStatus({
      ZEUS_PRIMARY_REGISTRY_HOST: 'ccr.ccs.tencentyun.com',
      ZEUS_PRIMARY_NAMESPACE: 'zeus123/zeus',
    })
    assert.equal(status.primary.invalid, true)
    assert.match(status.primary.why, /contains a slash/)
  })
})

describe('the archive', () => {
  test('on by default, at the owner the release always used', () => {
    const config = archiveConfig({})
    assert.equal(archiveRepository('admin', config), 'ghcr.io/baicie/zeus-admin')
  })

  test('turning it off is a configured word, and reported as off', () => {
    /*
     * `ZEUS_ARCHIVE=none` and "no archive configured" are different decisions
     * with the same consequence — no public copy exists — and a report has to
     * be able to say which was made.
     */
    assert.equal(archiveConfig({ ZEUS_ARCHIVE: 'none' }), undefined)
    assert.deepEqual(registryStatus({ ZEUS_ARCHIVE: 'none' }).archive, {
      configured: false,
      disabled: true,
    })
  })

  test('an explicit undefined means off, and an omitted argument means the environment', () => {
    /*
     * The bug this pins: `archiveRepository(product, config = archiveConfig())`
     * re-evaluated the default when the caller passed `undefined` — which is
     * exactly what "archiving is off" produces — so turning the archive off
     * returned the archive anyway.
     */
    assert.equal(archiveRepository('admin', undefined), undefined)
    assert.equal(archiveRepository('admin'), 'ghcr.io/baicie/zeus-admin')
  })

  test('the archive can be moved to another registry', () => {
    const config = archiveConfig({
      ZEUS_ARCHIVE_REGISTRY_HOST: 'mirror.example.com',
      ZEUS_ARCHIVE_OWNER: 'someone',
    })
    assert.equal(archiveRepository('ai-host', config), 'mirror.example.com/someone/zeus-ai-host')
  })
})

describe('which registry a deployment pulls from', () => {
  test('the primary', () => {
    assert.equal(pullRepository('admin', tcr), 'ccr.ccs.tencentyun.com/zeus123/admin')
  })

  test('the archive when the deploying host asks for it', () => {
    assert.equal(pullRepository('admin', { ...tcr, ZEUS_IMAGE_SOURCE: 'archive' }), 'ghcr.io/baicie/zeus-admin')
  })

  test('asking for the archive with archiving off throws rather than falling back', () => {
    /*
     * The silent alternative — fall back to the primary — is the failure that
     * reads as success: the plan is built, the deploy starts, and the pull goes
     * to a registry this host chose the archive to avoid.
     */
    assert.throws(
      () => pullRepository('admin', { ...tcr, ZEUS_ARCHIVE: 'none', ZEUS_IMAGE_SOURCE: 'archive' }),
      /archiving is off/,
    )
  })

  test('asking for the primary with none configured throws', () => {
    assert.throws(() => pullRepository('admin', { ZEUS_ARCHIVE: 'none' }), /no primary registry is configured/)
  })
})

describe('the identity a record names', () => {
  test('the primary when there is one', () => {
    assert.equal(identityRepository('admin', tcr), 'ccr.ccs.tencentyun.com/zeus123/admin')
  })

  test('the archive when there is no primary', () => {
    assert.equal(identityRepository('admin', {}), 'ghcr.io/baicie/zeus-admin')
  })

  test('a bare product name when nothing is configured at all', () => {
    /*
     * A build record written on a machine with no registry configured still has
     * to say something. `zeus-admin` is not a pullable reference, and it is not
     * pretending to be one — which is why `imageDigest` is null on that path.
     */
    assert.equal(identityRepository('admin', { ZEUS_ARCHIVE: 'none' }), 'zeus-admin')
  })
})
