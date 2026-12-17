/**
 * Deploys one demo unit on the host, verifies it, and rolls it back when the
 * verification fails.
 *
 * ## Why this runs on the host
 *
 * The GitHub runner cannot reach the Docker socket, and giving it one over
 * SSH would be a much larger permission than "start this one compose
 * service". This script is the boundary: the workflow supplies a commit, a
 * registry digest and a run id; everything else (compose file, environment,
 * ports, previous image) is read from the host that is actually running the
 * service.
 *
 * ## What it will not do
 *
 * It never runs `docker compose down`, never passes `-v`, never prunes, and
 * never starts a service other than the one named by the unit. A deploy of
 * Playground cannot restart Admin even if both compose files were malformed.
 *
 * Usage (stdin is the JSON request):
 *   node scripts/deployment/demo-deploy.mjs deploy < request.json
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync, chmodSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SCHEMA = 'zeus.ecosystem.demo-deployment/v1'
const FULL_SHA = /^[0-9a-f]{40}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/
const CANDIDATE = /^sha256:[0-9a-f]{64}$/
const CANDIDATE_LABEL = 'io.zeus.demo.candidate'

const STATE_ROOT = process.env.ZEUS_DEMO_STATE_ROOT ?? '/home/ubuntu/.zeus/deploy-state/demo'
const RUNTIME_ENV = process.env.ZEUS_DEMO_RUNTIME_ENV ?? '/home/ubuntu/.zeus/deploy-state/runtime.env'
const TEST_MODE = process.env.ZEUS_DEMO_TEST_MODE === '1'

/*
 * The rollback simulation runs the same file on a throw-away project and
 * port. The overrides are only readable when the caller explicitly sets
 * `ZEUS_DEMO_TEST_MODE=1`; a stray environment variable in production cannot
 * redirect a real deployment to another container or compose project.
 */
function testOverride(name, fallback) {
  return TEST_MODE && process.env[name] ? process.env[name] : fallback
}

const UNITS = {
  playground: {
    unit: 'playground',
    product: 'playground',
    project: 'zeus-playground',
    service: 'playground',
    compose: 'infra/deployment/production/playground/compose.yml',
    imageEnv: 'ZEUS_PLAYGROUND_IMAGE',
    containerEnv: 'ZEUS_PLAYGROUND_CONTAINER',
    defaultContainer: 'zeus-playground',
    portEnv: 'ZEUS_PLAYGROUND_HOST_PORT',
    defaultPort: 18080,
    healthPath: '/',
    publicUrl: 'https://playground.moonbyte.top:8443',
  },
  admin: {
    unit: 'admin',
    product: 'admin',
    project: 'zeus-admin',
    service: 'admin',
    compose: 'infra/deployment/production/admin/compose.yml',
    imageEnv: 'ZEUS_ADMIN_IMAGE',
    containerEnv: 'ZEUS_ADMIN_CONTAINER',
    defaultContainer: 'zeus-admin',
    portEnv: 'ZEUS_ADMIN_PORT',
    defaultPort: 8080,
    healthPath: '/api/health',
    publicUrl: 'https://admin.moonbyte.top:8443',
  },
  ai: {
    unit: 'ai',
    product: 'ai-workbench',
    project: 'zeus-ai-workbench',
    service: 'ai-workbench',
    compose: 'infra/deployment/production/ai/compose.yml',
    imageEnv: 'ZEUS_AI_WORKBENCH_IMAGE',
    containerEnv: 'ZEUS_AI_WORKBENCH_CONTAINER',
    defaultContainer: 'zeus-ai-workbench',
    portEnv: 'ZEUS_AI_WORKBENCH_PORT',
    defaultPort: 8083,
    healthPath: '/healthz',
    publicUrl: 'https://ai.moonbyte.top:8443',
  },
}

function log(message) {
  process.stderr.write(`[demo-deploy] ${new Date().toISOString()} ${message}\n`)
}

function docker(args, options = {}) {
  const output = execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    ...options,
  })
  return typeof output === 'string' ? output.trim() : ''
}

function tryDocker(args, options = {}) {
  try {
    return { ok: true, value: docker(args, options) }
  } catch (error) {
    return {
      ok: false,
      why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 500),
    }
  }
}

