/**
 * What the rollback asks the guard to do, at the call site.
 *
 * ## Why this exists next to `rollback-recovery.test.mjs`
 *
 * That file proves the guard's rule: a renamed container is authorized by its
 * service key and recorded id. This one proves the rollback *passes them*.
 * They are different failures — the rule was right on 2026-12-02 and the call
 * site handed it `undefined`, so the container the deployment had renamed was
 * refused.
 *
 * ## How it stays honest without a compose stack
 *
 * `rollbackDeployment` takes its container operations through `dependencies`,
 * so the two calls that matter here — the removal of the candidate, and the
 * rename back — are recorded rather than executed. Everything else runs for
 * real: the scope, the previous-state check, the guard, and the audit.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { buildDeploymentScope } from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'
import { rollbackDeployment } from '../../deployment/transaction.mjs'

const TOPOLOGY = readTopology(process.cwd())

function layoutFor(name) {
  return {
    products: {
      'webc-studio': 'http://127.0.0.1:18080/webc.html',
      'native-lab': 'http://127.0.0.1:18080/',
      admin: 'http://127.0.0.1:8080/',
      'ai-workbench': 'http://127.0.0.1:8083/',
    },
    containers: { playground: name },
    ports: { playgroundHost: 18080, playgroundSandbox: 18081, admin: 8080, workbench: 8083 },
    dataDirs: {},
  }
}

describe('the rollback hands the guard the facts that identify a renamed container', () => {
  it('removes the preserved container by key and recorded id', { timeout: 120_000 }, async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-callsite-'))
    const name = 'zeus-callsite-playground'
    const preserved = `${name}-r44-rollback-2026-12-02T06-11-53-160Z`
    const recordedId = 'c'.repeat(64)

    try {
      const scope = buildDeploymentScope({
        unit: 'playground',
        topology: TOPOLOGY,
        layout: layoutFor(name),
        products: ['playground'],
      })

      const renames = []
      const audits = []

      /*
       * The rename-back fails, which is the branch that removes the preserved
       * container — the one that was refused on the host.
       *
       * The rollback is expected to report that it could not fully restore: the
       * restart step runs compose against a layout this test does not build.
       * What is asserted is the audit, which is written before any of that —
       * the question here is what the rollback asked the guard to do, not
       * whether a compose stack came back.
       */
      await rollbackDeployment(
        {
          containers: { playground: { name, imageId: `sha256:${'a'.repeat(64)}`, running: true } },
          buildInfos: {},
          renamed: [{ from: preserved, to: name, containerId: recordedId }],
        },
        layoutFor(name),
        { aiWorkspace: undefined },
        {
          projectName: 'zeus-callsite',
          stateDir,
          composeFile: 'infra/deployment/production/playground/compose.yml',
        },
        undefined,
        {
          scope,
          deployId: 'callsite-check',
          audit: entry => audits.push(entry),
          composeStop: () => undefined,
          composeUp: () => undefined,
          waitForHealth: () => true,
          fetchBuildInfo: () => undefined,
          /* Nothing holds the layout name, so only the removal branch runs. */
          inspectContainerId: () => undefined,
          renameContainer: (from, to) => {
            renames.push({ from, to })
            return false
          },
          startContainer: () => true,
        },
      ).catch(() => {
        /* The restore failure is not this test's subject; the audit is. */
      })

      /*
       * The removal of the preserved container is the call that was refused.
       * Its intent must carry both facts; the audit is what proves it reached
       * the guard rather than being dropped on the way.
       */
      const preservedRemoval = audits.find(
        entry => entry.operation === 'remove' && entry.containerName === preserved,
      )
      assert.ok(preservedRemoval, `no removal of ${preserved} was attempted; audits: ${JSON.stringify(audits.map(a => [a.operation, a.containerName]))}`)
      assert.equal(preservedRemoval.decision, 'AUTHORIZED', JSON.stringify(preservedRemoval.problems))
      assert.equal(preservedRemoval.serviceKey, 'playground')
      assert.ok(
        preservedRemoval.problems.length === 0,
        'the guard must have accepted the renamed container',
      )
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
