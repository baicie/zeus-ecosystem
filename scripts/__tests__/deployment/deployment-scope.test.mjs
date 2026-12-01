/**
 * What one deployment may touch.
 *
 * ## What these tests are for
 *
 * Every case below is a shape of input that, before 2026-12-01, produced a
 * deployment allowed to act on four containers when it had been approved for
 * one. The scope module is only worth having if it refuses those inputs and
 * still admits the three real units — so the matrix is: the three units, the
 * full stack, and the ways a caller can be wrong about them.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import {
  ScopeError,
  assertComposeServicesMatchScope,
  assertPreviousStateInScope,
  buildDeploymentScope,
  scopeOwnsContainer,
  scopeOwnsDataDirectory,
  scopeOwnsKey,
  scopedLayout,
} from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'

const root = process.cwd()
const topology = readTopology(root)

/**
 * A layout shaped like production's, measured on the host.
 *
 * The values are the ones `docker inspect` reports today. Using them rather
 * than invented ones means a scope test fails when production changes shape
 * rather than when somebody edits a fixture.
 */
function productionLayout() {
  return {
    schema: 'zeus.deployment-layout/v1',
    environment: 'production',
    allowedHosts: [],
    allowedPorts: [],
    sandboxUrl: 'https://panel.moonbyte.top:8443/zeus-sandbox/sandbox.html',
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
    ports: {
      playgroundHost: 18080,
      playgroundSandbox: 18081,
      admin: 8080,
      workbench: 8083,
    },
    dataDirs: {
      admin: '/home/ubuntu/zeus-admin/data',
      ai: '/home/ubuntu/zeus-ai/data',
    },
  }
}

function build(unit, products, layout = productionLayout()) {
  return buildDeploymentScope({ unit, topology, layout, products })
}

describe('the three production units', () => {
  test('the Playground owns one container and no data directory', () => {
    const scope = build('playground', ['playground'])
    assert.deepEqual(scope.transactionKeys, ['playground'])
    assert.deepEqual(scope.containerNames, { playground: 'zeus-playground' })
    assert.deepEqual(scope.services, ['playground'])
    assert.deepEqual(scope.dataDirectories, {})
    /*
     * The two fields that make a Playground deployment a Playground
     * deployment. `18081` is the sandbox origin; a deployment that did not
     * expect it would report a port conflict with itself.
     */
    assert.deepEqual(scope.expectedPorts, [18080, 18081])
    assert.equal(scope.composeProject, 'zeus-playground')
    assert.equal(scope.legacyAdoption, true)
  })

  test('the Playground serves two manifest products from one image', () => {
    const scope = build('playground', ['playground'])
    assert.deepEqual([...scope.manifestProducts].sort(), ['native-lab', 'webc-studio'])
    /* One image, two products: the mapping is not one-to-one and must not be. */
    assert.deepEqual(scope.products, ['playground'])
  })

  test('Admin owns its database and no AI data', () => {
    const scope = build('admin', ['admin'])
    assert.deepEqual(scope.transactionKeys, ['admin'])
    assert.deepEqual(scope.dataDirectories, { admin: '/home/ubuntu/zeus-admin/data' })
    assert.equal(scopeOwnsDataDirectory(scope, '/home/ubuntu/zeus-ai/data'), false)
  })

  test('AI owns both of its services, in the order it must start them', () => {
    const scope = build('ai', ['ai-host', 'ai-workbench'])
    assert.deepEqual([...scope.transactionKeys].sort(), ['aiHost', 'workbench'])
    assert.deepEqual(scope.services, ['ai-host', 'ai-workbench'])
    assert.deepEqual(scope.startOrder, ['ai-host', 'ai-workbench'])
    assert.deepEqual(scope.stopOrder, ['ai-workbench', 'ai-host'])
    /*
     * The directory and the project disagree in production — `/home/ubuntu/
     * zeus-ai` runs project `zeus-ai-workbench` — and the project is what
     * Docker keys on. A scope that "corrected" the name would address nothing.
     */
    assert.equal(scope.composeProject, 'zeus-ai-workbench')
  })

  test('AI publishes no host port of its own', () => {
    const scope = build('ai', ['ai-host', 'ai-workbench'])
    /* Only the workbench's 8083; the host is reached over the compose network. */
    assert.deepEqual(scope.expectedPorts, [8083])
  })
})

describe('a scope refuses to be wider than its unit', () => {
  test('a Playground plan that also publishes Admin is refused', () => {
    assert.throws(() => build('playground', ['playground', 'admin']), ScopeError)
  })

  test('an AI plan missing the workbench is refused', () => {
    const error = (() => {
      try {
        build('ai', ['ai-host'])
      } catch (caught) {
        return caught
      }
      return undefined
    })()
    assert.ok(error instanceof ScopeError)
    assert.ok(
      error.problems.some(problem => problem.includes('ai-workbench')),
      error.problems.join('; '),
    )
  })

  test('an AI plan missing the host is refused', () => {
    assert.throws(() => build('ai', ['ai-workbench']), ScopeError)
  })

  test('an empty product set is refused', () => {
    assert.throws(() => build('playground', []), ScopeError)
  })

  test('units cannot be widened by putting the products in the plan', () => {
    /*
     * The accident in one assertion: a caller that names every product gets a
     * refusal, not a full-stack deployment.
     */
    assert.throws(
      () => build('playground', ['playground', 'admin', 'ai-host', 'ai-workbench']),
      ScopeError,
    )
  })

  test('an unknown unit is refused rather than defaulted', () => {
    assert.throws(() => build('everything', ['playground']), ScopeError)
  })

  test('a missing unit is refused rather than becoming full-stack', () => {
    /*
     * The exact default that made the accident's journal say `full-stack`.
     * `buildDeploymentScope` has no default at all; the caller supplies the
     * local one explicitly, in local mode only.
     */
    assert.throws(() => build(undefined, ['playground']), ScopeError)
  })

  test('a layout with no container name for the unit is refused', () => {
    const layout = productionLayout()
    delete layout.containers.admin
    assert.throws(() => build('admin', ['admin'], layout), ScopeError)
  })
})