function writeJson(path, value) {
  const temporary = `${path}.${process.pid}.partial`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 })
  renameSync(temporary, path)
}

function writeRaw(path, value, mode = 0o644) {
  writeFileSync(path, value, { mode })
  chmodSync(path, mode)
}

export function parseRuntimeEnv(text) {
  const values = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index === -1) continue
    const key = trimmed.slice(0, index)
    let value = trimmed.slice(index + 1)
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

export function readRuntimeEnv(path = RUNTIME_ENV) {
  return existsSync(path) ? parseRuntimeEnv(readFileSync(path, 'utf8')) : {}
}

export function imageDigestFromRepoDigests(repoDigests) {
  for (const reference of repoDigests ?? []) {
    const match = String(reference).match(/@(sha256:[0-9a-f]{64})$/)
    if (match) return { reference, digest: match[1] }
  }
  return undefined
}

function inspectContainer(container) {
  const inspected = tryDocker(['inspect', container])
  if (!inspected.ok) return undefined

  let raw
  try {
    raw = JSON.parse(inspected.value)[0]
  } catch {
    return undefined
  }
  if (!raw) return undefined

  const image = tryDocker(['image', 'inspect', raw.Image, '--format', '{{json .}}'])
  const imageInfo = image.ok ? JSON.parse(image.value) : {}
  const repoDigest = imageDigestFromRepoDigests(imageInfo.RepoDigests)

  return {
    imageId: raw.Image,
    diffIds: imageInfo.RootFS?.Layers ?? [],
    revision: raw.Config?.Labels?.['org.opencontainers.image.revision'] ?? null,
    candidateId: raw.Config?.Labels?.[CANDIDATE_LABEL] || null,
    sourceMode: raw.Config?.Labels?.['io.zeus.demo.source'] || null,
    running: raw.State?.Running === true,
    health: raw.State?.Health?.Status ?? null,
    startedAt: raw.State?.StartedAt ?? null,
    repoDigests: imageInfo.RepoDigests ?? [],
    imageReference: repoDigest?.reference ?? null,
    imageDigest: repoDigest?.digest ?? null,
  }
}

function readState(unit) {
  const file = join(STATE_ROOT, unit, 'state.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function publicUrlFor(unit) {
  return testOverride('ZEUS_DEMO_TEST_PUBLIC_URL', UNITS[unit].publicUrl)
}

function deploymentInfoPath(unit) {
  return join(STATE_ROOT, unit, 'public', 'deployment-info.json')
}

function writeDeploymentInfo(unit, fields) {
  const config = UNITS[unit]
  const directory = dirname(deploymentInfoPath(unit))
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true })

  writeJson(deploymentInfoPath(unit), {
    schema: 'zeus.ecosystem.deployment-info/v1',
    product: config.product,
    deploymentUnit: unit,
    candidateId: fields.candidateId ?? null,
    sourceMode: fields.sourceMode ?? null,
    applicationVersion: fields.applicationVersion ?? null,
    commit: fields.commit,
    commitSha: fields.commit,
    coreCommit: fields.coreCommit ?? null,
    uiCommit: fields.uiCommit ?? null,
    lockfileSha256: fields.lockfileSha256 ?? null,
    buildTime: fields.buildTime ?? null,
    deploymentTime: fields.deploymentTime,
    imageDigest: fields.imageDigest,
    imageReference: fields.imageReference,
    deploymentId: fields.runId === undefined ? null : String(fields.runId),
    deploymentUrl: fields.runUrl ?? null,
    status: fields.status,
    previousCommit: fields.previousCommit ?? null,
    failedCommit: fields.failedCommit ?? null,
    failedCandidateId: fields.failedCandidateId ?? null,
    health: fields.health ?? null,
  })
}

async function fetchJson(url, timeoutMs = 5000) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
  })
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
  try {
    return await response.json()
  } catch (error) {
    throw new Error(
      `${url} returned invalid JSON: ${error instanceof Error ? error.message : error}`,
    )
  }
}

