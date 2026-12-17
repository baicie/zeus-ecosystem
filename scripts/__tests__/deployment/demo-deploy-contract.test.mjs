import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
  imageDigestFromRepoDigests,
  parseRuntimeEnv,
  standbyFor,
  validateRequest,
} from '../../deployment/demo-deploy.mjs'

const SHA = 'a'.repeat(40)
const DIGEST = `sha256:${'b'.repeat(64)}`
const REFERENCE = `ccr.ccs.tencentyun.com/zeus123/playground@${DIGEST}`

function request(overrides = {}) {
  return {
    unit: 'playground',
    product: 'playground',
    commit: SHA,
    digest: DIGEST,
    imageReference: REFERENCE,
    runId: 100,
    rollbackAllowed: true,
    ...overrides,
  }
}

test('a complete request is accepted', () => {
  assert.doesNotThrow(() => validateRequest(request()))
})

test('a request whose image reference disagrees with the digest is refused', () => {
  assert.throws(
    () => validateRequest(request({ imageReference: `${REFERENCE}x` })),
    /must end with the supplied digest/,
  )
})

test('an unknown unit is refused', () => {
  assert.throws(() => validateRequest(request({ unit: 'ai-host' })), /unknown unit/)
})

test('a non-SHA commit is refused', () => {
  assert.throws(() => validateRequest(request({ commit: 'abc123' })), /40-character SHA/)
})

test('a non-positive run id is refused', () => {
  assert.throws(() => validateRequest(request({ runId: 0 })), /positive integer/)
})

test('a candidate request needs its expected host baseline', () => {
  assert.throws(
    () => validateRequest(request({ candidateId: DIGEST })),
    /expected host baseline/,
  )
  assert.doesNotThrow(() =>
    validateRequest(
      request({
        candidateId: DIGEST,
        expected: { candidateId: null, digest: null },
      }),
    ),
  )
})

test('a malformed expected candidate or digest is refused', () => {
  assert.throws(
    () =>
      validateRequest(
        request({ candidateId: DIGEST, expected: { candidateId: 'old', digest: null } }),
      ),
    /expected\.candidateId/,
  )
  assert.throws(
    () =>
      validateRequest(
        request({ candidateId: DIGEST, expected: { candidateId: null, digest: 'old' } }),
      ),
    /expected\.digest/,
  )
})

test('runtime env parsing keeps values and drops quotes', () => {
  const values = parseRuntimeEnv(`
    ZEUS_ADMIN_PORT=8080
    ZEUS_AI_TENANTS='[{"id":"x"}]'
    # comment
    EMPTY=
  `)
  assert.equal(values.ZEUS_ADMIN_PORT, '8080')
  assert.equal(values.ZEUS_AI_TENANTS, '[{"id":"x"}]')
  assert.equal(values.EMPTY, '')
})

test('a digest-pinned repository digest is recognised', () => {
  assert.deepEqual(imageDigestFromRepoDigests([REFERENCE, 'unrelated']), {
    reference: REFERENCE,
    digest: DIGEST,
  })
  assert.equal(imageDigestFromRepoDigests(['repo:tag']), undefined)
})

test('only production AI gets a separate loopback standby matching Caddy', () => {
  const primary = { unit: 'ai', container: 'workbench', project: 'ai', port: 8083 }
  for (const unit of ['admin', 'playground']) {
    assert.equal(standbyFor({ ...primary, unit }), null)
  }
  assert.equal(standbyFor({ ...primary, port: 12345 }), null)
  const standby = standbyFor(primary)
  assert.notEqual(standby.project, primary.project)
  assert.notEqual(standby.container, primary.container)
  assert.notEqual(standby.port, primary.port)
  const proxy = readFileSync('infra/deployment/production/ai/reverse-proxy.caddy', 'utf8')
  assert.ok(proxy.includes(`reverse_proxy 127.0.0.1:${primary.port} 127.0.0.1:${standby.port}`))
  assert.match(proxy, /lb_policy first/)
  assert.match(proxy, /lb_try_duration [1-9]/)
})
