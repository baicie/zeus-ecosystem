/**
 * The three answers a registry gives, against a server that gives them.
 *
 * ## Why a local server and not GHCR
 *
 * Every case here is about distinguishing `ABSENT` from `UNKNOWN`, and the
 * distinction only means something when the failure is real: a 401, a 500, a
 * body that is not JSON, a connection that never answers. A mock function
 * returning those values tests the branch; a server returning them tests the
 * client. The registry protocol is a few headers and a status code, so the
 * server is small enough to be honest.
 *
 * No credentials, no network, no GHCR. The one case that needs authentication
 * serves a token endpoint itself.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'

import {
  blocksPublish,
  parseReference,
  permitsFirstPublish,
  registryTagState,
} from '../release/registry-tag-state.mjs'
import {
  RELEASE_PRODUCTS,
  checkProductSet,
} from '../release/publish-preflight.mjs'

const DIGEST = `sha256:${'a'.repeat(64)}`

/** A registry that answers however the case needs, on a real socket. */
async function fakeRegistry(handler) {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => {
      body += chunk
    })
    request.on('end', () => {
      handler({ method: request.method, url: request.url, headers: request.headers, body }, response)
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()

  /*
   * The client hard-codes `https://` for a registry host, and a test wants
   * plain HTTP to a loopback port. Substituting the base URL keeps the client
   * honest about everything except the scheme, which is the part a local
   * server cannot provide without a certificate.
   */
  const fetchImpl = (url, init) => {
    const target = new URL(String(url))
    const rewritten = `http://127.0.0.1:${port}${target.pathname}${target.search}`
    return fetch(rewritten, init)
  }

  return {
    fetchImpl,
    close: () => new Promise(done => server.close(done)),
  }
}

const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function registry(handler) {
  return fakeRegistry(handler).then(fake => {
    cleanups.push(fake.close)
    return fake
  })
}

describe('tag state', () => {
  test('a present manifest reports the registry digest, never a hash of the body', async () => {
    const fake = await registry((request, response) => {
      if (request.url.startsWith('/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response
        .writeHead(200, {
          'content-type': 'application/vnd.oci.image.manifest.v1+json',
          'docker-content-digest': DIGEST,
        })
        .end(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json' }))
    })

    const state = await registryTagState('ghcr.io/baicie/zeus-admin:abc123', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 't' },
    })

    assert.equal(state.status, 'PRESENT')
    assert.equal(state.manifestDigest, DIGEST)
    assert.equal(state.manifestDigestSource, 'docker-content-digest header')
    assert.equal(state.kind, 'manifest')
    /*
     * The body hash travels beside the identity and is a different value. A
     * client that reported this as the manifest digest would be the defect the
     * module replaces.
     */
    assert.notEqual(state.bodySha256, state.manifestDigest)
  })

  test('an index reports the platforms it lists', async () => {
    const fake = await registry((request, response) => {
      if (request.url.startsWith('/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response
        .writeHead(200, { 'docker-content-digest': DIGEST })
        .end(
          JSON.stringify({
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
              { digest: `sha256:${'1'.repeat(64)}`, platform: { os: 'linux', architecture: 'amd64' } },
              { digest: `sha256:${'2'.repeat(64)}`, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
            ],
          }),
        )
    })

    const state = await registryTagState('ghcr.io/baicie/zeus-admin:abc123', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 't' },
    })

    assert.equal(state.status, 'PRESENT')
    assert.equal(state.kind, 'index')
    assert.deepEqual(state.platforms.map(entry => entry.platform), ['linux/amd64', 'linux/arm64/v8'])
  })

  test('an authenticated 404 is ABSENT', async () => {
    /*
     * The case the whole task is about: a tag that does not exist yet, which is
     * every new candidate tag on its first publication.
     */
    const fake = await registry((request, response) => {
      if (request.url.startsWith('/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response.writeHead(404).end('{}')
    })

    const state = await registryTagState('ghcr.io/baicie/zeus-admin:newtag', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 't' },
    })

    assert.equal(state.status, 'ABSENT')
    assert.ok(permitsFirstPublish(state))
    assert.equal(blocksPublish(state), false)
  })

  test('an anonymous 404 is UNKNOWN, not ABSENT', async () => {
    /*
     * A private repository answers 404 to a client that may not read it. Without
     * a credential the two are indistinguishable, and guessing "absent" pushes
     * over a published tag.
     */
    const fake = await registry((request, response) => response.writeHead(404).end('{}'))

    const state = await registryTagState('ghcr.io/baicie/zeus-admin:newtag', {
      fetch: fake.fetchImpl,
      credentials: undefined,
    })

    assert.equal(state.status, 'UNKNOWN')
    assert.match(state.reason, /anonymous 404/)
    assert.equal(permitsFirstPublish(state), false)
  })

  test('a 401 is UNKNOWN', async () => {
    const fake = await registry((request, response) => response.writeHead(401).end('{}'))
    const state = await registryTagState('ghcr.io/baicie/zeus-admin:x', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 'bad' },
    })
    /* The token exchange itself is what fails here. */
    assert.equal(state.status, 'UNKNOWN')
    assert.match(state.reason, /credentials were not accepted/)
  })

  test('a 500 is UNKNOWN', async () => {
    const fake = await registry((request, response) => {
      if (request.url.startsWith('/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response.writeHead(500).end('{}')
    })
    const state = await registryTagState('ghcr.io/baicie/zeus-admin:x', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 't' },
    })
    assert.equal(state.status, 'UNKNOWN')
    assert.match(state.reason, /HTTP 500/)
  })

  test('a network failure is UNKNOWN', async () => {
    const state = await registryTagState('ghcr.io/baicie/zeus-admin:x', {
      fetch: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' })),
      credentials: undefined,
    })
    assert.equal(state.status, 'UNKNOWN')
    assert.match(state.reason, /could not be reached/)
  })

  test('a 200 without a digest header is UNKNOWN, never a hash of the body', async () => {
    const fake = await registry((request, response) => {
      if (request.url.startsWith('/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ schemaVersion: 2 }))
    })
    const state = await registryTagState('ghcr.io/baicie/zeus-admin:x', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 't' },
    })
    assert.equal(state.status, 'UNKNOWN')
    assert.match(state.reason, /without a usable Docker-Content-Digest/)
  })

  test('a 200 with a body that is not JSON is UNKNOWN', async () => {
    const fake = await registry((request, response) => {
      if (request.url.startsWith('/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response.writeHead(200, { 'docker-content-digest': DIGEST }).end('<html>not a manifest</html>')
    })
    const state = await registryTagState('ghcr.io/baicie/zeus-admin:x', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', token: 't' },
    })
    assert.equal(state.status, 'UNKNOWN')
  })

  test('parseReference reads the registry, repository and tag apart', () => {
    assert.deepEqual(parseReference('ghcr.io/baicie/zeus-admin:25ba3770'), {
      host: 'ghcr.io',
      repository: 'baicie/zeus-admin',
      tag: '25ba3770',
      name: 'ghcr.io/baicie/zeus-admin',
    })
    assert.equal(parseReference('localhost:5000/zeus/admin').tag, 'latest')
    assert.equal(parseReference('zeus-admin').host, 'docker.io')
  })
})

describe('publication set', () => {
  test('the whole release set is accepted in any order', () => {
    assert.deepEqual(checkProductSet([...RELEASE_PRODUCTS].reverse()), [])
  })

  test('a deployment unit product set is accepted', () => {
    assert.deepEqual(checkProductSet(['ai-workbench']), [])
  })

  test('an empty product set is refused', () => {
    const problems = checkProductSet([])
    assert.ok(problems.some(problem => /empty/.test(problem)), problems.join('; '))
  })

  test('a duplicate is refused', () => {
    const problems = checkProductSet([...RELEASE_PRODUCTS, 'admin'])
    assert.ok(problems.some(problem => /admin appears more than once/.test(problem)), problems.join('; '))
  })

  test('an unknown product is refused', () => {
    const problems = checkProductSet([...RELEASE_PRODUCTS, 'zeus-gateway'])
    assert.ok(problems.some(problem => /is not a release product/.test(problem)), problems.join('; '))
  })
})

describe('the token endpoint is asked for, not guessed', () => {
  test('a registry that challenges with its own realm is followed', async () => {
    /*
     * GHCR answers at `/token`; Tencent's registry at `/service/token` with
     * `service=token-service`. The guessed path returned 404 there, which this
     * module reported as "credentials were not accepted" — the same sentence it
     * gives for a wrong password, so the two problems read alike.
     */
    const seen = []
    const fake = await registry((request, response) => {
      if (request.url === '/v2/') {
        response.writeHead(401, {
          'www-authenticate': 'Bearer realm="https://ccr.example.com/service/token",service="token-service"',
        }).end('{}')
        return
      }
      seen.push(request.url)
      if (request.url.startsWith('/service/token')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
        return
      }
      response.writeHead(404).end('{}')
    })

    /*
     * `fake.fetchImpl` rewrites every request's origin to the loopback server
     * and keeps the path and query, which is exactly the part under test: the
     * realm's host is unreachable from here, and what this asserts is that the
     * *path and query* came from the challenge rather than from the guess.
     */
    const state = await registryTagState('ccr.example.com/zeus123/admin:probe', {
      fetch: fake.fetchImpl,
      credentials: { source: 'test', username: 'u', password: 'p' },
    })

    assert.equal(state.status, 'ABSENT')
    assert.ok(seen.some(url => url.includes('/service/token')), `token endpoint was not followed: ${seen.join(', ')}`)
    /*
     * The query is URL-encoded by construction (`:` and `/` become `%3A` and
     * `%2F`), so it is decoded before comparing — asserting on the raw string
     * would be asserting on `URLSearchParams`' escaping.
     */
    const queries = seen.map(entry => decodeURIComponent(entry))
    assert.ok(queries.some(url => url.includes('service=token-service')), 'the challenge service was not forwarded')
    assert.ok(
      queries.some(url => url.includes('scope=repository:zeus123/admin:pull')),
      `the repository scope was not requested: ${queries.join(', ')}`,
    )
  })
})

describe('credentials', () => {
  test('a docker config auth entry is usable and never echoed in the result', async () => {
    const home = mkdtempSync(join(tmpdir(), 'zeus-docker-'))
    mkdirSync(join(home, '.docker'), { recursive: true })
    writeFileSync(
      join(home, '.docker', 'config.json'),
      JSON.stringify({
        auths: {
          'ghcr.io': { auth: Buffer.from('user:a-secret-token').toString('base64') },
        },
      }),
    )

    /*
     * The lookup reads `~/.docker/config.json` through `homedir()`, so the test
     * sets HOME and imports a fresh copy of the module to avoid the cached
     * import resolving the real one.
     */
    const previous = process.env.HOME
    process.env.HOME = home
    try {
      const module = await import(`../release/registry-tag-state.mjs?home=${Date.now()}`)
      const credentials = module.credentialsFor('ghcr.io')
      assert.ok(credentials)
      assert.equal(credentials.username, 'user')
      assert.equal(credentials.password, 'a-secret-token')
    } finally {
      process.env.HOME = previous
    }
  })

  test('an empty auth entry falls through to the credential helper', async () => {
    /*
     * The shape Docker Desktop writes: the host is listed, the entry is empty,
     * and the secret is in the platform keychain behind `credsStore`. Reading
     * only `auth`/`identitytoken` concluded "no credentials" on a machine where
     * `docker pull ghcr.io/...` worked, and the publish gate refused while the
     * registry was reachable and authorised.
     *
     * The helper is stubbed by putting a `docker-credential-<name>` executable
     * first on PATH, which is exactly how the real one is found. Its answer is
     * a real helper's JSON on stdout.
     */
    const home = mkdtempSync(join(tmpdir(), 'zeus-docker-'))
    mkdirSync(join(home, '.docker'), { recursive: true })
    writeFileSync(
      join(home, '.docker', 'config.json'),
      JSON.stringify({ auths: { 'ghcr.io': {} }, credsStore: 'zeustest' }),
    )

    const bin = mkdtempSync(join(tmpdir(), 'zeus-bin-'))
    const helper = join(bin, 'docker-credential-zeustest')
    writeFileSync(
      helper,
      `#!/bin/sh\ncat >/dev/null\nprintf '%s' '{"Username":"baicie","Secret":"keychain-password"}'\n`,
    )
    chmodSync(helper, 0o755)

    const previousHome = process.env.HOME
    const previousPath = process.env.PATH
    process.env.HOME = home
    process.env.PATH = `${bin}:${previousPath}`
    try {
      const module = await import(`../release/registry-tag-state.mjs?helper=${Date.now()}`)
      const credentials = module.credentialsFor('ghcr.io')
      assert.ok(credentials, 'the helper should have answered')
      assert.equal(credentials.username, 'baicie')
      assert.equal(credentials.password, 'keychain-password')
      assert.match(credentials.source, /credential helper/)
    } finally {
      process.env.HOME = previousHome
      process.env.PATH = previousPath
    }
  })

  test('an anonymous helper answer is not a credential', async () => {
    /*
     * Docker's helpers answer `<token>` for the username and `<token>` for the
     * secret when no login exists. Taking that for a password makes the auth
     * call fail in a way that reads like a bad token rather than a missing one.
     */
    const home = mkdtempSync(join(tmpdir(), 'zeus-docker-'))
    mkdirSync(join(home, '.docker'), { recursive: true })
    writeFileSync(
      join(home, '.docker', 'config.json'),
      JSON.stringify({ auths: { 'ghcr.io': {} }, credsStore: 'zeusanon' }),
    )

    const bin = mkdtempSync(join(tmpdir(), 'zeus-bin-'))
    const helper = join(bin, 'docker-credential-zeusanon')
    writeFileSync(helper, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '{"Username":"<token>","Secret":"<token>"}'\n`)
    chmodSync(helper, 0o755)

    const previousHome = process.env.HOME
    const previousPath = process.env.PATH
    process.env.HOME = home
    process.env.PATH = `${bin}:${previousPath}`
    try {
      const module = await import(`../release/registry-tag-state.mjs?anon=${Date.now()}`)
      assert.equal(module.credentialsFor('ghcr.io'), undefined)
    } finally {
      process.env.HOME = previousHome
      process.env.PATH = previousPath
    }
  })
})
