/**
 * Reads the last successful deployment for each unit.
 *
 * Public deployment-info is the first source because it is the reader-visible
 * truth. The host state file is the fallback when the edge is unavailable or
 * the public document is from a previous schema. A failed measurement is
 * UNKNOWN, not "nothing changed": rebuilding is cheaper than silently leaving
 * a unit on an older candidate.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SCHEMA = 'zeus.ecosystem.demo-baseline/v1'
const FULL_SHA = /^[0-9a-f]{40}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/
const CANDIDATE = /^sha256:[0-9a-f]{64}$/

const PRODUCTS = {
  playground: 'playground',
  admin: 'admin',
  ai: 'ai-workbench',
}

function validCommit(value) {
  return FULL_SHA.test(value ?? '') ? value : null
}

function validDigest(value) {
  return DIGEST.test(value ?? '') ? value : null
}

function validCandidate(value) {
  return CANDIDATE.test(value ?? '') ? value : null
}

function fromSuccessfulRecord(record) {
  if (!record || typeof record !== 'object') return undefined
  const commit = validCommit(record.commit)
  const digest = validDigest(record.imageDigest)
  if (!commit || !digest) return undefined
  return {
    appCommit: commit,
    coreCommit: validCommit(record.coreCommit ?? record.core?.commit),
    uiCommit: validCommit(record.uiCommit ?? record.ui?.commit),
    candidateId: validCandidate(record.candidateId),
    imageDigest: digest,
    health: record.health?.health ?? record.health ?? record.healthStatus ?? null,
    deployedAt: record.deployedAt ?? null,
    runId: record.runId ?? null,
  }
}

export function successfulRecordFromState(state) {
  if (!state || typeof state !== 'object') return undefined
  if (state.lastSuccessful && typeof state.lastSuccessful === 'object') {
    return state.lastSuccessful
  }
  if (state.status === 'SUCCESS') return state
  return undefined
}

export function attemptFromState(state) {
  if (!state || typeof state !== 'object') return undefined
  const attempt =
    state.lastAttempt && typeof state.lastAttempt === 'object'
      ? state.lastAttempt
      : state.status && state.status !== 'SUCCESS'
        ? state
        : undefined
  if (!attempt) return undefined
  return {
    status: attempt.status ?? null,
    candidateId: validCandidate(attempt.candidateId),
    commit: validCommit(attempt.commit),
    coreCommit: validCommit(attempt.coreCommit ?? attempt.core?.commit),
    uiCommit: validCommit(attempt.uiCommit ?? attempt.ui?.commit),
    imageDigest: validDigest(attempt.imageDigest),
    failure: attempt.failure ?? null,
    at: attempt.deployedAt ?? attempt.updatedAt ?? null,
  }
}

export function normalizeBaseline({ unit, publicInfo, hostState, hostStatus } = {}) {
  if (!PRODUCTS[unit]) throw new Error(`unknown deployment unit: ${unit}`)
  const problems = []
  const sources = []

  let baseline
  if (publicInfo) {
    if (publicInfo.schema !== 'zeus.ecosystem.deployment-info/v1') {
      problems.push(`public deployment-info schema is ${String(publicInfo.schema)}`)
    } else if (publicInfo.status !== 'success') {
      problems.push(`public deployment-info status is ${String(publicInfo.status)}`)
    } else if (publicInfo.deploymentUnit !== unit) {
      problems.push(`public deployment-info belongs to ${String(publicInfo.deploymentUnit)}`)
    } else if (publicInfo.product !== PRODUCTS[unit]) {
      problems.push(`public deployment-info is product ${String(publicInfo.product)}`)
    } else if (publicInfo.health && publicInfo.health !== 'healthy') {
      problems.push(`public deployment-info health is ${String(publicInfo.health)}`)
    } else {
      const candidate = fromSuccessfulRecord(publicInfo)
      if (candidate) {
        baseline = candidate
        sources.push('public')
      } else {
        problems.push('public deployment-info carries no usable commit/digest pair')
      }
    }
  }

  const status = hostStatus?.units?.[unit]
  const effectiveHostState = hostState ?? status?.state
  let lastAttempt = attemptFromState(effectiveHostState)
  if (
    !lastAttempt &&
    publicInfo &&
    publicInfo.status !== 'success' &&
    validCommit(publicInfo.failedCommit)
  ) {
    lastAttempt = {
      status: publicInfo.status ?? null,
      candidateId: validCandidate(publicInfo.failedCandidateId),
      commit: validCommit(publicInfo.failedCommit),
      coreCommit: null,
      uiCommit: null,
      imageDigest: null,
      failure: null,
      at: publicInfo.deploymentTime ?? null,
    }
  }
  const successful = successfulRecordFromState(effectiveHostState)
  if (!baseline && successful) {
    const candidate = fromSuccessfulRecord(successful)
    if (candidate) {
      baseline = candidate
      sources.push('host-state')
    } else {
      problems.push('host state has no usable successful commit/digest pair')
    }
  }

  if (
    !baseline &&
    status?.current?.running &&
    status.current.health !== 'unhealthy'
  ) {
    const candidate = fromSuccessfulRecord({
      commit: status.current.revision,
      candidateId: status.current.candidateId,
      imageDigest: status.current.imageDigest,
      imageReference: status.current.imageReference,
      health: status.current.health,
      deployedAt: status.current.startedAt,
      running: status.current.running,
    })
    if (candidate) {
      baseline = candidate
      sources.push('host-container')
    }
  }

  // A previous writer may have replaced a container outside this workflow.
  // Never silently mark that state current or adopt it as a rollback point.
  const running = status?.current
  if (baseline && running?.running && running.imageDigest &&
      (baseline.imageDigest !== running.imageDigest ||
       (baseline.candidateId ?? null) !== (running.candidateId ?? null))) {
    problems.push('running digest or candidate differs from the deployment record')
    baseline = undefined
  }

  // Only the running image can supply the mapping from uncompressed layer
  // IDs to descriptors in the registry manifest. Public records cannot.
  if (baseline && running?.running && running.imageDigest === baseline.imageDigest &&
      Array.isArray(running.diffIds) && running.diffIds.every(validDigest)) {
    baseline.diffIds = running.diffIds
  }

  return {
    schema: SCHEMA,
    unit,
    status: baseline ? 'KNOWN' : problems.length > 0 ? 'UNKNOWN' : 'ABSENT',
    baseline: baseline ?? null,
    lastAttempt: lastAttempt ?? null,
    sources,
    problems,
  }
}

export async function readPublicInfo(url, fetchImpl = fetch, attempts = 3) {
  let last
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return {
        ok: true,
        value: await response.json(),
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
      if (attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1000))
      }
    }
  }
  return { ok: false, why: last }
}

function readJson(file) {
  if (!file || !existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const unit = flag(args, '--unit')
  const publicUrl = flag(args, '--public-url')
  const hostStateFile = flag(args, '--host-state')
  const hostStatusFile = flag(args, '--host-status')
  const out = flag(args, '--out')
  if (!unit || !out) throw new Error('baseline needs --unit and --out')

  const publicResult = publicUrl ? await readPublicInfo(publicUrl) : { ok: false, why: 'not requested' }
  const hostState = readJson(hostStateFile)
  const hostStatus = readJson(hostStatusFile)
  const result = normalizeBaseline({
    unit,
    publicInfo: publicResult.ok ? publicResult.value : undefined,
    hostState,
    hostStatus,
  })
  if (!publicResult.ok && hostState === undefined && hostStatus === undefined) {
    result.problems.push(`public read failed: ${publicResult.why}`)
    result.problems.push(`host state missing: ${hostStateFile ?? '(not supplied)'}`)
    result.problems.push(`host status missing: ${hostStatusFile ?? '(not supplied)'}`)
  }
  const text = `${JSON.stringify(result, null, 2)}\n`
  writeFileSync(resolve(out), text)
  process.stdout.write(text)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