async function waitForHealthy(config, container, expected, expectedStatuses, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs
  let last = {}

  while (Date.now() < deadline) {
    const status = tryDocker([
      'inspect',
      container,
      '--format',
      '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',
    ])

    if (!status.ok) {
      last = { phase: 'inspect', error: status.why }
      await new Promise(resolve => setTimeout(resolve, 2000))
      continue
    }

    const [state, health] = status.value.split(' ')
    if (state !== 'running' || (health !== 'healthy' && health !== 'none')) {
      last = { phase: 'container', state, health }
      await new Promise(resolve => setTimeout(resolve, 2000))
      continue
    }

    const port = config.port
    const base = `http://127.0.0.1:${port}`

    try {
      const homepage = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) })
      const healthResponse = await fetch(`${base}${config.healthPath}`, {
        signal: AbortSignal.timeout(5000),
      })
      const buildInfo = await fetchJson(`${base}/build-info.json`)
      const deploymentInfo = await fetchJson(`${base}/deploy/deployment-info.json`)

      last = {
        phase: 'http',
        state,
        health,
        homepage: homepage.status,
        healthPath: healthResponse.status,
        buildInfoCommit: buildInfo.app?.commit ?? null,
        deploymentInfoCommit: deploymentInfo.commit ?? null,
        buildInfoCandidateId: buildInfo.candidateId ?? null,
        deploymentInfoCandidateId: deploymentInfo.candidateId ?? null,
        deploymentInfoDigest: deploymentInfo.imageDigest ?? null,
        deploymentInfoStatus: deploymentInfo.status ?? null,
      }

      const candidateMatches =
        !expected.candidateId ||
        (buildInfo.candidateId === expected.candidateId &&
          deploymentInfo.candidateId === expected.candidateId &&
          deploymentInfo.imageDigest === expected.digest)
      const digestMatches =
        !expected.digest || deploymentInfo.imageDigest === expected.digest

      if (
        homepage.ok &&
        healthResponse.ok &&
        buildInfo.app?.commit === expected.commit &&
        deploymentInfo.commit === expected.commit &&
        candidateMatches &&
        digestMatches &&
        expectedStatuses.includes(deploymentInfo.status)
      ) {
        return { ok: true, ...last }
      }
    } catch (error) {
      last = {
        phase: 'http',
        state,
        health,
        error: error instanceof Error ? error.message.slice(0, 300) : String(error),
      }
    }

    await new Promise(resolve => setTimeout(resolve, 2000))
  }

  return { ok: false, ...last, timeoutMs }
}

