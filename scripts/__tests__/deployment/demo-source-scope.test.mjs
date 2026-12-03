import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SCHEMA,
  STALE_SCHEMA,
  computeSourceScope,
  computeStaleUnits,
  corePathsAffectDemo,
  uiPathsAffectConsumers,
} from '../../deployment/demo-source-scope.mjs'

const CORE = 'a'.repeat(40)
const UI = 'b'.repeat(40)
const ECO = 'c'.repeat(40)
const OLD = 'd'.repeat(40)
const DIGEST = `sha256:${'e'.repeat(64)}`

function graph(entries) {
  return new Map(
    entries.map(([name, dir, dependencies = []]) => [
      name,
      { name, dir, dependencies: new Set(dependencies) },
    ]),
  )
}

function snapshot(overrides = {}) {
  return {
    sources: {
      ecosystem: { repository: 'baicie/zeus-ecosystem', commit: ECO },
      core: { repository: 'baicie/zeus', commit: CORE },
      ui: { repository: 'baicie/zeus-ui', commit: UI },
    },
    workflow: { stale: false },
    ...overrides,
  }
}

function known(app, core = CORE, ui = UI) {
  return {
    status: 'KNOWN',
    baseline: {
      appCommit: app,
      coreCommit: core,
      uiCommit: ui,
      candidateId: null,
      imageDigest: DIGEST,
    },
    problems: [],
  }
}

test('Core ignores documentation but treats runtime and unknown inputs as shared', () => {
  assert.deepEqual(
    corePathsAffectDemo([
      'docs/architecture/compiler.md',
      'README.md',
      '.github/workflows/ci.yml',
    ]),
    [],
  )
  assert.deepEqual(corePathsAffectDemo(['crates/zeus_compiler/src/codegen/dom/emit.rs']), [
    'crates/zeus_compiler/src/codegen/dom/emit.rs',
  ])
})

test('a UI package change selects only consumers whose closure contains it', () => {
  const oldGraph = graph([
    ['@zeus-web/button', 'packages/primitives/button', ['@zeus-js/zeus']],
    ['@zeus-web/ai-core', 'packages/ai-core', []],
    ['@zeus-web/unused', 'packages/unused', []],
  ])
  const newGraph = oldGraph
  const consumers = {
    admin: ['@zeus-web/button'],
    ai: ['@zeus-web/ai-core'],
  }

  assert.deepEqual(
    uiPathsAffectConsumers({
      paths: ['packages/primitives/button/src/button.ts'],
      oldGraph,
      newGraph,
      consumers,
    }).units,
    ['admin'],
  )
  assert.deepEqual(
    uiPathsAffectConsumers({
      paths: ['packages/ai-core/src/index.ts'],
      oldGraph,
      newGraph,
      consumers,
    }).units,
    ['ai'],
  )
  assert.deepEqual(
    uiPathsAffectConsumers({
      paths: ['packages/unused/src/index.ts'],
      oldGraph,
      newGraph,
      consumers,
    }).units,
    [],
  )
})

test('a deleted or moved package uses the old graph as well as the new one', () => {
  const oldGraph = graph([
    ['@zeus-web/legacy-button', 'packages/primitives/legacy-button', []],
  ])
  const newGraph = graph([
    ['@zeus-web/button', 'packages/primitives/button', ['@zeus-web/legacy-button']],
  ])
  const result = uiPathsAffectConsumers({
    paths: ['packages/primitives/legacy-button/src/index.ts'],
    oldGraph,
    newGraph,
    consumers: { admin: ['@zeus-web/button'], ai: [] },
  })
  assert.deepEqual(result.units, ['admin'])
})

test('shared UI build inputs and unknown package paths select every UI consumer', () => {
  const oldGraph = graph([['@zeus-web/button', 'packages/primitives/button', []]])
  const rootInput = uiPathsAffectConsumers({
    paths: ['pnpm-lock.yaml'],
    oldGraph,
    newGraph: oldGraph,
    consumers: { admin: ['@zeus-web/button'], ai: ['@zeus-web/ai-core'] },
  })
  assert.deepEqual(rootInput.units.sort(), ['admin', 'ai'])

  const unknown = uiPathsAffectConsumers({
    paths: ['packages/new-package/src/index.ts'],
    oldGraph,
    newGraph: oldGraph,
    consumers: { admin: ['@zeus-web/button'], ai: ['@zeus-web/ai-core'] },
  })
  assert.deepEqual(unknown.units.sort(), ['admin', 'ai'])
  assert.deepEqual(unknown.unknown, ['packages/new-package/src/index.ts'])
})

