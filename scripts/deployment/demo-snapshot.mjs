/**
 * Resolves the three main branches to immutable commits before any checkout.
 *
 * The dispatch input is evidence about who asked for the run, never a build
 * input. Even a correctly signed request can race main; only the receiver's
 * resolution decides what is built.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SCHEMA = 'zeus.ecosystem.demo-source-snapshot/v1'
export const REPOSITORIES = {
  ecosystem: 'baicie/zeus-ecosystem',
  core: 'baicie/zeus',
  ui: 'baicie/zeus-ui',
}

const FULL_SHA = /^[0-9a-f]{40}$/

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function responseJson(response, label) {
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`)
  return response.json()
}

export async function resolveMainSha(repository, fetchImpl = fetch, token) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${repository}/git/ref/heads/main`,
    {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'zeus-demo-snapshot',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    },
  )
  const body = await responseJson(response, `${repository} refs/heads/main`)
  const sha = body?.object?.sha
  if (!FULL_SHA.test(sha ?? '')) {
    throw new Error(`${repository} main did not resolve to a full SHA`)
  }
  return sha
}

export async function resolveSnapshot({
  fetchImpl = fetch,
  root = process.cwd(),
  token,
  sourceRepo,
  sourceSha,
} = {}) {
  if (sourceRepo !== undefined && !Object.values(REPOSITORIES).includes(sourceRepo)) {
    throw new Error(`source_repo must be one of ${Object.values(REPOSITORIES).join(', ')}`)
  }
  if (sourceSha !== undefined && !FULL_SHA.test(sourceSha)) {
    throw new Error('source_sha must be a full 40-character lowercase SHA')
  }

  const [ecosystem, core, ui] = await Promise.all([
    resolveMainSha(REPOSITORIES.ecosystem, fetchImpl, token),
    resolveMainSha(REPOSITORIES.core, fetchImpl, token),
    resolveMainSha(REPOSITORIES.ui, fetchImpl, token),
  ])

  const workflowPath = '.github/workflows/demo-deploy.yml'
  const localBytes = readFileSync(resolve(root, workflowPath))
  const remoteResponse = await fetchImpl(
    `https://raw.githubusercontent.com/${REPOSITORIES.ecosystem}/${ecosystem}/${workflowPath}`,
    {
      headers: {
        'user-agent': 'zeus-demo-snapshot',
        'cache-control': 'no-cache',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    },
  )
  if (!remoteResponse.ok) {
    throw new Error(`target workflow returned HTTP ${remoteResponse.status}`)
  }
  const remoteBytes = Buffer.from(await remoteResponse.arrayBuffer())
  const currentWorkflowSha256 = sha256(localBytes)
  const targetWorkflowSha256 = sha256(remoteBytes)

  return {
    schema: SCHEMA,
    sources: {
      ecosystem: {
        repository: REPOSITORIES.ecosystem,
        commit: ecosystem,
      },
      core: {
        repository: REPOSITORIES.core,
        commit: core,
      },
      ui: {
        repository: REPOSITORIES.ui,
        commit: ui,
      },
    },
    request: {
      repository: sourceRepo ?? null,
      commit: sourceSha ?? null,
    },
    workflow: {
      path: workflowPath,
      currentSha256: currentWorkflowSha256,
      targetSha256: targetWorkflowSha256,
      stale: currentWorkflowSha256 !== targetWorkflowSha256,
    },
  }
}

async function main() {
  const args = process.argv.slice(2)
  const out = flag(args, '--out')
  const snapshot = await resolveSnapshot({
    root: resolve(flag(args, '--root') ?? process.cwd()),
    token: process.env.GH_TOKEN,
    sourceRepo: flag(args, '--source-repo'),
    sourceSha: flag(args, '--source-sha'),
  })
  const text = `${JSON.stringify(snapshot, null, 2)}\n`
  if (out) {
    const file = resolve(out)
    writeFileSync(file, text)
  }
  process.stdout.write(text)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
