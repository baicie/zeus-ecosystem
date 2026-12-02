/**
 * The removal that failed on 2026-12-02, against a real daemon.
 *
 * ## What went wrong
 *
 * A Playground deployment renamed `zeus-playground` to
 * `zeus-playground-r44-rollback-<stamp>` to preserve it, started the candidate,
 * failed acceptance, and rolled back. The rollback asked the guard to remove the
 * container it had renamed, and the guard refused:
 *
 *     refusing to remove zeus-playground-r44-rollback-…:
 *     … is not one of this deployment's containers
 *
 * The removal carried no service key — `nameToKey` looks names up in
 * `layout.containers`, which holds layout names, not the renamed form — and a
 * removal with no key and a name outside the scope is refused. The rollback
 * could not clear its own preserved container, the candidate had already been
 * stopped, and production served nothing until the compose file was applied by
 * hand.
 *
 * ## What this asserts
 *
 * The two facts that identify a renamed container are the service key it
 * belongs to and the id the rename recorded. With both, the guard authorizes;
 * with a different id under the same name, it still refuses. Nothing here
 * loosens the name check for a container this deployment never had.
 *
 * A real container is used because the guard reads the id and the compose
 * project label from the daemon. A mock would answer whatever the test told it,
 * which is the shape that let the original defect pass its own tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { buildDeploymentScope } from '../../deployment/deployment-scope.mjs'
import { DECISIONS, authorizeMutation } from '../../deployment/mutation-guard.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'

const IMAGE = 'zeus-playground:local'
const PROJECT = 'zeus-playground'
const RUN = `${process.pid}-${randomBytes(4).toString('hex')}`
const NAME = `zeus-removal-check-${RUN}`
const PRESERVED = `${NAME}-r44-rollback-test`

const dockerReady = spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' }).status === 0
const suite = dockerReady ? describe : describe.skip
if (!dockerReady) {
  console.warn(`[rollback-removal] skipping: image ${IMAGE} is not available`)
}

function docker(...args) {
  return spawnSync('docker', args, { encoding: 'utf8' })
}

function idOf(name) {
  const result = docker('inspect', '--format', '{{.Id}}', name)
  return result.status === 0 ? result.stdout.trim() : undefined
}

const TOPOLOGY = readTopology(process.cwd())

const SCOPE = buildDeploymentScope({
  unit: 'playground',
  topology: TOPOLOGY,
  layout: {
    products: {
      'webc-studio': 'http://127.0.0.1:18080/webc.html',
      'native-lab': 'http://127.0.0.1:18080/',
      admin: 'http://127.0.0.1:8080/',
      'ai-workbench': 'http://127.0.0.1:8083/',
    },
    containers: { playground: NAME },
    ports: { playgroundHost: 18080, playgroundSandbox: 18081, admin: 8080, workbench: 8083 },
    dataDirs: {},
  },
  products: ['playground'],
})

/** A running container carrying this deployment's compose project label. */
function start(name) {
  const result = docker(
    'run', '-d', '--name', name,
    '--label', `com.docker.compose.project=${PROJECT}`,
    '--label', 'com.docker.compose.service=playground',
    '--entrypoint', 'sleep', IMAGE, 'infinity',
  )
  assert.equal(result.status, 0, `docker run failed: ${result.stderr}`)
  return idOf(name)
}

/** What the guard is told about the container, read from the daemon. */
function observe(name) {
  return { containerId: idOf(name), composeProject: PROJECT }
}

suite('the rollback can remove a container it renamed', () => {
  let recordedId

  before(() => {
    docker('rm', '-f', NAME)
    docker('rm', '-f', PRESERVED)
    recordedId = start(NAME)
    /* The deployment's own move, and the point the transcript is about. */
    assert.equal(docker('rename', NAME, PRESERVED).status, 0)
  })

  after(() => {
    docker('rm', '-f', NAME)
    docker('rm', '-f', PRESERVED)
  })

  it('the name alone is not enough — this is the refusal that caused the outage', () => {
    const verdict = authorizeMutation(
      SCOPE,
      { operation: 'remove', containerName: PRESERVED },
      observe(PRESERVED),
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
    assert.ok(verdict.problems.some(problem => problem.includes('not one of this deployment')))
  })

  it('the key and the recorded id authorize it', () => {
    const verdict = authorizeMutation(
      SCOPE,
      { operation: 'remove', serviceKey: 'playground', containerName: PRESERVED, expectedContainerId: recordedId },
      observe(PRESERVED),
    )
    assert.equal(verdict.decision, DECISIONS.AUTHORIZED, JSON.stringify(verdict.problems))
  })

  it('a different container under that name is still refused', () => {
    /*
     * A hand-recreated container inherits the name, not the identity. The id in
     * the rename record is what the rollback actually moved aside, and anything
     * else wearing that name is not it.
     */
    const verdict = authorizeMutation(
      SCOPE,
      {
        operation: 'remove',
        serviceKey: 'playground',
        containerName: PRESERVED,
        expectedContainerId: `sha256:${'b'.repeat(64)}`,
      },
      observe(PRESERVED),
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  it('the container that would have caused the outage is the one from the transcript', () => {
    /* The rename preserved the container rather than replacing it. */
    assert.equal(idOf(PRESERVED), recordedId)
    assert.equal(idOf(NAME), undefined)
  })
})