test('missing baselines initialize every unit', () => {
  const result = computeSourceScope({
    snapshot: snapshot(),
    baselines: {
      units: {
        playground: { status: 'ABSENT', baseline: null },
        admin: { status: 'ABSENT', baseline: null },
        ai: { status: 'ABSENT', baseline: null },
      },
    },
    roots: {},
  })
  assert.equal(result.schema, SCHEMA)
  assert.deepEqual(result.units, ['playground', 'admin', 'ai'])
  assert.equal(result.blocked.length, 0)
  assert.deepEqual(result.comparisons.admin, {
    baselineStatus: 'ABSENT',
    ecosystem: { base: null, head: ECO },
    core: { base: null, head: CORE },
    ui: { base: null, head: UI },
  })
})

test('an unreadable baseline blocks that unit rather than treating it as unchanged', () => {
  const result = computeSourceScope({
    snapshot: snapshot(),
    baselines: {
      units: {
        playground: { status: 'UNKNOWN', problems: ['HTTP 503'] },
        admin: { status: 'ABSENT', baseline: null },
        ai: { status: 'ABSENT', baseline: null },
      },
    },
    roots: {},
  })
  assert.deepEqual(result.blocked.map(entry => entry.unit), ['playground'])
  assert.deepEqual(result.units, ['admin', 'ai'])
})

test('a failed candidate with the same source inputs pauses automatic retry', () => {
  const rows = {
    playground: known(ECO, CORE, null),
    admin: {
      ...known(ECO),
      lastAttempt: {
        status: 'FAILED_ROLLED_BACK',
        candidateId: `sha256:${'6'.repeat(64)}`,
        commit: ECO,
        coreCommit: CORE,
        uiCommit: UI,
      },
    },
    ai: known(ECO),
  }
  const result = computeSourceScope({
    snapshot: snapshot(),
    baselines: { units: rows },
    roots: {},
  })
  assert.deepEqual(result.units, [])
  assert.deepEqual(result.paused.map(entry => entry.unit), ['admin'])

  const forced = computeSourceScope({
    forceUnits: 'admin',
    snapshot: snapshot(),
    baselines: { units: rows },
    roots: {},
  })
  assert.deepEqual(forced.units, ['admin'])
  assert.deepEqual(forced.paused, [])
})

test('a newer deployment workflow supersedes this run before any unit is selected', () => {
  const result = computeSourceScope({
    snapshot: snapshot({ workflow: { stale: true } }),
    baselines: {},
    roots: {},
  })
  assert.equal(result.superseded, true)
  assert.deepEqual(result.units, [])
})

test('post-build staleness only marks units whose inputs changed', () => {
  const built = snapshot({
    sources: {
      ecosystem: { repository: 'baicie/zeus-ecosystem', commit: ECO },
      core: { repository: 'baicie/zeus', commit: CORE },
      ui: { repository: 'baicie/zeus-ui', commit: UI },
    },
  })
  const current = snapshot({
    sources: {
      ecosystem: { repository: 'baicie/zeus-ecosystem', commit: OLD },
      core: { repository: 'baicie/zeus', commit: CORE },
      ui: { repository: 'baicie/zeus-ui', commit: UI },
    },
  })
  current.sources.ecosystem.commit = ECO
  current.sources.core.commit = CORE
  current.sources.ui.commit = UI
  const result = computeStaleUnits({
    built,
    current,
    builtUnits: ['admin'],
    roots: {},
  })
  assert.equal(result.schema, STALE_SCHEMA)
  assert.deepEqual(result.units, [])
})

test('published mode does not evaluate Core or UI main for staleness', () => {
  const built = snapshot()
  const current = snapshot({
    sources: {
      ecosystem: { repository: 'baicie/zeus-ecosystem', commit: ECO },
      core: { repository: 'baicie/zeus', commit: '9'.repeat(40) },
      ui: { repository: 'baicie/zeus-ui', commit: '8'.repeat(40) },
    },
  })
  const result = computeStaleUnits({
    mode: 'published',
    built,
    current,
    builtUnits: ['admin'],
    roots: {},
  })
  assert.deepEqual(result.units, [])
})
