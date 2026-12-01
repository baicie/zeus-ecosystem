/**
 * Which nginx contract an image needs, read from the image.
 *
 * ## Why this is tested without Docker
 *
 * The decision is a pure function of the image's filesystem, and the Docker
 * call is the way it is read. Injecting the reader lets these cases cover the
 * three answers the probe can give — including the one no image on this host
 * produces — without building four images to exercise three branches.
 *
 * The probe itself is exercised against the real images by the isolation
 * matrix, which is where an image that answers differently from what it does
 * would show up.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  NGINX_CONTRACT,
  nginxContractOf,
  playgroundComposeFiles,
} from '../../deployment/playground-nginx-contract.mjs'

function reader(stdout, status = 0) {
  return () => ({ status, stdout, stderr: status === 0 ? '' : 'boom' })
}

describe('reading the contract', () => {
  test('an image with a templates directory renders its own configuration', () => {
    const result = nginxContractOf('img', { docker: reader('TEMPLATE\n') })
    assert.equal(result.contract, NGINX_CONTRACT.TEMPLATE)
  })

  test('an image with its own default.conf is mounted, not rendered', () => {
    const result = nginxContractOf('img', { docker: reader('MOUNT\n') })
    assert.equal(result.contract, NGINX_CONTRACT.MOUNT)
  })

  test('an image with neither still needs the mount', () => {
    /*
     * The production Playground image on this host has an empty
     * `/etc/nginx/conf.d` and no templates: without the mount it starts nginx
     * with no server blocks and the health check never passes. MOUNT is the
     * only contract that can make it serve.
     */
    const result = nginxContractOf('img', { docker: reader('NONE\n') })
    assert.equal(result.contract, NGINX_CONTRACT.MOUNT)
    assert.match(result.why, /neither a template nor a default\.conf/)
  })

  test('an image that cannot be run is an error, not a default', () => {
    assert.throws(
      () => nginxContractOf('img', { docker: reader('', 125) }),
      /cannot read the nginx contract/,
    )
  })

  test('an answer this does not understand is an error', () => {
    assert.throws(() => nginxContractOf('img', { docker: reader('maybe\n') }), /answered/)
  })
})

describe('the compose files for a contract', () => {
  const base = '/repo/infra/deployment/production/playground/compose.yml'

  test('a renderer gets the base file alone', () => {
    assert.deepEqual(playgroundComposeFiles(base, NGINX_CONTRACT.TEMPLATE), [base])
  })

  test('a mount image gets the base and the override, in that order', () => {
    /*
     * Order matters: the override is a partial document that adds one volume,
     * and compose merges it over the file before it.
     */
    const files = playgroundComposeFiles(base, NGINX_CONTRACT.MOUNT)
    assert.equal(files.length, 2)
    assert.equal(files[0], base)
    assert.equal(files[1], '/repo/infra/deployment/production/playground/compose.legacy-nginx.yml')
  })
})
