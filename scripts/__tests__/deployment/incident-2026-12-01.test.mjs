/**
 * 2026-12-01, as a test.
 *
 * ## What happened, and what this reproduces
 *
 * A Playground deployment — one product, one service, one compose project —
 * was approved and executed. It stopped all four production containers, its
 * candidate failed to start on an nginx contract mismatch, and the automatic
 * rollback:
 *
 *   1. correctly judged `admin`, `aiHost` and `workbench` FOREIGN_PROJECT and
 *      refused to repair them, and then
 *   2. removed all three in the stale-container pass, and
 *   3. restored the Admin and AI SQLite backups anyway.
 *
 * Producing that state in this repository's tests requires the real Docker
 * daemon, three real compose projects and a deliberately broken candidate
 * image; `scripts/deployment/isolation-matrix.mjs` does exactly that and is
 * the test that gates a production cutover. This file is the part that can run
 * on every commit: the *decision* layer, driven by the same scope and guard the
 * real transaction uses, with a recorder where Docker would be.
 *
 * The assertion that matters is not "the rollback reported failure". It is that
 * the operations against the foreign containers were never issued.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { buildDeploymentScope, scopedLayout } from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'
import { DECISIONS, mutate } from '../../deployment/mutation-guard.mjs'

const topology = readTopology(process.cwd())

const PRODUCTION_LAYOUT = {
  products: {
    'webc-studio': 'https://playground.moonbyte.top:8443/webc.html',
    'native-lab': 'https://playground.moonbyte.top:8443/',
    admin: 'https://admin.moonbyte.top:8443/',
    'ai-workbench': 'https://ai.moonbyte.top:8443/',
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

/**
 * The containers as they were on the host at 10:47, with the compose labels
 * that decide ownership. `admin`, `ai-host` and `ai-workbench` belong to
 * projects of their own; only `zeus-playground` is this deployment's.
 */
const RUNNING = {
  'zeus-playground': { id: 'pg-1', project: 'zeus-playground' },
  'zeus-admin': { id: 'admin-1', project: 'zeus-admin' },
  'zeus-ai-host': { id: 'aihost-1', project: 'zeus-ai-workbench' },
  'zeus-ai-workbench': { id: 'wb-1', project: 'zeus-ai-workbench' },
}

/** A Docker stand-in that records what it was asked to do. */
function host() {
  const events = []
  return {
    events,
    rename: name => {
      events.push(`rename:${name}`)
      return { status: 0 }
    },
    stop: name => {
      events.push(`stop:${name}`)
      return { status: 0 }
    },
    remove: name => {
      events.push(`remove:${name}`)
      return { status: 0 }
    },
    start: name => {
      events.push(`start:${name}`)
      return { status: 0 }
    },
    restore: path => {
      events.push(`restore:${path}`)
      return true
    },
    mutationsTo: name => events.filter(event => event.endsWith(`:${name}`) && !event.startsWith('start:')),
  }
}

function scopeFor(unit, products) {
  return buildDeploymentScope({ unit, topology, layout: PRODUCTION_LAYOUT, products })
}

function guardFor(scope, docker, audit) {
  return { scope, deployId: 'incident-2026-12-01', audit, docker }
}

/** Issues one mutation through the guard against the recorded host state. */
function act(guard, { operation, serviceKey, containerName, dataPath }) {
  const observed = containerName ? RUNNING[containerName] ?? {} : {}
  return mutate({
    scope: guard.scope,
    intent: {
      operation,
      transactionId: guard.deployId,
      serviceKey,
      containerName,
      dataPath,
    },
    observed: { containerId: observed.id, composeProject: observed.project },
    audit: guard.audit ? entry => guard.audit.push(entry) : undefined,
    perform: () => {
      switch (operation) {
        case 'stop':
          return guard.docker.stop(containerName)
        case 'start':
          return guard.docker.start(containerName)
        case 'rename':
          return guard.docker.rename(containerName)
        case 'remove':
        case 'cleanup':
          return guard.docker.remove(containerName)
        case 'restore-data':
          return guard.docker.restore(dataPath)
        default:
          return { status: 0 }
      }
    },
  })
}