describe('scoping a layout', () => {
  test('a scoped Playground layout carries only its own container', () => {
    const scope = build('playground', ['playground'])
    const scoped = scopedLayout(productionLayout(), scope)
    assert.deepEqual(scoped.containers, { playground: 'zeus-playground' })
    assert.deepEqual(scoped.dataDirs, {})
    /*
     * Only the unit's own ports.
     *
     * A port-conflict check over the whole map asks about ports this
     * deployment never meant to publish — and on a host running three
     * projects another unit always holds one, which reads as "somebody is on
     * my port" for a port that is not mine.
     */
    assert.deepEqual(scoped.ports, { playgroundHost: 18080, playgroundSandbox: 18081 })
    assert.equal(scoped.ports.admin, undefined)
  })

  test('the full layout is not mutated', () => {
    const layout = productionLayout()
    const before = JSON.stringify(layout)
    scopedLayout(layout, build('playground', ['playground']))
    assert.equal(JSON.stringify(layout), before)
  })
})

describe('a previous state that is wider than the scope', () => {
  test('the accident record is refused', () => {
    /*
     * This is the record the transaction wrote on 2026-12-01: four containers,
     * captured for a one-container deployment.
     */
    const scope = build('playground', ['playground'])
    const previous = {
      containers: {
        playground: { key: 'playground' },
        admin: { key: 'admin' },
        aiHost: { key: 'aiHost' },
        workbench: { key: 'workbench' },
      },
    }
    const error = (() => {
      try {
        assertPreviousStateInScope(scope, previous)
      } catch (caught) {
        return caught
      }
      return undefined
    })()
    assert.ok(error instanceof ScopeError)
    assert.ok(error.problems[0].includes('admin'), error.problems[0])
  })

  test('a record inside the scope is accepted', () => {
    const scope = build('ai', ['ai-host', 'ai-workbench'])
    assert.equal(
      assertPreviousStateInScope(scope, { containers: { aiHost: {}, workbench: {} } }),
      true,
    )
  })
})

describe('a compose file that declares more than the scope', () => {
  test('an extra service is refused', () => {
    const scope = build('playground', ['playground'])
    assert.throws(() => assertComposeServicesMatchScope(scope, ['playground', 'admin']), ScopeError)
  })

  test('a missing service is refused', () => {
    const scope = build('ai', ['ai-host', 'ai-workbench'])
    assert.throws(() => assertComposeServicesMatchScope(scope, ['ai-host']), ScopeError)
  })

  test('the exact set is accepted, in any order', () => {
    const scope = build('ai', ['ai-host', 'ai-workbench'])
    assert.equal(assertComposeServicesMatchScope(scope, ['ai-workbench', 'ai-host']), true)
  })
})

describe('ownership predicates', () => {
  const scope = build('playground', ['playground'])

  test('a key is owned only when the unit names it', () => {
    assert.equal(scopeOwnsKey(scope, 'playground'), true)
    for (const foreign of ['admin', 'aiHost', 'workbench']) {
      assert.equal(scopeOwnsKey(scope, foreign), false, foreign)
    }
  })

  test('a container name is owned only when the scope carries it', () => {
    assert.equal(scopeOwnsContainer(scope, 'zeus-playground'), true)
    for (const foreign of ['zeus-admin', 'zeus-ai-host', 'zeus-ai-workbench']) {
      assert.equal(scopeOwnsContainer(scope, foreign), false, foreign)
    }
  })
})

describe('the scope digest', () => {
  test('is stable across two builds of the same inputs', () => {
    assert.equal(
      build('playground', ['playground']).scopeSha256,
      build('playground', ['playground']).scopeSha256,
    )
  })

  test('changes when the unit changes', () => {
    const playground = build('playground', ['playground']).scopeSha256
    const admin = build('admin', ['admin']).scopeSha256
    assert.notEqual(playground, admin)
  })

  test('changes when a container name changes', () => {
    const layout = productionLayout()
    const before = build('playground', ['playground'], layout).scopeSha256
    layout.containers.playground = 'zeus-playground-2'
    const after = build('playground', ['playground'], layout).scopeSha256
    assert.notEqual(before, after)
  })

  test('is a prefixed sha256', () => {
    assert.match(build('playground', ['playground']).scopeSha256, /^sha256:[0-9a-f]{64}$/)
  })
})

describe('the topology the scope is built from', () => {
  test('names three units and no fourth', () => {
    assert.deepEqual(Object.keys(topology.units).sort(), ['admin', 'ai', 'playground'])
  })

  test('the production compose files exist', () => {
    for (const unit of Object.keys(topology.units)) {
      const file = join(root, 'infra/deployment/production', unit, 'compose.yml')
      assert.doesNotThrow(() => readFileSync(file, 'utf8'), `${unit} compose`)
    }
  })
})
