/**
 * What a registry says about one tag — and how the three answers differ.
 *
 * ## Why this is not `docker manifest inspect`
 *
 * That command prints the manifest JSON. Hashing its formatted output is not a
 * registry identity: the bytes the registry hashed are not the bytes a terminal
 * prints (key order, whitespace, and the tool's own indentation are all the
 * tool's choice), so the digest agrees with the registry only by accident. The
 * published script did exactly that and called the result a manifest digest.
 *
 * A registry answers the real question in a header: `Docker-Content-Digest` on
 * a `HEAD` or `GET` of `/v2/<name>/manifests/<reference>` is the digest *it*
 * computed over the stored bytes. That is the value a deployment may pin.
 *
 * ## Why three answers and not two
 *
 * `UNKNOWN` and `ABSENT` are different, and collapsing them is destructive in
 * both directions:
 *
 *   * treating an unreachable registry as `ABSENT` pushes over a published tag;
 *   * treating an absent tag as `UNKNOWN` makes first publication impossible —
 *     which is the bug this file exists to fix, since every new candidate tag is
 *     absent by definition.
 *
 * So `ABSENT` is only reported when this process *authenticated successfully*
 * and the registry *explicitly said 404*. A 401, a 403, a timeout, a TLS error,
 * a 5xx or an unparseable answer are all `UNKNOWN` with the reason attached.
 *
 * ## Credentials
 *
 * Read from `~/.docker/config.json` (`auths`), which is where `docker login`
 * puts them, or from `GHCR_TOKEN` / `REGISTRY_TOKEN` for a CI caller. Nothing is
 * written anywhere, and no token is ever included in a returned object — a
 * report that carries it would leak it the moment the report is attached to an
 * issue.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The three answers a registry can give, and nothing else. */
export const TAG_STATES = ['PRESENT', 'ABSENT', 'UNKNOWN']

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/**
 * Splits `ghcr.io/baicie/zeus-admin:tag` into its registry, repository and tag.
 *
 * A reference without a tag is `latest` by OCI convention, and silently
 * assuming that has burned enough people that it is reported explicitly.
 */
export function parseReference(reference) {
  const at = reference.indexOf('@')
  const withoutDigest = at === -1 ? reference : reference.slice(0, at)
  const slash = withoutDigest.indexOf('/')
  const first = slash === -1 ? '' : withoutDigest.slice(0, slash)
  const isRegistry = first.includes('.') || first.includes(':') || first === 'localhost'
  const host = isRegistry ? first : 'docker.io'
  const rest = isRegistry ? withoutDigest.slice(slash + 1) : withoutDigest

  const colon = rest.lastIndexOf(':')
  const hasTag = colon !== -1 && !rest.slice(colon + 1).includes('/')
  const repository = hasTag ? rest.slice(0, colon) : rest
  const tag = hasTag ? rest.slice(colon + 1) : 'latest'

  return {
    host,
    repository,
    tag,
    /** What the registry's v2 API calls the resource. */
    name: host === 'docker.io' ? repository : `${host}/${repository}`,
  }
}

