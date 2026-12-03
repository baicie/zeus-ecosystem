import assert from 'node:assert/strict'
import { test } from 'node:test'

import { classifyPath, selectUnits } from '../../deployment/demo-scope.mjs'

test('one app selects one unit', () => {
  const selection = selectUnits(['apps/playground/src/main.ts'])
  assert.deepEqual(selection.units, ['playground'])
})

test('the three app trees are independent', () => {
  assert.deepEqual(selectUnits(['apps/admin/server/api.ts']).units, ['admin'])
  assert.deepEqual(selectUnits(['apps/ai-workbench/src/byok/gateway.ts']).units, ['ai'])
})

test('the lockfile propagates to every unit', () => {
  const selection = selectUnits(['pnpm-lock.yaml'])
  assert.deepEqual(selection.units, ['playground', 'admin', 'ai'])
  assert.equal(selection.reasons.all, 'pnpm-lock.yaml')
})

test('the published pair and build identity propagate', () => {
  for (const path of [
    'infra/contracts/published-pair.json',
    'scripts/release/build-info.mjs',
    'scripts/release/demo-build.mjs',
  ]) {
    assert.equal(classifyPath(path), 'all', path)
  }
})

test('tests and documentation do not deploy', () => {
  for (const path of [
    'docs/r27-demo-status.md',
    'README.md',
    '.github/workflows/demo-deploy.yml',
    'scripts/__tests__/deployment/demo-scope.test.mjs',
    'scripts/checks/assert-gate-baseline.mjs',
  ]) {
    assert.equal(classifyPath(path), undefined, path)
  }
})

test('the undeployed ai-host is ignored', () => {
  assert.equal(classifyPath('apps/ai-host/server/index.ts'), undefined)
})

test('an unknown path selects every unit', () => {
  const selection = selectUnits(['new-top-level-file'])
  assert.deepEqual(selection.units, ['playground', 'admin', 'ai'])
})

test('unit order is stable', () => {
  const selection = selectUnits(['apps/ai-workbench/src/a.ts', 'apps/playground/src/a.ts'])
  assert.deepEqual(selection.units, ['playground', 'ai'])
})
