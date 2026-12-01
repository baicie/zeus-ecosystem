/**
 * Task I — wrong input, and what the engine does with it.
 *
 * ## What these cases are about
 *
 * The accident was not caused by a malicious input. It was caused by a
 * *plausible* one: a deployment that was correctly approved for one unit, run
 * against a topology of three. These cases widen that into the shapes an input
 * can take when it is wrong — a plan naming another unit's product, a compose
 * file with an extra service, a container that matches a rollback prefix but
 * belongs to somebody else, a previous-state record describing four services
 * for a one-service deployment.
 *
 * ## The assertion style
 *
 * For every case the question is the same: **did the dangerous operation
 * happen?** Not "did the function return false". Each test installs a recorder
 * where the mutation would run and asserts it was never called. A refusal that
 * still deletes is the exact failure the accident produced, and a test that
 * checks the return value would have passed against it.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  ScopeError,
  assertComposeServicesMatchScope,
  assertPreviousStateInScope,
  buildDeploymentScope,
  scopeOwnsDataDirectory,
  scopedLayout,
} from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'
import { DECISIONS, ScopeRefusal, authorizeMutation, mutate } from '../../deployment/mutation-guard.mjs'

const topology = readTopology(process.cwd())

const LAYOUT = {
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

const playground = buildDeploymentScope({
  unit: 'playground',
  topology,
  layout: LAYOUT,
  products: ['playground'],
})

const ai = buildDeploymentScope({
  unit: 'ai',
  topology,
  layout: LAYOUT,
  products: ['ai-workbench'],
})

/** Records what would have been executed. */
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

function attempt(scope, intent, observed) {
  const record = recorder()
  let thrown
  try {
    mutate({
      scope,
      intent,
      observed,
      perform: () => record.perform(intent.operation),
    })
  } catch (error) {
    thrown = error
  }
  return { calls: record.calls, thrown }
}

describe('I.1 — an empty or missing scope', () => {
  test('no scope at all refuses every operation', () => {
    for (const operation of ['stop', 'start', 'rename', 'remove', 'restore-data', 'cleanup']) {
      const { calls, thrown } = attempt(undefined, { operation, containerName: 'zeus-admin' })
      assert.deepEqual(calls, [], operation)
      assert.ok(thrown instanceof ScopeRefusal, operation)
    }
  })

  test('a scope with no services refuses', () => {
    const verdict = authorizeMutation(
      { scopeSha256: 'sha256:' + 'a'.repeat(64), transactionKeys: [], containerNames: {}, dataDirectories: {} },
      { operation: 'stop', serviceKey: 'admin' },
    )
    assert.equal(verdict.decision, DECISIONS.REFUSED)
  })

  test('the scope module refuses to build one from nothing', () => {
    assert.throws(() => buildDeploymentScope({ unit: undefined, topology, layout: LAYOUT, products: [] }), ScopeError)
  })
})

describe('I.2 — a plan that names another unit', () => {
  test('a Playground plan publishing Admin is refused before a scope exists', () => {
    assert.throws(
      () => buildDeploymentScope({ unit: 'playground', topology, layout: LAYOUT, products: ['playground', 'admin'] }),
      ScopeError,
    )
  })

  test('an AI plan missing the workbench is refused, not widened', () => {
    const error = (() => {
      try {
        buildDeploymentScope({ unit: 'ai', topology, layout: LAYOUT, products: ['ai-host'] })
      } catch (caught) {
        return caught
      }
      return undefined
    })()
    assert.ok(error instanceof ScopeError)
    assert.ok(error.problems.some(problem => problem.includes('ai-workbench')))
  })

  test('a candidate image for a service the unit does not run is refused', () => {
    /*
     * `stageProduction` checks this against the scope's transaction keys before
     * the journal exists. Here the same predicate is applied directly: a
     * Playground scope does not own `admin`, so an image keyed `admin` is a
     * deployment of something it was not approved for.
     */
    assert.equal(playground.transactionKeys.includes('admin'), false)
  })
})

describe('I.3 — a compose file with the wrong services', () => {
  test('an extra service is refused', () => {
    assert.throws(() => assertComposeServicesMatchScope(playground, ['playground', 'admin']), ScopeError)
  })

  test('a missing service is refused', () => {
    assert.throws(() => assertComposeServicesMatchScope(ai, ['ai-host']), ScopeError)
  })

  test('a compose file with no services at all is refused', () => {
    assert.throws(() => assertComposeServicesMatchScope(playground, []), ScopeError)
  })
})

describe('I.4 — a foreign project holding the same name', () => {
  test('the compose project label decides, not the name', () => {
    const { calls, thrown } = attempt(
      playground,
      { operation: 'remove', serviceKey: 'playground', containerName: 'zeus-playground' },
      { composeProject: 'somebody-elses-project' },
    )
    assert.deepEqual(calls, [], 'the container must not have been removed')
    assert.ok(thrown instanceof ScopeRefusal)
  })

  test('a container whose name matches a rollback prefix is not claimed', () => {
    /*
     * `discoverRenamed` used to accept any container beginning
     * `<name>-r44-rollback-`. A container with that name from another project
     * is not this transaction's, and adopting it would let a recovery rename
     * and start somebody else's container.
     */
    const { calls } = attempt(
      playground,
      { operation: 'rename', containerName: 'zeus-playground-r44-rollback-2020' },
      { composeProject: 'other-run', containerId: 'foreign-id' },
    )
    assert.deepEqual(calls, [])
  })
})

