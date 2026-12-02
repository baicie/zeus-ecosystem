/**
 * A recovery must restore the unit its journal names, not every container on
 * the host.
 *
 * ## The defect these cases exist for
 *
 * `recoverFromJournal` read the transaction's journal and its previous-state
 * record, then rebuilt the rollback from the full layout. On a host running
 * three compose projects that layout names four containers; the rollback
 * inspected Admin and the workbench, judged them `FOREIGN_PROJECT`, and asked
 * compose to recreate them. The SIGKILL matrix caught it as
 * `recovery=UNKNOWN` with `restoredContainers` naming all four.
 *
 * ## Why part of this is a source check
 *
 * `scripts/deploy.mjs` calls `main()` at import, so a test cannot call
 * `recoverFromJournal` without starting the CLI. The scope document and layout
 * narrowing are tested directly; the wiring from the journal to the rollback
 * is read as text, the same way `production-wiring.test.mjs` checks that a
 * parsed flag reaches the engine.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  ScopeError,
  assertScopeDocument,
  buildDeploymentScope,
  scopeDocumentSha256,
  scopedLayout,
} from '../../deployment/deployment-scope.mjs'
import { readTopology } from '../../deployment/production-topology.mjs'

const root = process.cwd()
const deploy = readFileSync(path.join(root, 'scripts/deploy.mjs'), 'utf8')

function productionLayout() {
  return {
    containers: {
      playground: 'zeus-playground',
      admin: 'zeus-admin',
      aiHost: 'zeus-ai-host',
      workbench: 'zeus-workbench',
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
    products: {
      'webc-studio': 'http://127.0.0.1:18080/webc.html',
      'native-lab': 'http://127.0.0.1:18080/',
      admin: 'http://127.0.0.1:8080/',
      'ai-workbench': 'http://127.0.0.1:8083/',
    },
  }
}

function functionBody(source, signature) {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, `${signature} is not in the file`)
  const open = source.indexOf('{', source.indexOf(')', source.indexOf('(', start)))
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open, index + 1)
    }
  }
  throw new Error(`${signature} has no closing brace`)
}

describe('a scope read back from a journal is verified, not trusted', () => {
  it('accepts the document the transaction built', () => {
    const scope = buildDeploymentScope({
      unit: 'playground',
      topology: readTopology(root),
      layout: productionLayout(),
      products: ['playground'],
    })
    assert.equal(
      scopeDocumentSha256(scope),
      scope.scopeSha256,
      'the digest of a freshly built scope must match the digest it carries',
    )
    assert.equal(
      assertScopeDocument(scope, {
        expectedSha256: scope.scopeSha256,
        expectedUnit: 'playground',
      }),
      true,
    )
  })

  it('refuses a tampered document', () => {
    const scope = buildDeploymentScope({
      unit: 'playground',
      topology: readTopology(root),
      layout: productionLayout(),
      products: ['playground'],
    })
    assert.throws(
      () =>
        assertScopeDocument(
          { ...scope, transactionKeys: ['playground', 'admin', 'workbench'] },
          { expectedSha256: scope.scopeSha256, expectedUnit: 'playground' },
        ),
      ScopeError,
    )
  })

  it('refuses a unit that differs from the journal', () => {
    const scope = buildDeploymentScope({
      unit: 'playground',
      topology: readTopology(root),
      layout: productionLayout(),
      products: ['playground'],
    })
    assert.throws(
      () =>
        assertScopeDocument(scope, {
          expectedSha256: scope.scopeSha256,
          expectedUnit: 'admin',
        }),
      /names the playground unit, but the journal names admin/,
    )
  })
})

describe('the recovery hands the rollback the journal scope', () => {
  const body = functionBody(deploy, 'async function recoverFromJournal')

  it('reads the frozen scope from the journal', () => {
    assert.match(body, /journal\.scope/, 'the embedded scope must be read')
    assert.match(body, /assertScopeDocument\(/, 'the scope digest must be verified')
    assert.match(body, /scopedLayout\(layout, scope\)/, 'the layout must be narrowed')
  })

  it('rolls back with the scoped layout, never the full host layout', () => {
    const rollback = body.slice(body.indexOf('rollbackDeployment('))
    assert.match(rollback, /\bscoped\b/, 'the rollback must receive the scoped layout')
    assert.doesNotMatch(
      rollback.slice(0, rollback.indexOf('{ scope')),
      /^\s*layout,$/m,
      'the full layout must not be passed as the rollback layout',
    )
  })

  it('scopes the dry run too', () => {
    assert.match(body, /inspectDeploymentContainers\(scoped\)/)
  })
})

describe('a three-unit host layout with a one-unit scope', () => {
  it('narrows the containers to the unit', () => {
    const scope = buildDeploymentScope({
      unit: 'playground',
      topology: readTopology(root),
      layout: productionLayout(),
      products: ['playground'],
    })
    const scoped = scopedLayout(productionLayout(), scope)
    assert.deepEqual(scoped.containers, { playground: 'zeus-playground' })
    assert.deepEqual(scoped.dataDirs, {})
    assert.equal(scoped.ports.admin, undefined)
  })
})