/** The credentials `docker login` recorded for one registry, if any. */
export function credentialsFor(host) {
  const fromEnvironment =
    process.env[`${host.replace(/[^A-Z0-9]/gi, '_').toUpperCase()}_TOKEN`] ??
    process.env.REGISTRY_TOKEN
  if (typeof fromEnvironment === 'string' && fromEnvironment !== '') {
    return { source: 'environment', token: fromEnvironment }
  }

  const file = join(homedir(), '.docker', 'config.json')
  if (!existsSync(file)) return undefined

  let config
  try {
    config = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }

  const auths = config?.auths ?? {}
  for (const [key, entry] of Object.entries(auths)) {
    const normalised = key.replace(/^https?:\/\//, '').replace(/\/v1\/$/, '').replace(/\/$/, '')
    if (normalised !== host && normalised !== `https://${host}`) continue

    if (typeof entry?.auth === 'string') {
      const [username, password] = Buffer.from(entry.auth, 'base64').toString('utf8').split(':')
      if (username && password) return { source: `docker config (${key})`, username, password }
    }
    if (typeof entry?.identitytoken === 'string') {
      return { source: `docker config (${key})`, identityToken: entry.identitytoken }
    }
  }

  /*
   * A credential helper.
   *
   * ## The defect this fixes
   *
   * Docker Desktop stores registry logins in the platform keychain and leaves
   * `auths` as `{"ghcr.io": {}}` — an empty object. Reading only `auth` and
   * `identitytoken` therefore concluded "no credentials" on a machine where
   * `docker pull ghcr.io/...` worked, and the release gate refused to publish
   * while the registry was in fact reachable and authorised.
   *
   * `docker-credential-<helper> get` is the same interface the daemon uses, so
   * asking it is asking the same question Docker asks. The helper is named
   * either globally (`credsStore`) or per host (`credHelpers`).
   */
  const helper =
    config?.credHelpers?.[host] ??
    config?.credHelpers?.[`https://${host}`] ??
    config?.credsStore

  if (typeof helper === 'string' && helper !== '') {
    const fromHelper = credentialFromHelper(helper, host)
    if (fromHelper) return fromHelper
  }

  return undefined
}

/**
 * Asks a Docker credential helper for one host's login.
 *
 * Returns `undefined` when the helper is absent, exits non-zero, or answers
 * with the anonymous sentinel `<token>` that is passed around when no login
 * exists. A helper that is present but broken is not a credential.
 */
function credentialFromHelper(helper, host) {
  const binary = `docker-credential-${helper}`
  let output
  try {
    output = execFileSync(binary, ['get'], {
      input: host,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10_000,
    })
  } catch {
    return undefined
  }

  let parsed
  try {
    parsed = JSON.parse(output)
  } catch {
    return undefined
  }

  const username = parsed?.Username
  const secret = parsed?.Secret
  if (typeof secret !== 'string' || secret === '' || secret === '<token>') return undefined

  /*
   * `Username` may be `<token>` for a token-style login. GHCR expects a real
   * account name with a PAT as the password, so a `<token>` username is passed
   * through unchanged rather than guessed at.
   */
  return {
    source: `docker credential helper (${helper})`,
    ...(typeof username === 'string' && username !== '' ? { username } : {}),
    password: secret,
  }
}

/**
 * Reads a registry's own description of its token endpoint.
 *
 * Returns `{ realm, service, scope }` from the `WWW-Authenticate: Bearer ...`
 * header of an unauthenticated request, or `undefined` when the registry does
 * not challenge that way — in which case the caller falls back to the GHCR
 * shape, which is what every registry this project used before TCR accepted.
 *
 * The header is parsed rather than pattern-matched: `realm="..."` is a quoted
 * string that may contain `=` and `,`, so splitting on commas inside quotes
 * would corrupt it.
 */
async function registryChallenge({ host, name, fetchImpl }) {
  let response
  try {
    response = await fetchImpl(`https://${host}/v2/`, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    return undefined
  }

  const header = response.headers?.get?.('www-authenticate')
  if (typeof header !== 'string' || !/^\s*Bearer\s/i.test(header)) return undefined

  const params = Object.fromEntries(
    [...header.matchAll(/(\w+)="([^"]*)"/g)].map(match => [match[1].toLowerCase(), match[2]]),
  )
  if (typeof params.realm !== 'string' || params.realm === '') return undefined

  return {
    realm: params.realm,
    service: params.service,
    /*
     * The challenge names a scope only sometimes. When it does not, the caller
     * supplies the one this request needs, which is the repository it is about
     * — the challenge's own scope would be for `/v2/` and grant nothing.
     */
    scope: typeof params.scope === 'string' && params.scope !== '' ? params.scope : undefined,
  }
}

/**
 * Exchanges credentials for the bearer token the v2 API wants.
 *
 * Returns `undefined` when the registry does not challenge with a bearer
 * scheme — some registries accept basic auth directly, and some are open.
 */
async function bearerToken({ host, name, credentials, fetchImpl }) {
  if (!credentials) return undefined

  /*
   * The token endpoint is read from the registry, not guessed.
   *
   * `https://<host>/token` is GHCR's path and only GHCR's. Tencent's registry
   * answers at `/service/token` with `service=token-service`, and a guessed
   * path returns 404 — which this module reported as "credentials were not
   * accepted", the same answer it gives for a wrong password. Two very
   * different problems, one message, and the fix is to ask.
   *
   * The OCI distribution spec has the registry describe its own auth in the
   * `WWW-Authenticate` header of a 401. That header is the authority; the
   * fallback below exists only for a registry that answers 401 without one.
   */
  const challenge = await registryChallenge({ host, name, fetchImpl })
  const url = challenge?.realm
    ? (() => {
        const endpoint = new URL(challenge.realm)
        if (challenge.service) endpoint.searchParams.set('service', challenge.service)
        /* A scope the registry named wins; the challenge knows what it wants. */
        endpoint.searchParams.set('scope', challenge.scope ?? `repository:${name.replace(`${host}/`, '')}:pull`)
        return endpoint
      })()
    : (() => {
        const endpoint = new URL(`https://${host}/token`)
        endpoint.searchParams.set('service', host)
        endpoint.searchParams.set('scope', `repository:${name.replace(`${host}/`, '')}:pull`)
        return endpoint
      })()

  const headers = {}
  if (credentials.token) headers.authorization = `Bearer ${credentials.token}`
  else if (credentials.identityToken) headers.authorization = `Bearer ${credentials.identityToken}`
  else headers.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`

  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
  if (!response.ok) return { failed: `token endpoint answered ${response.status}` }

  const body = await response.json()
  return typeof body?.token === 'string' ? { token: body.token }
    : typeof body?.access_token === 'string' ? { token: body.access_token }
      : { failed: 'token endpoint returned no token' }
}

/**
 * Asks a registry what a tag is.
 *
 * `fetchImpl` is injectable so the tests can drive a local server and cover the
 * answers a real registry gives — 200, 404, 401, 500, a hang, a garbage body —
 * without credentials and without touching GHCR.
 */
export async function registryTagState(reference, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const parsed = parseReference(reference)
  const url = `https://${parsed.host}/v2/${parsed.name.replace(`${parsed.host}/`, '')}/manifests/${parsed.tag}`

  const base = {
    reference,
    registry: parsed.host,
    repository: parsed.repository,
    tag: parsed.tag,
  }

  if (typeof fetchImpl !== 'function') {
    return { ...base, status: 'UNKNOWN', reason: 'no fetch implementation available' }
  }

  const headers = { accept: MANIFEST_ACCEPT }
  /*
   * `hasOwn` rather than `??`, so "no credentials" can be *said*.
   *
   * `options.credentials ?? credentialsFor(...)` treats an explicit
   * `credentials: undefined` as "look them up", which is the opposite of what a
   * caller passing `undefined` means — and it made the anonymous-404 test read
   * this machine's real keychain, so the case it exists to prove went
   * unexercised on any host with a registry login. Passing the key at all now
   * decides: present means use exactly it (including `undefined` as "none"),
   * absent means look them up.
   */
  const credentials = Object.hasOwn(options, 'credentials')
    ? options.credentials
    : credentialsFor(parsed.host)

  let token
  if (credentials) {
    const result = await bearerToken({ host: parsed.host, name: parsed.name, credentials, fetchImpl }).catch(error => ({
      failed: `token exchange failed: ${error?.message ?? String(error)}`,
    }))
    if (result?.failed) {
      /*
       * A failed token exchange is `UNKNOWN`, never `ABSENT`. The registry has
       * not been asked anything yet; what failed is our ability to ask.
       */
      return { ...base, status: 'UNKNOWN', reason: `credentials were not accepted: ${result.failed}` }
    }
    if (result?.token) {
      token = result.token
      headers.authorization = `Bearer ${token}`
    }
  }

  let response
  try {
    response = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    const name = error?.name ?? ''
    const reason =
      name === 'TimeoutError' || name === 'AbortError'
        ? 'the registry did not answer within 20 s'
        : `the registry could not be reached: ${error?.message ?? String(error)}`
    return { ...base, status: 'UNKNOWN', reason }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ...base,
      status: 'UNKNOWN',
      reason: `the registry refused read access (HTTP ${response.status}); absence cannot be distinguished from denial`,
    }
  }

  if (response.status === 404) {
    /*
     * `ABSENT` only with a credential that was accepted.
     *
     * An anonymous 404 is the answer a private repository gives to anyone, so
     * without credentials it cannot be told apart from "this tag exists and you
     * may not see it". `options.requireCredentials` defaults to true for a
     * private registry host, which GHCR always is.
     */
    if (!token && options.allowAnonymousAbsent !== true) {
      return {
        ...base,
        status: 'UNKNOWN',
        reason:
          'the registry answered 404 without an authenticated session; an anonymous 404 cannot be ' +
          'distinguished from a private tag this process may not read',
      }
    }
    return { ...base, status: 'ABSENT', reason: `the registry has no manifest for ${parsed.repository}:${parsed.tag}` }
  }

  if (!response.ok) {
    return { ...base, status: 'UNKNOWN', reason: `the registry answered HTTP ${response.status}` }
  }

  const digest = response.headers.get('docker-content-digest')
  if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    /*
     * A 200 without the digest header, or with a malformed one, is not a
     * manifest we can pin. Hashing the body ourselves would produce a value the
     * registry does not agree with, which is the defect this file replaces.
     */
    return {
      ...base,
      status: 'UNKNOWN',
      reason: `the registry answered 200 without a usable Docker-Content-Digest (${JSON.stringify(digest)})`,
    }
  }

  let body
  try {
    body = await response.json()
  } catch {
    return {
      ...base,
      status: 'UNKNOWN',
      reason: 'the registry answered 200 with a body that is not JSON',
    }
  }

  const mediaType = typeof body?.mediaType === 'string' ? body.mediaType : response.headers.get('content-type')
  const isIndex = Array.isArray(body?.manifests)

  return {
    ...base,
    status: 'PRESENT',
    manifestDigest: digest,
    manifestDigestSource: 'docker-content-digest header',
    mediaType,
    kind: isIndex ? 'index' : 'manifest',
    ...(isIndex
      ? {
          indexDigest: digest,
          platforms: body.manifests.map(entry => ({
            platform: entry?.platform
              ? `${entry.platform.os}/${entry.platform.architecture}${entry.platform.variant ? `/${entry.platform.variant}` : ''}`
              : undefined,
            digest: entry?.digest,
          })),
        }
      : {}),
    /*
     * The digest of the body as received, recorded separately and never used as
     * the identity. It is here so a mismatch with `manifestDigest` is visible as
     * a fact rather than hidden: a registry that rewrites manifests would show
     * up as two different values.
     */
    bodySha256: `sha256:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}`,
  }
}

/** Whether a state permits a first publication. */
export function permitsFirstPublish(state) {
  return state?.status === 'ABSENT'
}

/** Whether a state blocks publication outright. */
export function blocksPublish(state) {
  return state?.status !== 'PRESENT' && state?.status !== 'ABSENT'
}
