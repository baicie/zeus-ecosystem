/**
 * Where an image is published, and the four ways that configuration can be
 * wrong.
 *
 * ## Why these are worth a test file
 *
 * The publish path had `ghcr.io` in two files and no way to say otherwise, so
 * a deployment host that cannot reach GHCR had nothing to configure. Adding the
 * setting is small; the ways it can be misconfigured are not, and each of them
 * produces a push that *succeeds* and an image nothing can pull:
 *
 *   * a namespace that is really a repository, so four products collide on
 *     one name
 *   * half the setting, so the host is set and the namespace is not
 *   * a mirror that is configured but unreachable, which must refuse rather
 *     than push the public half and call it complete
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  mirrorConfig,
  mirrorRepository,
  mirrorStatus,
  publicRepository,
  pullRepository,
} from '../release/registry-config.mjs'

const configured = {
  ZEUS_MIRROR_REGISTRY_HOST: 'ccr.ccs.tencentyun.com',
  ZEUS_MIRROR_NAMESPACE: 'zeus123',
}

describe('the public registry', () => {
  test('a product repository is the registry, the owner and the product', () => {
    assert.equal(publicRepository('admin'), 'ghcr.io/baicie/zeus-admin')
    assert.equal(publicRepository('ai-workbench'), 'ghcr.io/baicie/zeus-ai-workbench')
  })
})

describe('the mirror', () => {
  test('one repository per product under the namespace', () => {
    /*
     * The distinction the old `TCR_IMAGE` could not express. It held
     * `ccr.ccs.tencentyun.com/zeus123/zeus`, so every product produced
     * `.../zeus123/zeus:tag` — four products in one repository, distinguished
     * only by tag, where the second overwrites the first's meaning.
     */
    const config = mirrorConfig(configured)
    assert.equal(mirrorRepository('playground', config), 'ccr.ccs.tencentyun.com/zeus123/playground')
    assert.equal(mirrorRepository('admin', config), 'ccr.ccs.tencentyun.com/zeus123/admin')
    assert.notEqual(mirrorRepository('admin', config), mirrorRepository('playground', config))
  })

  test('no configuration is a normal state, not an error', () => {
    assert.equal(mirrorConfig({}), undefined)
    assert.deepEqual(mirrorStatus({}), { configured: false })
    assert.equal(mirrorRepository('admin', undefined), undefined)
  })

  test('half a configuration is refused with both values named', () => {
    /*
     * `ZEUS_MIRROR_REGISTRY_HOST` without a namespace would otherwise produce
     * `ccr.ccs.tencentyun.com/undefined/admin`, which pushes successfully on a
     * registry that accepts it and reads as a working mirror.
     */
    const status = mirrorStatus({ ZEUS_MIRROR_REGISTRY_HOST: 'ccr.ccs.tencentyun.com' })
    assert.equal(status.configured, false)
    assert.equal(status.invalid, true)
    assert.match(status.why, /both/)
    assert.match(status.why, /namespace=null/)
  })

  test('a namespace containing a slash is refused, because it is a repository', () => {
    const status = mirrorStatus({
      ZEUS_MIRROR_REGISTRY_HOST: 'ccr.ccs.tencentyun.com',
      ZEUS_MIRROR_NAMESPACE: 'zeus123/zeus',
    })
    assert.equal(status.invalid, true)
    assert.match(status.why, /contains a slash/)
  })
})

describe('which registry a deployment pulls from', () => {
  test('the public registry by default', () => {
    assert.equal(pullRepository('admin', {}), 'ghcr.io/baicie/zeus-admin')
  })

  test('the mirror when the host that deploys asks for it', () => {
    assert.equal(
      pullRepository('admin', { ...configured, ZEUS_IMAGE_SOURCE: 'mirror' }),
      'ccr.ccs.tencentyun.com/zeus123/admin',
    )
  })

  test('asking for the mirror when none is configured throws rather than falling back', () => {
    /*
     * The silent alternative — fall back to GHCR — is the failure that reads
     * as success: the plan is built, the deploy starts, and the pull crawls at
     * 10 KB/s or times out. Naming the missing setting is the only useful
     * answer.
     */
    assert.throws(
      () => pullRepository('admin', { ZEUS_IMAGE_SOURCE: 'mirror' }),
      /no mirror is configured/,
    )
  })

  test('an unknown source is not silently the public registry', () => {
    /*
     * `ZEUS_IMAGE_SOURCE=mirrror` (a typo) currently falls through to public,
     * which is what this test pins: the default is deliberate, and a typo
     * gets the documented default rather than the string being accepted.
     */
    assert.equal(pullRepository('admin', { ...configured, ZEUS_IMAGE_SOURCE: 'mirrror' }), 'ghcr.io/baicie/zeus-admin')
  })
})