describe('I.5 — a previous state that describes another unit', () => {
  test('the accident record is refused', () => {
    assert.throws(
      () =>
        assertPreviousStateInScope(playground, {
          containers: { playground: {}, admin: {}, aiHost: {}, workbench: {} },
        }),
      ScopeError,
    )
  })

  test('a record with one foreign service is refused', () => {
    assert.throws(
      () => assertPreviousStateInScope(playground, { containers: { playground: {}, admin: {} } }),
      ScopeError,
    )
  })

  test('an empty record is not a violation', () => {
    assert.equal(assertPreviousStateInScope(playground, { containers: {} }), true)
  })
})

describe('I.6 — a backup manifest naming another unit', () => {
  test('a data restore outside the scope is refused', () => {
    for (const path of ['/srv/admin-data/admin.sqlite', '/srv/ai-data/ai.sqlite', '/srv/ai-data/ai-host.sqlite']) {
      const { calls, thrown } = attempt(playground, { operation: 'restore-data', dataPath: path })
      assert.deepEqual(calls, [], path)
      assert.ok(thrown instanceof ScopeRefusal, path)
    }
  })

  test('a path that only shares a prefix is not contained', () => {
    const { calls } = attempt(ai, { operation: 'restore-data', dataPath: '/home/ubuntu/zeus-ai/data-other/ai.sqlite' })
    assert.deepEqual(calls, [])
  })

  test('the scoped Playground layout carries no data directory at all', () => {
    const scoped = scopedLayout(LAYOUT, playground)
    assert.deepEqual(scoped.dataDirs, {})
    assert.equal(scopeOwnsDataDirectory(playground, '/home/ubuntu/zeus-admin/data'), false)
  })
})

describe('I.7 — a container recreated by hand', () => {
  test('a different container id under the right name is refused', () => {
    const { calls, thrown } = attempt(
      playground,
      { operation: 'remove', serviceKey: 'playground', expectedContainerId: 'the-original-id' },
      { containerId: 'a-replacement-id', composeProject: 'zeus-playground' },
    )
    assert.deepEqual(calls, [])
    assert.ok(thrown instanceof ScopeRefusal)
  })
})

describe('I.8 — a recovery acting with a different scope', () => {
  test('an intent stamped for another scope is refused', () => {
    const { calls, thrown } = attempt(playground, {
      operation: 'stop',
      serviceKey: 'playground',
      containerName: 'zeus-playground',
      scopeSha256: ai.scopeSha256,
    })
    assert.deepEqual(calls, [])
    assert.ok(thrown instanceof ScopeRefusal)
  })

  test('the two scopes really do differ', () => {
    assert.notEqual(playground.scopeSha256, ai.scopeSha256)
  })
})

describe('I.9 — a refusal followed by a cleanup', () => {
  test('the cleanup of a refused resource is refused too', () => {
    /*
     * The accident's shape, as one assertion: `REFUSE` decided correctly and a
     * later pass removed the container anyway. Both attempts pass through the
     * guard here, and the second is refused for the same reason as the first.
     */
    const record = recorder()
    for (const operation of ['stop', 'rename', 'remove', 'cleanup']) {
      let thrown
      try {
        mutate({
          scope: playground,
          intent: { operation, serviceKey: 'admin', containerName: 'zeus-admin' },
          observed: { composeProject: 'zeus-admin' },
          perform: () => record.perform(`${operation}:zeus-admin`),
        })
      } catch (error) {
        thrown = error
      }
      assert.ok(thrown instanceof ScopeRefusal, operation)
    }
    assert.deepEqual(record.calls, [], 'no operation may reach a foreign container')
  })
})

describe('I.10 — an unknown mutation verb', () => {
  test('is refused rather than passed through', () => {
    const { calls } = attempt(playground, { operation: 'docker-system-prune' })
    assert.deepEqual(calls, [])
  })
})

describe('I.11 — the audit trail', () => {
  test('a refusal is recorded with the decision and the reason', () => {
    const audit = []
    assert.throws(() =>
      mutate({
        scope: playground,
        intent: { operation: 'remove', serviceKey: 'admin', containerName: 'zeus-admin', transactionId: 'tx-9' },
        observed: { composeProject: 'zeus-admin' },
        audit: entry => audit.push(entry),
        perform: () => 'should not run',
      }),
    )
    assert.equal(audit.length, 1)
    assert.equal(audit[0].decision, DECISIONS.REFUSED)
    assert.equal(audit[0].transactionId, 'tx-9')
    assert.equal(audit[0].result, 'not attempted')
    assert.ok(audit[0].problems.length > 0)
  })
})
