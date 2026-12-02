/**
 * What the rollback restarts, when it replays the previous compose.
 *
 * ## The failure on 2026-12-02
 *
 * A Playground deployment failed acceptance and rolled back. The rollback
 * renamed the previous container back and started it — then replayed the
 * previous compose, which resolved `${ZEUS_PLAYGROUND_IMAGE}` from the
 * deployment's runtime env file. That file held the *candidate* image, so
 * `compose up` removed the container the rollback had just restored and brought
 * the candidate back. The report read:
 *
 *     the service set is not the previous one: playground=sha256:f9bd0f0e…
 *
 * about the image the deployment had failed on, as though the rollback had not
 * run at all.
 *
 * The snapshot records `imageReference` and `configDigest` for every service,
 * and the function's own comment already said the digests were "pinned into the
 * environment the snapshot's compose reads". The code passed the env file
 * through untouched.
 *
 * ## Why this runs a child process
 *
 * `compose` shells out to `docker` and swallows its stderr into a boolean. The
 * reference it tried to pull is therefore not in the rollback's report — it is
 * in docker's own output, which the child process inherits. Running the
 * scenario as a program and reading that output is the only way to assert what
 * compose was actually asked to run, rather than what the rollback says about
 * itself.
 *
 * The digests are fabricated, so the pull fails. That failure is the
 * observation: its message names the reference the replay used.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

const ROOT = process.cwd()
const DOCKER = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' })
const dockerReady = DOCKER.status === 0
const suite = dockerReady ? describe : describe.skip
if (!dockerReady) {
  console.warn('[rollback-image-pinning] skipping: no docker daemon')
}

const PREVIOUS_DIGEST = `sha256:${'1'.repeat(64)}`
const CANDIDATE_DIGEST = `sha256:${'2'.repeat(64)}`

/** The scenario, as a program the test can read the output of. */
function scenarioSource(dir) {
  return `
import fs from 'node:fs'
import path from 'node:path'
import { buildDeploymentScope } from ${JSON.stringify(path.join(ROOT, 'scripts/deployment/deployment-scope.mjs'))}
import { readTopology } from ${JSON.stringify(path.join(ROOT, 'scripts/deployment/production-topology.mjs'))}
import { rollbackDeployment } from ${JSON.stringify(path.join(ROOT, 'scripts/deployment/transaction.mjs'))}

const dir = ${JSON.stringify(dir)}
const stateDir = path.join(dir, 'state')
fs.mkdirSync(stateDir, { recursive: true })
const snapshotPath = path.join(dir, 'previous-compose.yml')
const envFile = path.join(dir, 'runtime.env')

fs.writeFileSync(snapshotPath, 'services:\\n  playground:\\n    image: \${ZEUS_PLAYGROUND_IMAGE}\\n')
fs.writeFileSync(envFile, 'ZEUS_PLAYGROUND_IMAGE=ccr.ccs.tencentyun.com/zeus123/playground@${CANDIDATE_DIGEST}\\n')

const layout = {
  products: {
    'webc-studio': 'http://127.0.0.1:18080/webc.html',
    'native-lab': 'http://127.0.0.1:18080/',
    admin: 'http://127.0.0.1:8080/',
    'ai-workbench': 'http://127.0.0.1:8083/',
  },
  containers: { playground: 'zeus-pin-playground' },
  ports: { playgroundHost: 18080, playgroundSandbox: 18081, admin: 8080, workbench: 8083 },
  dataDirs: {},
}
const scope = buildDeploymentScope({ unit: 'playground', topology: readTopology(process.cwd()), layout, products: ['playground'] })

await rollbackDeployment(
  { containers: { playground: { name: 'zeus-pin-playground', imageId: 'sha256:${'3'.repeat(64)}', running: true } }, buildInfos: {}, renamed: [] },
  layout,
  { aiWorkspace: undefined },
  {
    projectName: 'zeus-pin',
    stateDir,
    composeFile: snapshotPath,
    envFile,
    mode: 'online',
    previousSnapshot: {
      composeProject: 'zeus-playground',
      composeSnapshotPath: snapshotPath,
      services: [{
        serviceId: 'playground',
        containerName: 'zeus-pin-playground',
        imageReference: 'ccr.ccs.tencentyun.com/zeus123/zeus-playground@${PREVIOUS_DIGEST}',
        configDigest: '${PREVIOUS_DIGEST}',
        wasRunning: true,
      }],
    },
  },
  envFile,
  { scope, deployId: 'pin-check', composeStop: () => undefined, waitForHealth: () => true, fetchBuildInfo: () => undefined, renameContainer: () => true, startContainer: () => true },
).catch(() => {})
`
}

suite('a snapshot replay restarts the image that was running', () => {
  it('compose is asked for the snapshot digest, not the candidate', { timeout: 180_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-pin-'))
    const script = path.join(dir, 'scenario.mjs')
    try {
      fs.writeFileSync(script, scenarioSource(dir))
      const result = spawnSync(process.execPath, [script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 150_000,
      })

      /*
       * Docker prints the pull failure to stderr; the rollback's own report
       * only says "compose up failed". The reference is in the former.
       */
      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
      assert.ok(
        output.includes(PREVIOUS_DIGEST),
        `compose was not asked for the snapshot image; output:\n${output.slice(-2500)}`,
      )
      assert.ok(
        !output.includes(CANDIDATE_DIGEST),
        `the candidate image reached the replay:\n${output.slice(-2500)}`,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
