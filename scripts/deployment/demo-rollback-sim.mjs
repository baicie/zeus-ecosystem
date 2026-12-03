/**
 * Proves the demo deploy's health-failure rollback on an isolated stack.
 *
 * The simulation starts its own registry, compose project, container, port and
 * state directory. It never reads the production runtime file and never names
 * a production container. The two images are built from `nginx:alpine`:
 *
 *   prev  revision label = prev,  build-info commit = prev   -> healthy
 *   bad   revision label = bad,   build-info commit = wrong  -> health fails
 *
 * The same `demo-deploy.mjs` used by the workflow deploys both. The second
 * deployment must fail, restore the previous digest, and verify the restored
 * container before the simulation reports PASS.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const deployScript = resolve(here, 'demo-deploy.mjs')
const registryName = 'zeus-r27-sim-registry'
const containerName = 'zeus-r27-rollback-sim'
const projectName = 'zeus-r27-sim'
const port = 19080
const registryPort = 5050
const repository = `127.0.0.1:${registryPort}/zeus-r27-sim`
const workRoot = resolve(process.env.RUNNER_TEMP ?? '/tmp', 'zeus-r27-rollback-sim')
const reportPath = resolve('temp/demo-rollback/report.json')

const prevCommit = '1'.repeat(40)
const badCommit = '2'.repeat(40)
const wrongCommit = 'f'.repeat(40)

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

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

function buildInfo(commit) {
  return {
    schema: 'zeus.build-info/v1',
    products: ['playground'],
    product: 'playground',
    version: 'r27-sim',
    builtAt: new Date().toISOString(),
    app: { repository: 'local/r27-sim', commit },
    artifactDigest: sha256(`r27-sim:${commit}`),
  }
}

function buildAndPush(name, labelCommit, contentCommit) {
  const context = join(workRoot, 'images', name)
  mkdirSync(context, { recursive: true })
  write(
    join(context, 'Dockerfile'),
    [
      'FROM nginx:alpine',
      'ARG COMMIT',
      'LABEL org.opencontainers.image.revision=$COMMIT',
      'COPY build-info.json /usr/share/nginx/html/build-info.json',
      '',
    ].join('\n'),
  )
  write(join(context, 'build-info.json'), `${JSON.stringify(buildInfo(contentCommit), null, 2)}\n`)

  const tag = `${repository}:${name}`
  docker(['build', '--tag', tag, '--build-arg', `COMMIT=${labelCommit}`, context], {
    stdio: 'inherit',
  })
  docker(['push', tag], { stdio: 'inherit' })

  const repoDigest = docker(['image', 'inspect', tag, '--format', '{{index .RepoDigests 0}}'])
  const digest = repoDigest.slice(repoDigest.indexOf('@') + 1)
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`${tag} has no registry digest: ${repoDigest}`)
  }
  return {
    tag,
    digest,
    imageReference: `${repository}@${digest}`,
  }
}

function writeCompose() {
  const compose = join(workRoot, 'compose.yml')
  write(
    compose,
    `services:
  playground:
    image: \${ZEUS_PLAYGROUND_IMAGE:?}
    container_name: ${containerName}
    restart: "no"
    ports:
      - "127.0.0.1:${port}:80"
    volumes:
      - \${ZEUS_PLAYGROUND_DEPLOY_INFO_DIR}:/usr/share/nginx/html/deploy:ro
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1/"]
      interval: 2s
      timeout: 2s
      retries: 2
`,
  )
  write(join(workRoot, 'runtime.env'), '')
  return compose
}

function deploymentEnvironment(compose) {
  return {
    ...process.env,
    ZEUS_DEMO_TEST_MODE: '1',
    ZEUS_DEMO_TEST_COMPOSE: compose,
    ZEUS_DEMO_TEST_PROJECT: projectName,
    ZEUS_DEMO_TEST_SERVICE: 'playground',
    ZEUS_DEMO_TEST_CONTAINER: containerName,
    ZEUS_DEMO_TEST_PORT: String(port),
    ZEUS_DEMO_TEST_HEALTH_PATH: '/',
    ZEUS_DEMO_TEST_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ZEUS_DEMO_STATE_ROOT: join(workRoot, 'state'),
    ZEUS_DEMO_RUNTIME_ENV: join(workRoot, 'runtime.env'),
  }
}

function deploy({ environment, unit, product, commit, image, build, runId }) {
  const payload = {
    schema: 'zeus.ecosystem.demo-deploy-request/v1',
    unit,
    product,
    commit,
    imageReference: image.imageReference,
    digest: image.digest,
    runId,
    runUrl: 'local://r27-rollback-sim',
    build,
    rollbackAllowed: true,
  }
  const result = spawnSync(process.execPath, [deployScript, 'deploy'], {
    input: `${JSON.stringify(payload)}\n`,
    encoding: 'utf8',
    env: environment,
    timeout: 600000,
  })
  let output
  try {
    output = JSON.parse(result.stdout)
  } catch {
    output = undefined
  }
  return {
    status: result.status,
    signal: result.signal,
    output,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

async function waitForRegistry() {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${registryPort}/v2/`, {
        signal: AbortSignal.timeout(2000),
      })
      if (response.ok) return
    } catch {
      // Not listening yet.
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('the isolated registry did not become reachable')
}

async function httpJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
  return response.json()
}

async function main() {
  const startedAt = new Date()
  rmSync(workRoot, { recursive: true, force: true })
  mkdirSync(workRoot, { recursive: true })
  for (const name of [containerName, registryName]) {
    tryDocker(['rm', '-f', name])
  }

  let report
  try {
    docker(
      [
        'run',
        '-d',
        '--name',
        registryName,
        '-p',
        `127.0.0.1:${registryPort}:5000`,
        'registry:2',
      ],
      { stdio: 'inherit' },
    )
    await waitForRegistry()

    const prev = buildAndPush('prev', prevCommit, prevCommit)
    const bad = buildAndPush('bad', badCommit, wrongCommit)
    const compose = writeCompose()
    const environment = deploymentEnvironment(compose)

    const first = deploy({
      environment,
      unit: 'playground',
      product: 'playground',
      commit: prevCommit,
      image: prev,
      build: { version: 'r27-sim', builtAt: new Date().toISOString() },
      runId: 1,
    })
    if (first.status !== 0 || first.output?.status !== 'SUCCESS') {
      throw new Error(
        `the healthy baseline did not deploy: status=${first.status} output=${first.stdout} stderr=${first.stderr}`,
      )
    }

    const second = deploy({
      environment,
      unit: 'playground',
      product: 'playground',
      commit: badCommit,
      image: bad,
      build: { version: 'r27-sim', builtAt: new Date().toISOString() },
      runId: 2,
    })

    const finalRevision = docker([
      'inspect',
      containerName,
      '--format',
      '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    ])
    const finalBuildInfo = await httpJson(`http://127.0.0.1:${port}/build-info.json`)
    const finalDeploymentInfo = await httpJson(
      `http://127.0.0.1:${port}/deploy/deployment-info.json`,
    )
    const failureLog = second.output?.failureLog
    const failureLogBytes =
      failureLog && existsSync(failureLog) ? statSync(failureLog).size : 0

    const checks = {
      candidateFailed: second.status !== 0,
      candidateStatus: second.output?.status === 'FAILED_ROLLED_BACK',
      rollbackReported: second.output?.rollback?.ok === true,
      finalRevisionIsPrevious: finalRevision === prevCommit,
      finalBuildInfoIsPrevious: finalBuildInfo.app?.commit === prevCommit,
      finalDeploymentStatus: finalDeploymentInfo.status === 'rolled_back',
      finalDeploymentCommit: finalDeploymentInfo.commit === prevCommit,
      failedCommitRecorded: finalDeploymentInfo.failedCommit === badCommit,
      failureLogRetained: failureLogBytes > 0,
    }
    const passed = Object.values(checks).every(Boolean)

    report = {
      schema: 'zeus.ecosystem.demo-rollback-simulation/v1',
      status: passed ? 'PASS' : 'FAIL',
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      isolation: {
        project: projectName,
        container: containerName,
        port,
        registry: `127.0.0.1:${registryPort}`,
        stateRoot: join(workRoot, 'state'),
      },
      baseline: { commit: prevCommit, ...prev },
      candidate: { commit: badCommit, ...bad },
      firstDeployment: first.output,
      secondDeployment: second.output,
      final: {
        revision: finalRevision,
        buildInfoCommit: finalBuildInfo.app?.commit ?? null,
        deploymentInfo: finalDeploymentInfo,
        failureLog,
        failureLogBytes,
      },
      checks,
    }

    write(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!passed) process.exitCode = 1
  } finally {
    for (const name of [containerName, registryName]) {
      tryDocker(['rm', '-f', name])
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const failure = {
      schema: 'zeus.ecosystem.demo-rollback-simulation/v1',
      status: 'FAIL',
      finishedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    }
    try {
      write(reportPath, `${JSON.stringify(failure, null, 2)}\n`)
    } catch {
      // The report path is best effort when the workspace itself is broken.
    }
    console.error(failure.error)
    process.exit(1)
  })
}