describe('the 2026-12-01 Playground deployment', () => {
  test('captures one container, not four', () => {
    const scope = scopeFor('playground', ['playground'])
    const scoped = scopedLayout(PRODUCTION_LAYOUT, scope)
    /*
     * The capture reads the scoped layout. The accident's read the full one,
     * and that is the root of everything that followed: a record naming four
     * containers is a record a rollback will try to restore four of.
     */
    assert.deepEqual(Object.keys(scoped.containers), ['playground'])
  })

  test('stops only its own container', () => {
    const scope = scopeFor('playground', ['playground'])
    const docker = host()
    const guard = guardFor(scope, docker, undefined)

    act(guard, { operation: 'rename', serviceKey: 'playground', containerName: 'zeus-playground' })
    act(guard, { operation: 'stop', serviceKey: 'playground', containerName: 'zeus-playground' })

    for (const foreign of ['zeus-admin', 'zeus-ai-host', 'zeus-ai-workbench']) {
      assert.deepEqual(docker.mutationsTo(foreign), [], `${foreign} must not be touched`)
    }
    assert.deepEqual(docker.events, ['rename:zeus-playground', 'stop:zeus-playground'])
  })

  test('cannot stop a foreign container even when asked to', () => {
    /*
     * The stop loop is driven by the previous-state record. A record written
     * by an older build — or by the code in this repository before the fix —
     * names four containers, and the *guard* is what has to catch that, not
     * the loop that reads the record.
     */
    const scope = scopeFor('playground', ['playground'])
    const docker = host()
    const guard = guardFor(scope, docker, [])

    for (const foreign of ['admin', 'aiHost', 'workbench']) {
      assert.throws(
        () => act(guard, { operation: 'stop', serviceKey: foreign, containerName: `zeus-${foreign}` }),
        /refusing to stop/,
      )
    }
    assert.deepEqual(docker.events, [])
  })

  test('a failed candidate rolls back without removing the foreign stack', () => {
    /*
     * The rollback's three passes, in the order the accident ran them:
     *
     *   1. rename the recorded containers back,
     *   2. remove what held a layout name on the wrong image,
     *   3. replay the previous compose.
     *
     * Pass 2 is where the damage happened. Every removal now goes through the
     * guard, and every foreign container is refused.
     */
    const scope = scopeFor('playground', ['playground'])
    const scoped = scopedLayout(PRODUCTION_LAYOUT, scope)
    const docker = host()
    const audit = []
    const guard = guardFor(scope, docker, audit)

    // Pass 1 — the renamed Playground container comes back.
    act(guard, { operation: 'rename', serviceKey: 'playground', containerName: 'zeus-playground' })
    act(guard, { operation: 'start', serviceKey: 'playground', containerName: 'zeus-playground' })

    // Pass 2 — the stale-container sweep, over the *scoped* layout.
    for (const name of Object.values(scoped.containers)) {
      if (name === 'zeus-playground') continue
      act(guard, { operation: 'remove', containerName: name })
    }

    assert.deepEqual(docker.mutationsTo('zeus-admin'), [])
    assert.deepEqual(docker.mutationsTo('zeus-ai-host'), [])
    assert.deepEqual(docker.mutationsTo('zeus-ai-workbench'), [])
    assert.ok(docker.events.includes('start:zeus-playground'))
  })

  test('never restores a foreign database', () => {
    /*
     * The accident restored `admin.sqlite` and `ai.sqlite` during a Playground
     * rollback. Restoring a backup is a write over live data; doing it to a
     * product this deployment does not run is the data half of the incident.
     */
    const scope = scopeFor('playground', ['playground'])
    const docker = host()
    const guard = guardFor(scope, docker, [])

    for (const path of [
      '/home/ubuntu/zeus-admin/data/admin.sqlite',
      '/home/ubuntu/zeus-ai/data/ai.sqlite',
      '/home/ubuntu/zeus-ai/data/ai-host.sqlite',
    ]) {
      assert.throws(() => act(guard, { operation: 'restore-data', dataPath: path }), /refusing to restore-data/)
    }
    assert.deepEqual(docker.events, [])
  })

  test('the rollback is refused, audited, and terminated at the guard', () => {
    /*
     * A refusal is not a warning. The audit carries the decision and the
     * operation did not run — that pairing is the whole fix.
     */
    const scope = scopeFor('playground', ['playground'])
    const docker = host()
    const audit = []
    const guard = guardFor(scope, docker, audit)

    assert.throws(
      () => act(guard, { operation: 'remove', serviceKey: 'admin', containerName: 'zeus-admin' }),
      /refusing to remove/,
    )
    assert.deepEqual(docker.events, [])
    assert.equal(audit.at(-1).decision, DECISIONS.REFUSED)
    assert.equal(audit.at(-1).serviceKey, 'admin')
  })
})

describe('the same rollback for the units that do own those containers', () => {
  test('an Admin deployment rolls back its own container', () => {
    const scope = scopeFor('admin', ['admin'])
    const docker = host()
    const guard = guardFor(scope, docker, [])
    act(guard, { operation: 'stop', serviceKey: 'admin', containerName: 'zeus-admin' })
    act(guard, { operation: 'start', serviceKey: 'admin', containerName: 'zeus-admin' })
    assert.deepEqual(docker.events, ['stop:zeus-admin', 'start:zeus-admin'])
  })

  test('an AI deployment restores nothing, because it owns nothing', () => {
    /*
     * The AI unit was two services and one SQLite database. It is the
     * workbench alone now: BYOK keeps the reader's conversations in their
     * browser, so there is no server-side data for a rollback to restore —
     * and a restore attempt is refused rather than writing somewhere.
     */
    const scope = scopeFor('ai', ['ai-workbench'])
    assert.deepEqual(scope.dataDirectories, {})
    const docker = host()
    const guard = guardFor(scope, docker, [])
    assert.throws(
      () => act(guard, { operation: 'restore-data', dataPath: '/home/ubuntu/zeus-ai/data/ai-host.sqlite' }),
      /refusing to restore-data/,
    )
    assert.throws(
      () => act(guard, { operation: 'restore-data', dataPath: '/home/ubuntu/zeus-admin/data/admin.sqlite' }),
      /refusing to restore-data/,
    )
    assert.deepEqual(docker.events, [])
  })

  test('an Admin deployment restores its own database and not the AI one', () => {
    const scope = scopeFor('admin', ['admin'])
    const docker = host()
    const guard = guardFor(scope, docker, [])
    act(guard, { operation: 'restore-data', dataPath: '/home/ubuntu/zeus-admin/data/admin.sqlite' })
    assert.throws(
      () => act(guard, { operation: 'restore-data', dataPath: '/home/ubuntu/zeus-ai/data/ai-host.sqlite' }),
      /refusing to restore-data/,
    )
    assert.deepEqual(docker.events, ['restore:/home/ubuntu/zeus-admin/data/admin.sqlite'])
  })

  test('an AI deployment still cannot reach the Playground', () => {
    const scope = scopeFor('ai', ['ai-workbench'])
    const docker = host()
    const guard = guardFor(scope, docker, [])
    assert.throws(
      () => act(guard, { operation: 'stop', serviceKey: 'playground', containerName: 'zeus-playground' }),
      /refusing to stop/,
    )
    assert.deepEqual(docker.events, [])
  })
})