async function waitForPublicDeployment(config, expected, timeoutMs = 60000) {
  if (TEST_MODE) return { ok: true, skipped: 'test-mode' }

  const deadline = Date.now() + timeoutMs
  const base = publicUrlFor(config.unit)
  let last = {}
  while (Date.now() < deadline) {
    try {
      const info = await fetchJson(
        `${base}/deploy/deployment-info.json?verify=${Date.now()}`,
        8000,
      )
      last = {
        commit: info.commit ?? null,
        candidateId: info.candidateId ?? null,
        imageDigest: info.imageDigest ?? null,
        status: info.status ?? null,
      }
      if (
        info.commit === expected.commit &&
        info.imageDigest === expected.digest &&
        (!expected.candidateId || info.candidateId === expected.candidateId)
      ) {
        return { ok: true, ...last }
      }
    } catch (error) {
      last = {
        error: error instanceof Error ? error.message.slice(0, 300) : String(error),
      }
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  return { ok: false, ...last, timeoutMs }
}

async function waitForLocalDeploymentInfo(base, expected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let last = {}
  while (Date.now() < deadline) {
    try {
      const info = await fetchJson(`${base}/deploy/deployment-info.json`, 3000)
      last = {
        status: info.status ?? null,
        commit: info.commit ?? null,
        candidateId: info.candidateId ?? null,
        imageDigest: info.imageDigest ?? null,
      }
      if (
        info.status === 'success' &&
        info.commit === expected.commit &&
        info.imageDigest === expected.digest &&
        (!expected.candidateId || info.candidateId === expected.candidateId)
      ) {
        return { ok: true, info, ...last }
      }
    } catch (error) {
      last = {
        error: error instanceof Error ? error.message.slice(0, 300) : String(error),
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return { ok: false, ...last, timeoutMs }
}

function composeUp(config, reference, publicDirectory) {
  const composeFile = resolve(testOverride('ZEUS_DEMO_TEST_COMPOSE', config.compose))
  if (!existsSync(composeFile)) throw new Error(`${composeFile} is missing`)
  const project = testOverride('ZEUS_DEMO_TEST_PROJECT', config.project)
  const service = testOverride('ZEUS_DEMO_TEST_SERVICE', config.service)

  const environment = {
    ...process.env,
    [config.imageEnv]: reference,
    [config.deployInfoEnv]: publicDirectory,
    ...(config.standby && {
      [config.containerEnv]: config.container,
      [config.portEnv]: String(config.port),
      // The BYOK client has no use for the old Host env file.
      ZEUS_AI_WORKBENCH_ENV_FILE: '/dev/null',
    }),
  }

  log(`compose up ${project}/${service} -> ${reference}`)
  docker(
    [
      'compose',
      '-p',
      project,
      '-f',
      composeFile,
      '--env-file',
      RUNTIME_ENV,
      'up',
      '-d',
      '--no-deps',
      service,
    ],
    { cwd: process.cwd(), env: environment, stdio: 'inherit' },
  )
}

// Only the production BYOK workbench has a second loopback upstream in
// Caddy. Never create a second database writer or use a production port in
// an isolated rollback rehearsal.
export function standbyFor(config) {
  if (TEST_MODE || config.unit !== 'ai' || config.port !== UNITS.ai.defaultPort) return null
  return {
    ...config,
    standby: true,
    project: config.project + '-standby',
    container: config.container + '-standby',
    port: 18083,
  }
}

async function switchImage(config, reference, directory, expected, status) {
  const standby = standbyFor(config)
  if (standby) {
    try {
      composeUp(standby, reference, directory)
      const health = await waitForHealthy(standby, standby.container, expected, [status], 60000)
      if (!health.ok) throw new Error('standby verification failed: ' + JSON.stringify(health))
      log('ai: standby ready on ' + standby.port)
    } catch (error) {
      if (status !== 'rolled_back') throw error
      // A broken standby must never prevent restoration of the primary.
      log('ai: standby unavailable during rollback: ' + error.message)
    }
  }
  composeUp(config, reference, directory)
}

function captureFailureLog(unit, container) {
  const directory = join(STATE_ROOT, unit, 'logs')
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
  const file = join(directory, `failed-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  const result = tryDocker(['logs', '--tail', '300', container])
  writeRaw(
    file,
    result.ok
      ? result.value
      : `docker logs failed: ${result.why}\n`,
  )
  return file
}

function containerConfig(unit, runtime) {
  const declaration = UNITS[unit]
  return {
    ...declaration,
    container: testOverride(
      'ZEUS_DEMO_TEST_CONTAINER',
      runtime[declaration.containerEnv] ?? declaration.defaultContainer,
    ),
    port: Number(
      testOverride('ZEUS_DEMO_TEST_PORT', runtime[declaration.portEnv] ?? declaration.defaultPort),
    ),
    healthPath: testOverride('ZEUS_DEMO_TEST_HEALTH_PATH', declaration.healthPath),
    deployInfoEnv:
      unit === 'playground'
        ? 'ZEUS_PLAYGROUND_DEPLOY_INFO_DIR'
        : unit === 'admin'
          ? 'ZEUS_ADMIN_DEPLOY_INFO_DIR'
          : 'ZEUS_AI_WORKBENCH_DEPLOY_INFO_DIR',
  }
}

export function readHostStatus(units = Object.keys(UNITS)) {
  const runtime = readRuntimeEnv()
  return {
    schema: 'zeus.ecosystem.demo-host-status/v1',
    units: Object.fromEntries(
      units.map(unit => {
        const config = containerConfig(unit, runtime)
        return [
          unit,
          {
            unit,
            state: readState(unit) ?? null,
            current: inspectContainer(config.container) ?? null,
          },
        ]
      }),
    ),
  }
}

export function validateRequest(request) {
  if (!UNITS[request.unit]) throw new Error(`unknown unit: ${request.unit}`)
  const config = UNITS[request.unit]
  if (request.product !== config.product) {
    throw new Error(`unit ${request.unit} is product ${config.product}, not ${request.product}`)
  }
  if (!FULL_SHA.test(request.commit ?? '')) throw new Error('commit must be a 40-character SHA')
  if (!DIGEST.test(request.digest ?? '')) throw new Error('digest must be sha256:<64 hex>')
  if (!String(request.imageReference ?? '').endsWith(`@${request.digest}`)) {
    throw new Error('imageReference must end with the supplied digest')
  }
  if (!Number.isInteger(request.runId) || request.runId <= 0) {
    throw new Error('runId must be a positive integer')
  }
  if (request.candidateId !== undefined && !CANDIDATE.test(request.candidateId)) {
    throw new Error('candidateId must be sha256:<64 hex>')
  }
  if (request.expected !== undefined) {
    assertExpected(request.expected)
  }
  if (request.candidateId && !request.expected) {
    throw new Error('a candidate request must carry the expected host baseline')
  }
}

function assertExpected(expected) {
  if (!expected || typeof expected !== 'object') {
    throw new Error('expected must be an object')
  }
  if (expected.candidateId !== null && !CANDIDATE.test(expected.candidateId ?? '')) {
    throw new Error('expected.candidateId must be null or sha256:<64 hex>')
  }
  if (expected.digest !== null && !DIGEST.test(expected.digest ?? '')) {
    throw new Error('expected.digest must be null or sha256:<64 hex>')
  }
}

function previousSuccess(state) {
  if (state?.lastSuccessful && typeof state.lastSuccessful === 'object') return state.lastSuccessful
  if (state?.status === 'SUCCESS') return state
  return undefined
}

function currentDeployment(state, inspection) {
  const lastSuccessful = previousSuccess(state)
  return {
    commit: inspection?.revision ?? lastSuccessful?.commit ?? null,
    candidateId: inspection?.candidateId ?? lastSuccessful?.candidateId ?? null,
    sourceMode:
      inspection?.sourceMode ??
      lastSuccessful?.sourceMode ??
      (lastSuccessful?.candidateId ? 'candidate' : 'published'),
    imageDigest: inspection?.imageDigest ?? lastSuccessful?.imageDigest ?? null,
    imageReference: inspection?.imageReference ?? lastSuccessful?.imageReference ?? null,
    imageId: inspection?.imageId ?? null,
    health: inspection?.health ?? lastSuccessful?.health ?? null,
    running: inspection?.running ?? false,
    startedAt: inspection?.startedAt ?? lastSuccessful?.deployedAt ?? null,
    deployedAt: lastSuccessful?.deployedAt ?? inspection?.startedAt ?? null,
    runId: lastSuccessful?.runId ?? state?.runId ?? null,
  }
}

function expectedMismatch(expected, current) {
  if (!expected) return undefined
  if ((expected.digest ?? null) !== (current.imageDigest ?? null)) {
    return `expected digest ${expected.digest ?? '(none)'}, host has ${current.imageDigest ?? '(none)'}`
  }
  if ((expected.candidateId ?? null) !== (current.candidateId ?? null)) {
    return `expected candidate ${expected.candidateId ?? '(none)'}, host has ${current.candidateId ?? '(none)'}`
  }
  return undefined
}

function persistResult(unit, result, lastSuccessful, previousSuccessful) {
  const { lastSuccessful: _ignoredSuccess, lastAttempt: _ignoredAttempt, ...record } = result
  const nextSuccess =
    result.status === 'SUCCESS'
      ? record
      : lastSuccessful ?? null
  const nextPrevious =
    result.status === 'SUCCESS'
      ? lastSuccessful ?? null
      : previousSuccessful ?? null
  const stored = {
    ...record,
    lastSuccessful: nextSuccess,
    previousSuccessful: nextPrevious,
    lastAttempt: record,
  }
  writeJson(join(STATE_ROOT, unit, 'state.json'), stored)
  appendFileSync(
    join(STATE_ROOT, 'history.jsonl'),
    `${JSON.stringify({ ...record, historyAt: new Date().toISOString() })}\n`,
  )
}

async function main() {
  const startedAt = Date.now()
  const input = readFileSync(0, 'utf8')
  let request
  try {
    request = JSON.parse(input)
  } catch {
    throw new Error('stdin is not a JSON request')
  }
  validateRequest(request)

  const unit = request.unit
  const runtime = readRuntimeEnv()
  const config = containerConfig(unit, runtime)
  const stateDirectory = join(STATE_ROOT, unit)
  const publicDirectory = join(stateDirectory, 'public')
  const logsDirectory = join(stateDirectory, 'logs')
  for (const directory of [stateDirectory, publicDirectory, logsDirectory]) {
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
  }

  const state = readState(unit)
  const stateRunId = Number(state?.lastAttempt?.runId ?? state?.runId ?? 0)
  if (stateRunId > request.runId) {
    throw new Error(
      `refusing stale run ${request.runId}: ${unit} already recorded run ${stateRunId}`,
    )
  }

  const previousInspection = inspectContainer(config.container)
  const current = currentDeployment(state, previousInspection)
  const lastSuccessful = previousSuccess(state)
  const previousSuccessful = state?.previousSuccessful ?? null
  const mismatch = expectedMismatch(request.expected, current)

  if (mismatch) {
    const result = {
      schema: SCHEMA,
      unit,
      product: config.product,
      status: 'STALE',
      candidateId: request.candidateId ?? null,
      commit: request.commit,
      imageDigest: request.digest,
      imageReference: request.imageReference,
      runId: request.runId,
      runUrl: request.runUrl,
      publicUrl: publicUrlFor(unit),
      expected: request.expected ?? null,
      current,
      staleReason: mismatch,
      durationSeconds: Math.round((Date.now() - startedAt) / 1000),
    }
    log(`${unit}: stale candidate: ${mismatch}`)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  const previous = previousInspection
    ? {
        commit: current.commit,
        candidateId: current.candidateId,
        sourceMode: current.sourceMode,
        imageDigest: current.imageDigest,
        imageReference: current.imageReference,
        imageId: current.imageId,
        health: current.health,
        startedAt: current.startedAt,
        deployedAt: current.deployedAt,
        runId: current.runId,
      }
    : lastSuccessful ?? null

  const deploymentTime = new Date().toISOString()
  const initialBuild = request.build ?? {}
  const candidateId = request.candidateId ?? initialBuild.candidateId ?? null
  const sourceMode = candidateId ? 'candidate' : 'published'
  const coreCommit = request.core?.commit ?? initialBuild.coreCommit ?? null
  const uiCommit = request.ui?.commit ?? initialBuild.uiCommit ?? null
  const lockfileSha256 = request.lockfileSha256 ?? initialBuild.lockfileSha256 ?? null
  const infoFields = {
    candidateId,
    sourceMode,
    applicationVersion: initialBuild.version ?? null,
    commit: request.commit,
    coreCommit,
    uiCommit,
    lockfileSha256,
    buildTime: initialBuild.builtAt ?? null,
    deploymentTime,
    imageDigest: request.digest,
    imageReference: request.imageReference,
    runId: request.runId,
    runUrl: request.runUrl,
    status: 'deploying',
    previousCommit: previous?.commit ?? null,
  }

  const alreadyRunning =
    current.running &&
    current.commit === request.commit &&
    current.imageDigest === request.digest &&
    (candidateId === null || current.candidateId === candidateId)

  writeDeploymentInfo(unit, infoFields)
  log(`${unit}: previous ${previous?.commit ?? '(none)'} (${previous?.imageDigest ?? 'no digest'})`)
  log(`${unit}: candidate ${request.commit} (${request.digest})`)

  let failure

  try {
    if (!alreadyRunning) {
      const pulled = tryDocker(['pull', '--platform', 'linux/amd64', request.imageReference])
      if (!pulled.ok) throw new Error(`pull failed: ${pulled.why}`)
    }

    if (!alreadyRunning) {
      const revision = tryDocker([
        'image',
        'inspect',
        request.imageReference,
        '--format',
        '{{index .Config.Labels "org.opencontainers.image.revision"}}',
      ])
      if (!revision.ok || revision.value !== request.commit) {
        throw new Error(
          `image records revision ${revision.ok ? revision.value || '(none)' : revision.why}, expected ${request.commit}`,
        )
      }
      if (candidateId) {
        const imageCandidate = tryDocker([
          'image',
          'inspect',
          request.imageReference,
          '--format',
          `{{index .Config.Labels "${CANDIDATE_LABEL}"}}`,
        ])
        if (!imageCandidate.ok || imageCandidate.value !== candidateId) {
          throw new Error(
            `image records candidate ${imageCandidate.ok ? imageCandidate.value || '(none)' : imageCandidate.why}, expected ${candidateId}`,
          )
        }
      }
    }

    const expected = { commit: request.commit, candidateId, digest: request.digest }
    if (!alreadyRunning) {
      await switchImage(config, request.imageReference, publicDirectory, expected, 'deploying')
    }
    const health = await waitForHealthy(
      config,
      config.container,
      expected,
      ['deploying', 'success'],
    )
    if (!health.ok) throw new Error(`health verification failed: ${JSON.stringify(health)}`)

    const buildInfo = await fetchJson(`http://127.0.0.1:${config.port}/build-info.json`)
    if (candidateId && buildInfo.candidateId !== candidateId) {
      throw new Error(
        `build-info records candidate ${String(buildInfo.candidateId)}, expected ${candidateId}`,
      )
    }
    const finalFields = {
      ...infoFields,
      applicationVersion: buildInfo.version ?? initialBuild.version ?? null,
      coreCommit: buildInfo.coreCommit ?? coreCommit,
      uiCommit: buildInfo.uiCommit ?? uiCommit,
      lockfileSha256: buildInfo.lockfileSha256 ?? lockfileSha256,
      buildTime: buildInfo.builtAt ?? initialBuild.builtAt ?? null,
      status: 'success',
      health: health.health ?? null,
    }
    writeDeploymentInfo(unit, finalFields)
    const confirmed = await waitForLocalDeploymentInfo(
      `http://127.0.0.1:${config.port}`,
      { commit: request.commit, candidateId, digest: request.digest },
    )
    if (!confirmed.ok) {
      throw new Error(
        `the running deployment-info did not confirm success: ${JSON.stringify(confirmed)}`,
      )
    }

    const publicReadback = await waitForPublicDeployment(config, {
      commit: request.commit,
      candidateId,
      digest: request.digest,
    })
    if (!publicReadback.ok) {
      throw new Error(`public deployment readback failed: ${JSON.stringify(publicReadback)}`)
    }

    const result = {
      schema: SCHEMA,
      unit,
      product: config.product,
      status: 'SUCCESS',
      idempotent: alreadyRunning,
      candidateId,
      sourceMode,
      commit: request.commit,
      core: request.core ?? null,
      ui: request.ui ?? null,
      lockfileSha256,
      imageDigest: request.digest,
      imageReference: request.imageReference,
      runId: request.runId,
      runUrl: request.runUrl,
      publicUrl: publicUrlFor(unit),
      deploymentInfoUrl: `${publicUrlFor(unit)}/deploy/deployment-info.json`,
      startedAt: new Date(startedAt).toISOString(),
      deployedAt: deploymentTime,
      durationSeconds: Math.round((Date.now() - startedAt) / 1000),
      buildInfo: {
        candidateId: buildInfo.candidateId ?? null,
        coreCommit: buildInfo.coreCommit ?? null,
        uiCommit: buildInfo.uiCommit ?? null,
        lockfileSha256: buildInfo.lockfileSha256 ?? null,
        version: buildInfo.version ?? null,
        builtAt: buildInfo.builtAt ?? null,
        commit: buildInfo.app?.commit ?? null,
      },
      health,
      publicReadback,
      previous,
    }

    persistResult(unit, result, lastSuccessful, previousSuccessful)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
    const logFile = captureFailureLog(unit, config.container)
    log(`${unit}: failed: ${failure}`)

    const rollbackAllowed = request.rollbackAllowed !== false
    const canRollback = rollbackAllowed && previous?.imageReference && previous?.commit

    if (!canRollback) {
      const result = {
        schema: SCHEMA,
        unit,
        product: config.product,
        status: 'FAILED',
        candidateId,
        commit: request.commit,
        core: request.core ?? null,
        ui: request.ui ?? null,
        lockfileSha256,
        imageDigest: request.digest,
        runId: request.runId,
        runUrl: request.runUrl,
        publicUrl: publicUrlFor(unit),
        failure,
        failureLog: logFile,
        rollback: {
          attempted: false,
          reason: rollbackAllowed
            ? 'no previous digest-pinned image was recorded'
            : 'the request forbids rollback',
        },
        previous,
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
      }
      writeDeploymentInfo(unit, {
        ...infoFields,
        status: 'failed',
        failedCommit: request.commit,
        failedCandidateId: candidateId,
      })
      persistResult(unit, result, lastSuccessful, previousSuccessful)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      process.exitCode = 1
      return
    }

    log(`${unit}: rolling back to ${previous.commit} (${previous.imageReference})`)
    writeDeploymentInfo(unit, {
      ...infoFields,
      status: 'rolling_back',
      failedCommit: request.commit,
      failedCandidateId: candidateId,
    })

    let rollbackHealth
    let rollbackPublic
    let rollbackFailure
    try {
      const pulled = tryDocker(['pull', '--platform', 'linux/amd64', previous.imageReference])
      if (!pulled.ok) throw new Error(`previous image pull failed: ${pulled.why}`)

      writeDeploymentInfo(unit, {
        candidateId: previous.candidateId ?? null,
        sourceMode: previous.sourceMode ?? (previous.candidateId ? 'candidate' : 'published'),
        applicationVersion: previous.applicationVersion ?? null,
        commit: previous.commit,
        coreCommit: previous.core?.commit ?? previous.coreCommit ?? null,
        uiCommit: previous.ui?.commit ?? previous.uiCommit ?? null,
        lockfileSha256: previous.lockfileSha256 ?? null,
        buildTime: previous.builtAt ?? null,
        deploymentTime: new Date().toISOString(),
        imageDigest: previous.imageDigest,
        imageReference: previous.imageReference,
        runId: request.runId,
        runUrl: request.runUrl,
        status: 'rolled_back',
        failedCommit: request.commit,
        failedCandidateId: candidateId,
      })
      const expected = {
        commit: previous.commit,
        candidateId: previous.candidateId ?? null,
        digest: previous.imageDigest,
      }
      await switchImage(config, previous.imageReference, publicDirectory, expected, 'rolled_back')

      rollbackHealth = await waitForHealthy(
        config,
        config.container,
        expected,
        ['rolled_back'],
      )
      if (!rollbackHealth.ok) {
        throw new Error(`rollback health failed: ${JSON.stringify(rollbackHealth)}`)
      }
      rollbackPublic = await waitForPublicDeployment(config, {
        commit: previous.commit,
        candidateId: previous.candidateId ?? null,
        digest: previous.imageDigest,
      })
      if (!rollbackPublic.ok) {
        throw new Error(`rollback public readback failed: ${JSON.stringify(rollbackPublic)}`)
      }
    } catch (rollbackError) {
      rollbackFailure = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      log(`${unit}: rollback failed: ${rollbackFailure}`)
    }

    const result = {
      schema: SCHEMA,
      unit,
      product: config.product,
      status: rollbackFailure ? 'FAILED_ROLLBACK_FAILED' : 'FAILED_ROLLED_BACK',
      candidateId,
      commit: request.commit,
      core: request.core ?? null,
      ui: request.ui ?? null,
      lockfileSha256,
      imageDigest: request.digest,
      runId: request.runId,
      runUrl: request.runUrl,
      publicUrl: publicUrlFor(unit),
      failure,
      failureLog: logFile,
      rollback: {
        attempted: true,
        commit: previous.commit,
        candidateId: previous.candidateId ?? null,
        imageReference: previous.imageReference,
        ok: !rollbackFailure,
        health: rollbackHealth ?? null,
        publicReadback: rollbackPublic ?? null,
        failure: rollbackFailure ?? null,
      },
      previous,
      durationSeconds: Math.round((Date.now() - startedAt) / 1000),
    }
    persistResult(unit, result, lastSuccessful, previousSuccessful)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'status') {
    process.stdout.write(`${JSON.stringify(readHostStatus(), null, 2)}\n`)
  } else {
    main().catch(error => {
      log(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
  }
}
