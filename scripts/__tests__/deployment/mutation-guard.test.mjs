/**
 * The gate a mutation cannot get around.
 *
 * ## The case these tests exist for
 *
 * The accident's rollback printed
 *
 *     refusing to repair containers this deployment does not own:
 *       admin: FOREIGN_PROJECT; …
 *
 * and then removed all three anyway. The refusal was a message. These tests
 * assert the operation did not happen — not that a function returned `false`,
 * and not that a string was logged. Each one installs a recorder where the
 * container operation would run and asserts the recorder was never called.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { buildDeploymentScope } from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'
import {
  DECISIONS,
  MUTATION_OPERATIONS,
  ScopeRefusal,
  authorizeMutation,
  mutate,
  ownershipOf,
} from '../../deployment/mutation-guard.mjs'

const topology = readTopology(process.cwd())

function layout() {
  return {
    products: {
      'webc-studio': 'https://playground.example/webc.html',
      'native-lab': 'https://playground.example/',
      admin: 'https://admin.example/',
      'ai-workbench': 'https://ai.example/',
    },
    containers: {
      playground: 'zeus-playground',
      admin: 'zeus-admin',
      aiHost: 'zeus-ai-host',
      workbench: 'zeus-ai-workbench',
    },
    ports: { playgroundHost: 18080, playgroundSandbox: 18081, admin: 8080, workbench: 8083 },
    dataDirs: { admin: '/home/ubuntu/zeus-admin/data', ai: '/home/ubuntu/zeus-ai/data' },
  }
}

const playgroundScope = buildDeploymentScope({
  unit: 'playground',
  topology,
  layout: layout(),
  products: ['playground'],
})

const aiScope = buildDeploymentScope({
  unit: 'ai',
  topology,
  layout: layout(),
  products: ['ai-workbench'],
})

/** Records every Docker call that was allowed to run. */
function recorder() {
  const calls = []
  return {
    calls,
    perform: label => {
      calls.push(label)
      return { status: 0 }
    },
  }
}

