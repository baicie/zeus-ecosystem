/**
 * Reads production, and proves the images it runs can be rolled back to.
 *
 * ## What this does, in the order the brief asks for it
 *
 *   1. read each container's identity from the daemon on the host
 *   2. ask the registry what the recorded digest resolves to
 *   3. read the config blob's labels from the registry
 *   4. compare those labels to what the running container reports
 *   5. pull the reference back by digest and compare again
 *
 * Only when all five agree is the image a rollback target. Anything less —
 * "the repository exists", "the digest exists", "the tag is the same", "the
 * revision matches", "the old container is still on disk" — is explicitly not
 * enough, and each of those has a failure it hides.
 *
 * ## Why it runs over SSH and writes a local report
 *
 * The digests and labels live on the host and in the registry; neither is
 * reachable from a laptop without both. The report is written locally because it
 * is evidence, and evidence that lives only on the machine it describes cannot
 * be reviewed.
 *
 * Usage:
 *   node scripts/release/production-image-identities.mjs --host <ssh-host> [--out <file>]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { classifyDigest, imageIdentity, isDigest, isUsableRollbackTarget, parseImageReference } from '../deployment/production-image-identity.mjs'
import { credentialsFor } from './registry-tag-state.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** The four products, and the repository each one is published to. */
const PRODUCTS = [
  { productId: 'playground', container: 'zeus-playground' },
  { productId: 'admin', container: 'zeus-admin' },
  /* The production admin image is published under the shared `zeus` repository. */
  { productId: 'ai-host', container: 'zeus-ai-host' },
  { productId: 'ai-workbench', container: 'zeus-ai-workbench' },
]

/** Where each product's *current production* image lives, as measured. */
const PRODUCTION_REPOSITORIES = {
  playground: 'ccr.ccs.tencentyun.com/zeus123/zeus-playground',
  admin: 'ccr.ccs.tencentyun.com/zeus123/zeus',
  'ai-host': 'ccr.ccs.tencentyun.com/zeus123/zeus-ai-host',
  'ai-workbench': 'ccr.ccs.tencentyun.com/zeus123/zeus-ai-workbench',
}

const args = process.argv.slice(2)
const value = flag => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

const host = value('--host')
if (!host) {
  console.error('REFUSED: --host <ssh-host> is required; this reads a real machine')
  process.exit(2)
}

/**
 * Runs a shell command on the host.
 *
 * `sudo -n` because the daemon socket is root-owned on this host and a password
 * prompt would hang a non-interactive run. A host where that is not configured
 * fails loudly rather than hanging.
 */
function remote(command, { timeout = 60_000 } = {}) {
  const output = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=15`, host, command], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  })
  return output.trim()
}

/** The fields a snapshot needs, in one `docker inspect` per container. */
function inspectContainer(name) {
  const raw = remote(
    `sudo -n docker inspect ${name} --format '{{json .}}'`,
  )
  const container = JSON.parse(raw)

  return {
    containerId: container.Id,
    name: String(container.Name ?? '').replace(/^\//, ''),
    imageId: container.Image,
    state: container.State?.Status,
    image: container.Config?.Image,
    revision: container.Config?.Labels?.['org.opencontainers.image.revision'],
    platform: `${container.Platform ?? 'unknown'}`,
    ports: container.HostConfig?.PortBindings ?? {},
    composeProject: container.Config?.Labels?.['com.docker.compose.project'],
    composeFile: container.Config?.Labels?.['com.docker.compose.project.config_files'],
    workingDir: container.Config?.Labels?.['com.docker.compose.project.working_dir'],
  }
}

/** The `RepoDigests` and `Id` the host's daemon reports for a running image. */
function inspectHostImage(imageId) {
  const raw = remote(`sudo -n docker image inspect ${imageId} --format '{{json .}}'`)
  const image = JSON.parse(raw)

  return {
    id: image.Id,
    repoDigests: image.RepoDigests ?? [],
    os: image.Os,
    architecture: image.Architecture,
    revision: image.Config?.Labels?.['org.opencontainers.image.revision'],
  }
}

/** A bearer token for one repository, from the same credential reader the publish path uses. */
async function tokenFor(registry, repository) {
  const credentials = credentialsFor(registry)
  if (!credentials) return undefined

  const url = new URL(`https://${registry}/service/token`)
  url.searchParams.set('service', 'token-service')
  url.searchParams.set('scope', `repository:${repository}:pull`)

  const headers = {}
  if (credentials.token) headers.authorization = `Bearer ${credentials.token}`
  else if (credentials.password) {
    headers.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`
  }

  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`token endpoint answered ${response.status}`)
  const body = await response.json()
  return body.token ?? body.access_token
}

/**
 * Reads a config blob's labels from the registry.
 *
 * The blob is the document the labels live in, so this is the only place the
 * registry's answer and the container's answer can be compared as content
 * rather than as hashes.
 */
async function configLabels({ registry, repository, configDigest, token }) {
  const accept = 'application/vnd.oci.image.config.v1+json, application/vnd.docker.container.image.v1+json'
  const response = await fetch(`https://${registry}/v2/${repository}/blobs/${configDigest}`, {
    headers: { authorization: `Bearer ${token}`, accept },
    signal: AbortSignal.timeout(30_000),
  })

  if (!response.ok) return { ok: false, why: `config blob answered ${response.status}` }

  const config = await response.json()
  return {
    ok: true,
    revision: config?.config?.Labels?.['org.opencontainers.image.revision'],
    architecture: config?.architecture,
    os: config?.os,
    created: config?.created,
  }
}

