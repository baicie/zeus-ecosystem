import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'

import {
  checkDependencies,
  parseOptions,
  resolveCoreVersion,
} from '../check-published-core.mjs'

const contract = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../infra/contracts/published-pair.json'), 'utf8'),
)

test('defaults to the contract Core version, not a matrix entry', () => {
  assert.equal(resolveCoreVersion(contract), contract.core.version)
  assert.equal(resolveCoreVersion({ core: { version: '1.2.3' } }), '1.2.3')
  assert.throws(() => resolveCoreVersion({}), /no Core version/)
})

test('an explicit --core overrides the contract', () => {
  const override = resolveCoreVersion({ core: { version: '0.2.0-rc.8' } }, '0.2.0-rc.9')

  assert.equal(override, '0.2.0-rc.9')
  assert.deepEqual(parseOptions(['--core', '0.2.0-rc.9']), { core: '0.2.0-rc.9' })
  assert.deepEqual(parseOptions([]), {})
})

test('--core rejects a range, tag or missing value', () => {
  for (const value of ['latest', '^0.2.0-rc.9', '>=0.2.0', 'v0.2.0-rc.9']) {
    assert.throws(() => parseOptions(['--core', value]), /exact version/, value)
  }

  assert.throws(() => parseOptions(['--core']), /requires an exact version/)
  assert.throws(() => parseOptions(['--ui', '0.1.0']), /Usage/)
})

test('every contract.independent package is accepted at its own version', () => {
  const entries = Object.entries(contract.independent)

  assert.ok(entries.length > 1, 'expected more than vite-plugin to be independent')

  for (const [name, version] of entries) {
    assert.deepEqual(
      checkDependencies(
        '@zeus-js/zeus',
        { [name]: version },
        { core: contract.core.version, independent: contract.independent },
      ),
      [],
      name,
    )
  }
})

test('an independent package at the Core version is rejected', () => {
  const [name] = Object.keys(contract.independent).filter(
    dep => dep !== '@zeus-js/vite-plugin',
  )

  assert.ok(name, 'expected an independent package other than vite-plugin')

  const errors = checkDependencies(
    '@zeus-js/zeus',
    { [name]: contract.core.version },
    { core: contract.core.version, independent: contract.independent },
  )

  assert.equal(errors.length, 1)
  assert.ok(errors[0].includes(`independent ${name}@`))
  assert.match(errors[0], new RegExp(contract.independent[name].replace(/\./g, '\\.')))
})

test('an independent dependency is recognized from the contract, not a hardcoded name', () => {
  const errors = checkDependencies(
    '@zeus-js/zeus',
    { '@zeus-js/some-independent-package': '9.9.9' },
    { core: '1.0.0', independent: { '@zeus-js/some-independent-package': '9.9.9' } },
  )

  assert.deepEqual(errors, [])
})

test('rejects an ordinary @zeus-js dependency that does not match Core', () => {
  const errors = checkDependencies(
    '@zeus-js/zeus',
    { '@zeus-js/signal': '0.2.0-rc.7' },
    { core: '0.2.0-rc.8', independent: contract.independent },
  )

  assert.equal(errors.length, 1)
  assert.match(errors[0], /@zeus-js\/signal@0\.2\.0-rc\.7, expected 0\.2\.0-rc\.8/)
})

test('accepts ordinary @zeus-js dependencies at Core and ignores non-Zeus packages', () => {
  assert.deepEqual(
    checkDependencies(
      '@zeus-js/zeus',
      { '@zeus-js/signal': '0.2.0-rc.8', vite: '8.3.8', '@zeus-web/button': '0.1.0' },
      { core: '0.2.0-rc.8', independent: contract.independent },
    ),
    [],
  )
})