describe('authorizeMutation', () => {
  test('a service in scope is authorized', () => {
    const verdict = authorizeMutation(playgroundScope, {
      operation: 'stop',
      serviceKey: 'playground',
      containerName: 'zeus-playground',
    })
    assert.equal(verdict.decision, DECISIONS.AUTHORIZED)
  })

  test('a service outside the scope is refused', () => {
    for (const foreign of ['admin', 'aiHost', 'workbench']) {
      const verdict = authorizeMutation(playgroundScope, {
        operation: 'stop',
        serviceKey: foreign,
        containerName: `zeus-${foreign === 'workbench' ? 'ai-workbench' : foreign}`,
      })
      assert.equal(verdict.decision, DECISIONS.REFUSED, foreign)
    }
  })

  test('a container name outside the scope is refused even without a key', () => {
    const verdict = authorizeMutation(playgroundScope, {
      operation: 'remove',
      containerName: 'zeus-admin',
    })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('the observed compose project decides over the name', () => {
    /*
     * A container named `zeus-playground` that belongs to somebody else's
     * project. The name is the scope's; the label is not; the label wins.
     */
    const verdict = authorizeMutation(
      playgroundScope,
      { operation: 'stop', serviceKey: 'playground', containerName: 'zeus-playground' },
      { composeProject: 'somebody-elses-project' },
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
    assert.ok(verdict.problems.some(problem => problem.includes('somebody-elses-project')))
  })

  test('a recreated container is refused by id', () => {
    /*
     * The name survived; the container did not. This is the check a name can
     * never make.
     */
    const verdict = authorizeMutation(
      playgroundScope,
      {
        operation: 'remove',
        serviceKey: 'playground',
        expectedContainerId: 'aaa111',
      },
      { containerId: 'bbb222', composeProject: 'zeus-playground' },
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
    assert.ok(verdict.problems.some(problem => problem.includes('aaa111')))
  })

  test('an intent built against another scope is refused', () => {
    const verdict = authorizeMutation(playgroundScope, {
      operation: 'stop',
      serviceKey: 'playground',
      scopeSha256: aiScope.scopeSha256,
    })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('no scope at all is refused rather than unscoped', () => {
    const verdict = authorizeMutation(undefined, { operation: 'remove', containerName: 'zeus-admin' })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('an operation the guard does not know is refused', () => {
    const verdict = authorizeMutation(playgroundScope, { operation: 'docker-system-prune' })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('a data restore outside the scope is refused', () => {
    /*
     * The Playground has no server-side data directory. Restoring Admin's
     * database during a Playground rollback is exactly the cross-unit write the
     * brief forbids, and it is a path rather than a container.
     */
    const verdict = authorizeMutation(playgroundScope, {
      operation: 'restore-data',
      dataPath: '/home/ubuntu/zeus-admin/data/admin.sqlite',
    })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
    assert.ok(verdict.problems.some(problem => problem.includes('/home/ubuntu/zeus-admin/data')))
  })

  test('a data restore inside the scope is authorized', () => {
    /*
     * The AI unit is stateless now — the workbench is BYOK and keeps nothing
     * server-side — so the unit that still owns a database is the one that
     * shows a restore being permitted.
     */
    const adminScope = buildDeploymentScope({
      unit: 'admin',
      topology,
      layout: layout(),
      products: ['admin'],
    })
    const verdict = authorizeMutation(adminScope, {
      operation: 'restore-data',
      dataPath: '/home/ubuntu/zeus-admin/data/admin.sqlite',
    })
    assert.equal(verdict.decision, DECISIONS.AUTHORIZED)
  })

  test('the AI unit has no data path to restore at all', () => {
    const verdict = authorizeMutation(aiScope, {
      operation: 'restore-data',
      dataPath: '/home/ubuntu/zeus-ai/data/ai-host.sqlite',
    })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
    assert.ok(verdict.problems.some(problem => problem.includes('none')))
  })

  test('a data path that only shares a prefix is refused', () => {
    /*
     * `/srv/zeus-ai/data-other` starts with `/srv/zeus-ai/data` and is a
     * different directory. String prefixes are not containment.
     */
    const verdict = authorizeMutation(aiScope, {
      operation: 'restore-data',
      dataPath: '/srv/zeus-ai/data-other/ai.sqlite',
    })
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })
})

describe('a container this deployment renamed', () => {
  /*
   * ## The 2026-12-02 outage, as one assertion
   *
   * A Playground deployment renamed `zeus-playground` to
   * `zeus-playground-r44-rollback-<stamp>` to preserve it, started the new
   * container, failed acceptance, and rolled back. The rollback tried to remove
   * the renamed container and was refused — "is not one of this deployment's
   * containers" — because the removal carried no service key and the long name
   * is not in `scope.containerNames`.
   *
   * The refusal was correct by the rule it applied and fatal by its effect: the
   * deployment could not put back the container it had moved aside, the new one
   * had already been removed, and production served nothing until the original
   * compose file was applied by hand.
   *
   * A renamed container is identified by the id the rename recorded. That is
   * the fact the rollback has and the name check does not.
   */
  const renamed = 'zeus-playground-r44-rollback-2026-12-02T06-11-53-160Z'
  const recordedId = '9ae0f0d804a92f21e9cfdf4bc765cf96a143a0fea983389fe63506b72c55a908'

  test('is refused without the facts that identify it', () => {
    const verdict = authorizeMutation(
      playgroundScope,
      { operation: 'remove', containerName: renamed },
      { containerId: recordedId, composeProject: 'zeus-playground' },
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('is authorized by its service key and the recorded id', () => {
    const verdict = authorizeMutation(
      playgroundScope,
      { operation: 'remove', serviceKey: 'playground', containerName: renamed, expectedContainerId: recordedId },
      { containerId: recordedId, composeProject: 'zeus-playground' },
    )
    assert.equal(verdict.decision, DECISIONS.AUTHORIZED)
  })

  test('a different container under that name is still refused', () => {
    /*
     * The name survived the rename; a hand-recreated container did not. Passing
     * the id must not turn the name into the authority — this is the check that
     * keeps a recovery from removing somebody's replacement.
     */
    const verdict = authorizeMutation(
      playgroundScope,
      { operation: 'remove', serviceKey: 'playground', containerName: renamed, expectedContainerId: recordedId },
      { containerId: 'a-replacement-container-id', composeProject: 'zeus-playground' },
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('another unit\'s renamed container is still refused', () => {
    const verdict = authorizeMutation(
      playgroundScope,
      { operation: 'remove', serviceKey: 'admin', containerName: 'zeus-admin-r44-rollback-2026', expectedContainerId: 'abc' },
      { containerId: 'abc', composeProject: 'zeus-admin' },
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })
})

describe('mutate', () => {
  test('an authorized operation runs once and is audited twice', () => {
    const audit = []
    const record = recorder()
    const result = mutate({
      scope: playgroundScope,
      intent: { operation: 'stop', serviceKey: 'playground', transactionId: 'tx-1' },
      audit: entry => audit.push(entry),
      perform: () => record.perform('stop'),
    })
    assert.deepEqual(record.calls, ['stop'])
    assert.deepEqual(result, { status: 0 })
    assert.equal(audit[0].decision, DECISIONS.AUTHORIZED)
    assert.equal(audit[1].decision, DECISIONS.EXECUTED)
    assert.equal(audit[1].transactionId, 'tx-1')
  })

  test('a refused operation does not run, and says so', () => {
    /*
     * ## The accident, as one assertion
     *
     * `admin` is not this deployment's. The operation must throw, the Docker
     * call must not happen, and the audit must carry the refusal rather than a
     * gap.
     */
    const audit = []
    const record = recorder()
    assert.throws(
      () =>
        mutate({
          scope: playgroundScope,
          intent: { operation: 'remove', serviceKey: 'admin', containerName: 'zeus-admin' },
          observed: { composeProject: 'zeus-admin' },
          audit: entry => audit.push(entry),
          perform: () => record.perform('rm -f zeus-admin'),
        }),
      ScopeRefusal,
    )
    assert.deepEqual(record.calls, [], 'the container must not have been removed')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].decision, DECISIONS.REFUSED)
    assert.equal(audit[0].result, 'not attempted')
  })

  test('a refused cleanup cannot follow a refused repair', () => {
    /*
     * The sequence the rollback actually performed: refuse to repair Admin,
     * then remove it in the stale-container pass twelve lines later. Both go
     * through the guard now, and the second is refused for the same reason as
     * the first.
     */
    const audit = []
    const record = recorder()
    const attempt = operation =>
      mutate({
        scope: playgroundScope,
        intent: { operation, serviceKey: 'admin', containerName: 'zeus-admin' },
        observed: { composeProject: 'zeus-admin' },
        audit: entry => audit.push(entry),
        perform: () => record.perform(operation),
      })

    assert.throws(() => attempt('stop'), ScopeRefusal)
    assert.throws(() => attempt('cleanup'), ScopeRefusal)
    assert.throws(() => attempt('remove'), ScopeRefusal)
    assert.deepEqual(record.calls, [])
    assert.equal(audit.filter(entry => entry.decision === DECISIONS.REFUSED).length, 3)
  })

  test('the failure of an authorized operation is audited and rethrown', () => {
    const audit = []
    assert.throws(
      () =>
        mutate({
          scope: playgroundScope,
          intent: { operation: 'stop', serviceKey: 'playground' },
          audit: entry => audit.push(entry),
          perform: () => {
            throw new Error('daemon refused')
          },
        }),
      /daemon refused/,
    )
    assert.equal(audit.at(-1).decision, DECISIONS.FAILED)
    assert.match(audit.at(-1).result, /daemon refused/)
  })

  test('an audit sink that throws does not stop an authorized operation', () => {
    /*
     * The audit is a record, not a precondition. A full disk must not turn a
     * correct recovery into a failed one — the operation was already decided.
     */
    const record = recorder()
    const result = mutate({
      scope: playgroundScope,
      intent: { operation: 'start', serviceKey: 'playground' },
      audit: () => {
        throw new Error('disk full')
      },
      perform: () => record.perform('start'),
    })
    assert.deepEqual(record.calls, ['start'])
    assert.deepEqual(result, { status: 0 })
  })
})

describe('the ownership facts', () => {
  test('are read from the labels, not from the name', () => {
    const facts = ownershipOf({
      Id: 'abc',
      Name: '/zeus-playground',
      Image: 'sha256:1',
      Config: {
        Labels: {
          'com.docker.compose.project': 'zeus-playground',
          'com.docker.compose.service': 'playground',
        },
      },
    })
    assert.equal(facts.composeProject, 'zeus-playground')
    assert.equal(facts.composeService, 'playground')
    assert.equal(facts.containerName, 'zeus-playground')
  })

  test('a container with no compose labels reports none', () => {
    const facts = ownershipOf({ Id: 'abc', Name: '/manual-run', Config: {} })
    assert.equal(facts.composeProject, undefined)
  })
})

describe('the operation vocabulary', () => {
  test('is closed and covers every mutating verb the engine uses', () => {
    for (const operation of [
      'stop',
      'start',
      'rename',
      'remove',
      'compose-up',
      'compose-stop',
      'compose-down',
      'restore-data',
      'cleanup',
    ]) {
      assert.ok(MUTATION_OPERATIONS.includes(operation), operation)
    }
  })
})