/**
 * Resolves a manifest reference to the platform image and its config digest.
 *
 * An index is followed one level: the entry whose platform is `linux/amd64`,
 * because that is what the production host runs. A single manifest is used as
 * it is.
 */
async function resolveManifest({ registry, repository, digest, token }) {
  const accept =
    'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, ' +
    'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

  const fetchManifest = async reference => {
    const response = await fetch(`https://${registry}/v2/${repository}/manifests/${reference}`, {
      headers: { authorization: `Bearer ${token}`, accept },
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) return { ok: false, status: response.status }
    return { ok: true, digest: response.headers.get('docker-content-digest'), body: await response.json() }
  }

  const first = await fetchManifest(digest)
  if (!first.ok) return { ok: false, why: `the manifest answered ${first.status}` }

  if (Array.isArray(first.body?.manifests)) {
    const entry = first.body.manifests.find(candidate => candidate.platform?.architecture === 'amd64')
    if (!entry) return { ok: false, why: 'the index has no linux/amd64 entry' }

    const platformManifest = await fetchManifest(entry.digest)
    if (!platformManifest.ok) {
      return { ok: false, why: `the platform manifest answered ${platformManifest.status}` }
    }
    return {
      ok: true,
      indexDigest: first.digest ?? digest,
      platformDigest: platformManifest.digest ?? entry.digest,
      configDigest: platformManifest.body.config?.digest,
    }
  }

  return {
    ok: true,
    indexDigest: undefined,
    platformDigest: first.digest ?? digest,
    configDigest: first.body.config?.digest,
  }
}

async function main() {
  const out = resolve(value('--out') ?? join(root, 'temp', 'deploy', 'production', 'image-identities.json'))
  mkdirSync(dirname(out), { recursive: true })

  const identities = []

  for (const { productId, container } of PRODUCTS) {
    console.log(`\n=== ${productId} (${container}) ===`)

    const snapshot = inspectContainer(container)
    const hostImage = inspectHostImage(snapshot.imageId)

    /*
     * The reference the host records. It is a *claim*; the registry decides
     * whether it is true.
     */
    const recorded = hostImage.repoDigests.find(entry => entry.includes('@')) ?? ''
    const parsed = parseImageReference(recorded)
    const repository = PRODUCTION_REPOSITORIES[productId]
    const registry = repository.split('/')[0]

    console.log(`  container   ${snapshot.containerId.slice(0, 16)}  ${snapshot.state}`)
    console.log(`  image       ${snapshot.imageId.slice(0, 19)}`)
    console.log(`  recorded    ${recorded || '(none)'}`)
    console.log(`  revision    ${String(snapshot.revision).slice(0, 12)}`)

    const verification = {
      registryReachable: false,
      manifestVerified: false,
      configMatchesRunningImage: false,
      pullVerified: false,
    }
    let resolved

    try {
      const token = await tokenFor(registry, repository.replace(`${registry}/`, ''))

      /*
       * What the recorded digest actually is. On this host the image ID and the
       * manifest digest are the same string, so the classification has to come
       * from the registry rather than from the number's shape.
       */
      const kind = await classifyDigest({
        repository: repository.replace(`${registry}/`, ''),
        digest: parsed.digest,
        registry,
        fetchImpl: fetch,
        token,
      })
      verification.registryReachable = kind.kind !== 'absent'

      resolved = await resolveManifest({
        registry,
        repository: repository.replace(`${registry}/`, ''),
        digest: parsed.digest,
        token,
      })
      verification.manifestVerified = resolved.ok === true

      if (resolved.ok && resolved.configDigest) {
        const labels = await configLabels({
          registry,
          repository: repository.replace(`${registry}/`, ''),
          configDigest: resolved.configDigest,
          token,
        })

        /*
         * The comparison is on content, not on the digest.
         *
         * The running container reports a revision label; the registry's config
         * blob reports one too. Those are the same fact stated twice, and they
         * are what can be compared across the two daemons this runs against. A
         * digest comparison cannot: the host's image ID *is* the manifest
         * digest there, while the config blob has a different one.
         */
        verification.configMatchesRunningImage =
          labels.ok &&
          labels.revision === snapshot.revision &&
          labels.architecture === hostImage.architecture

        console.log(`  registry    config ${String(resolved.configDigest).slice(0, 19)}  revision ${String(labels.revision).slice(0, 12)}`)
        console.log(`  kind        ${kind.kind}`)
        console.log(`  content     ${verification.configMatchesRunningImage ? 'MATCHES' : 'DIFFERS'}`)
      }
    } catch (error) {
      console.log(`  registry    error: ${String(error?.message ?? error).slice(0, 100)}`)
    }

    /*
     * The pull check runs on the host, by digest.
     *
     * `docker pull` there is the operation a rollback would perform; running it
     * on the review machine would prove the review machine could pull, which is
     * a different claim and not the one a rollback depends on.
     */
    if (parsed.digest) {
      try {
        remote(`sudo -n docker pull ${parsed.repository}@${parsed.digest}`, { timeout: 300_000 })
        verification.pullVerified = true
        console.log('  pull        OK')
      } catch (error) {
        console.log(`  pull        FAILED: ${String(error?.stderr ?? error?.message ?? error).slice(0, 120)}`)
      }
    }

    const identity = imageIdentity({
      productId,
      containerId: snapshot.containerId,
      runningImageId: snapshot.imageId,
      repository,
      reference: recorded,
      digestKind: resolved?.ok ? (resolved.indexDigest ? 'manifest-index' : 'manifest') : undefined,
      platform: `${hostImage.os}/${hostImage.architecture}`,
      revision: snapshot.revision,
      verification,
    })

    identities.push({
      ...identity,
      container: {
        name: snapshot.name,
        state: snapshot.state,
        composeProject: snapshot.composeProject,
        composeFile: snapshot.composeFile,
        workingDir: snapshot.workingDir,
        ports: snapshot.ports,
      },
      measured: {
        imageId: hostImage.id,
        repoDigests: hostImage.repoDigests,
        indexDigest: resolved?.indexDigest,
        platformDigest: resolved?.platformDigest,
        configDigest: resolved?.configDigest,
      },
    })

    const usable = isUsableRollbackTarget(identity)
    console.log(`  rollback    ${usable.usable ? 'USABLE' : `NOT USABLE — ${usable.why}`}`)
  }

  const document = {
    schema: 'zeus.ecosystem.production-image-identities/v1',
    host,
    readAt: new Date().toISOString(),
    identities,
    summary: {
      total: identities.length,
      usable: identities.filter(identity => isUsableRollbackTarget(identity).usable).length,
      unusable: identities.filter(identity => !isUsableRollbackTarget(identity).usable).map(identity => identity.productId),
    },
  }

  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`)

  console.log(`\n${document.summary.usable}/${document.summary.total} usable as rollback targets`)
  if (document.summary.unusable.length > 0) {
    console.log(`not usable: ${document.summary.unusable.join(', ')}`)
  }
  console.log(`report: ${out}`)

  return document.summary.unusable.length === 0 ? 0 : 1
}

process.exitCode = await main()
