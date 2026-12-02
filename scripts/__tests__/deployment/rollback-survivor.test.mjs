/**
 * The rollback must not delete the container it just restored.
 *
 * ## What the evidence showed
 *
 * The 2026-12-02 isolation matrix ran ten failure scenarios on the Playground
 * and Admin units and every one of them ended with the unit reporting
 * `playground=absent`. The mutation audit for one injection reads, in order:
 *
 *     rename  zeus-…-playground                       exit 0
 *     stop    zeus-…-playground-r44-rollback-<stamp>   exit 0
 *     compose-stop                                     exit 0
 *     remove  zeus-…-playground                        ok
 *     remove  zeus-…-playground-r44-rollback-<stamp>   ok
 *
 * The first two lines are the deployment preserving the previous container.
 * The last two are the rollback destroying both the name and the container that
 * was supposed to be renamed back into it.
 *
 * ## Why it happened
 *
 * `rollbackDeployment` walked `previous.renamed` twice. The first loop renamed
 * the preserved container back to its layout name and started it — and left the
 * entry in the list. The second, state-driven loop then found that same entry,
 * saw a container occupying `entry.to` (the one the first loop had restored),
 * removed it to "clear the way", and then failed to rename from a name that no
 * longer existed. `entry.from` was gone too, so its removal reported success
 * and the entry landed in `removedStale`.
 *
 * ## What this asserts
 *
 * A real container, a real rename, and the real rollback. The injected readers
 * answer about a stack that is entirely on its previous images, because the
 * defect is not about which image is running — it is about which container is
 * allowed to survive the repair. A mock of `removeContainer` would answer
 * whatever this file told it to, which is the shape that let the defect pass.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import { buildDeploymentScope } from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'
import { rollbackDeployment } from '../../deployment/transaction.mjs'

const IMAGE = 'zeus-playground:local'
const RUN = `${process.pid}-${randomBytes(4).toString('hex')}`
const LAYOUT_NAME = `zeus-rollback-survivor-${RUN}-playground`
const PRESERVED = `${LAYOUT_NAME}-r44-rollback-test`

const dockerReady = spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' }).status === 0
const suite = dockerReady ? describe : describe.skip
if (!dockerReady) {
  console.warn(`[rollback-survivor] skipping: image ${IMAGE} is not available`)
}

function docker(...args) {
  return spawnSync('docker', args, { encoding: 'utf8' })
}

function idOf(name) {
  const result = docker('inspect', '--format', '{{.Id}}', name)
  return result.status === 0 ? result.stdout.trim() : undefined
}

/**
 * The id of the *image* a container runs.
 *
 * `.Id` on a container is its own id; `.Image` is the config digest of the
 * bytes, which is what `previous-state.json` records as `imageId` and what the
 * rollback compares against. Conflating the two makes the candidate-leftover
 * check believe every service is on the wrong image.
 */
function imageIdOf(name) {
  const result = docker('inspect', '--format', '{{.Image}}', name)
  return result.status === 0 ? result.stdout.trim() : undefined
}

const TOPOLOGY = readTopology(process.cwd())

const layout = {
  schema: 'zeus.deployment-layout/v1',
  environment: 'local',
  allowedHosts: ['127.0.0.1'],
  allowedPorts: ['443'],
  sandboxUrl: 'http://127.0.0.1:18081/sandbox.html',
  products: {
    'webc-studio': 'http://127.0.0.1:18080/webc.html',
    'native-lab': 'http://127.0.0.1:18080/',
    admin: 'http://127.0.0.1:8080/',
    'ai-workbench': 'http://127.0.0.1:8083/',
  },
  containers: { playground: LAYOUT_NAME },
  ports: { playgroundHost: 18080, playgroundSandbox: 18081, admin: 8080, workbench: 8083 },
  dataDirs: {},
}

const SCOPE = buildDeploymentScope({
  unit: 'playground',
  topology: TOPOLOGY,
  layout,
  products: ['playground'],
})

suite('the rollback keeps the container it renamed back', () => {
  let previousId
  let containerId

  before(() => {
    docker('rm', '-f', LAYOUT_NAME)
    docker('rm', '-f', PRESERVED)
    const started = docker(
      'run', '-d', '--name', LAYOUT_NAME,
      '--label', `com.docker.compose.project=${SCOPE.composeProject}`,
      '--label', 'com.docker.compose.service=playground',
      '--entrypoint', 'sleep', IMAGE, 'infinity',
    )
    assert.equal(started.status, 0, `docker run failed: ${started.stderr}`)
    containerId = idOf(LAYOUT_NAME)
    previousId = imageIdOf(LAYOUT_NAME)
    /* The deployment's own move, and the state the rollback has to undo. */
    assert.equal(docker('rename', LAYOUT_NAME, PRESERVED).status, 0)
    assert.equal(docker('stop', PRESERVED).status, 0)
  })

  after(() => {
    docker('rm', '-f', LAYOUT_NAME)
    docker('rm', '-f', PRESERVED)
  })

  it('restores the container to its layout name instead of removing it', async () => {
    const previous = {
      containers: {
        playground: {
          key: 'playground',
          name: LAYOUT_NAME,
          image: IMAGE,
          imageId: previousId,
          running: true,
          mounts: [],
          env: {},
          containerId,
          composeProject: SCOPE.composeProject,
        },
      },
      buildInfos: {},
      renamed: [{ from: PRESERVED, to: LAYOUT_NAME, containerId }],
    }

    const summary = await rollbackDeployment(
      previous,
      layout,
      {},
      { mode: 'local', projectName: SCOPE.composeProject, images: {} },
      '/dev/null',
      {
        scope: SCOPE,
        composeStop: () => {},
        /*
         * Every service is at its previous image, so the state-driven pass
         * decides START. That is the branch the defect is in: the first loop
         * has already done the work, and the second must not do it again.
         */
        inspectImageId: name =>
          ({
            [LAYOUT_NAME]: previousId,
            [PRESERVED]: previousId,
          })[name],
        renameContainer: (from, to) => docker('rename', from, to).status === 0,
        startContainer: name => docker('start', name).status === 0,
        waitForHealth: () => true,
        fetchBuildInfo: () => undefined,
      },
    )

    /*
     * The container has its layout name back, and it is the same one.
     *
     * `idOf(LAYOUT_NAME)` compares against the id the deployment preserved: a
     * container recreated from the image would be a new id and would pass a
     * check that only asked "is something there".
     */
    assert.equal(
      idOf(LAYOUT_NAME),
      containerId,
      `the restored container should be the preserved one; ${JSON.stringify(summary)}`,
    )
    assert.equal(idOf(PRESERVED), undefined, 'the rollback name must not survive')
    assert.equal(summary.services?.find(entry => entry.serviceId === 'playground')?.restored, true)
  })
})
