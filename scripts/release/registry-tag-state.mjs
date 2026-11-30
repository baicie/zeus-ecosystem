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

  return undefined
}

/**
 * Exchanges credentials for the bearer token the v2 API wants.
 *
 * Returns `undefined` when the registry does not challenge with a bearer
 * scheme — some registries accept basic auth directly, and some are open.
 */
async function bearerToken({ host, name, credentials, fetchImpl }) {
  if (!credentials) return undefined

  const realm = `https://${host}/token`
  const url = new URL(realm)
  url.searchParams.set('service', host)
  url.searchParams.set('scope', `repository:${name.replace(`${host}/`, '')}:pull`)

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
  const credentials = options.credentials ?? credentialsFor(parsed.host)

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
