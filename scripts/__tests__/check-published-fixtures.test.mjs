import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

import {
  checkLockfiles,
  checkManifest,
  checkTsconfig,
  checkViteConfig,
  listFixtures,
  zeusSpecifiers,
} from '../check-published-fixtures.mjs'

test('accepts an exact published version', () => {
  assert.deepEqual(
    checkManifest('f', { dependencies: { '@zeus-web/button': '0.1.0-beta.35' } }),
    [],
  )
})

test('rejects the workspace protocol', () => {
  // A fixture that resolves through pnpm's workspace link is not evidence
  // about what was published.
  const errors = checkManifest('f', {
    dependencies: { '@zeus-web/button': 'workspace:*' },
  })

  assert.equal(errors.length, 1)
  assert.match(errors[0], /workspace:/)
})

test('rejects a local path', () => {
  for (const spec of ['file:../../../zeus', 'link:../../zeus-ui']) {
    const errors = checkManifest('f', { dependencies: { '@zeus-js/zeus': spec } })

    assert.equal(errors.length, 1, spec)
    assert.match(errors[0], /local path/)
  }
})

test('rejects a range, because a fixture must not drift', () => {
  for (const spec of ['^0.1.0-beta.35', '~0.1.0-beta.35', 'latest', '>=0.1.0']) {
    const errors = checkManifest('f', { dependencies: { '@zeus-web/button': spec } })

    assert.equal(errors.length, 1, spec)
    assert.match(errors[0], /range/)
  }
})

test('rejects an independent package pinned to the Core version', () => {
  /*
   * The first matrix run asked for @zeus-js/vite-plugin@0.2.0-rc.5 and got
   * ERR_PNPM_NO_MATCHING_VERSION: that package releases on its own 0.0.x line.
   */
  const errors = checkManifest('f', {
    dependencies: { '@zeus-js/vite-plugin': '0.2.0-rc.5' },
  })

  assert.equal(errors.length, 1)

  /*
   * The expected version is read from the contract, not typed here. It was
   * `0.0.5` in this assertion, and the plugin moving to `0.0.6` failed a test
   * whose subject — "the error names the right line" — had not changed.
   */
  const { independent } = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../infra/contracts/published-pair.json'), 'utf8'),
  )

  assert.match(errors[0], new RegExp(independent['@zeus-js/vite-plugin'].replace(/\./g, '\\.')))
})

test('checks every dependency field, not only dependencies', () => {
  const errors = checkManifest('f', {
    peerDependencies: { '@zeus-web/dialog': 'workspace:*' },
    devDependencies: { '@zeus-js/zeus': '^0.2.0-rc.5' },
  })

  assert.equal(errors.length, 2)
})

test('ignores non-Zeus packages', () => {
  assert.deepEqual(
    zeusSpecifiers({ dependencies: { react: '^19.0.0', vite: '8.3.8' } }),
    [],
  )
})

test('rejects a tsconfig path that escapes node_modules', () => {
  const errors = checkTsconfig('f', {
    compilerOptions: { paths: { '@zeus-js/zeus': ['../../zeus/packages/core/zeus'] } },
  })

  assert.equal(errors.length, 1)
  assert.match(errors[0], /not a published package/)
})

test('rejects skipLibCheck, because published types are the thing under test', () => {
  const errors = checkTsconfig('f', { compilerOptions: { skipLibCheck: true } })

  assert.equal(errors.length, 1)
  assert.match(errors[0], /skipLibCheck/)
})

test('rejects a Vite alias pointing at Zeus source', () => {
  assert.match(
    checkViteConfig('f', "export default { resolve: { alias: { '@zeus-js/zeus': '../zeus' } } }")[0],
    /Zeus alias/,
  )
  assert.equal(checkViteConfig('f', 'export default {}').length, 0)
})

test('all committed fixtures pass', () => {
  // The guard must hold on the real tree, not only on synthetic inputs.
  const fixtures = listFixtures(process.cwd())

  assert.ok(fixtures.length > 0, 'expected fixtures to exist')

  for (const fixture of fixtures) {
    const manifest = JSON.parse(
      readFileSync(`${fixture.directory}/package.json`, 'utf8'),
    )

    assert.deepEqual(checkManifest(fixture.name, manifest), [], fixture.name)

    const locks = {}

    for (const [key, file] of [
      ['pnpmLock', 'pnpm-lock.yaml'],
      ['npmLock', 'package-lock.json'],
    ]) {
      const path = join(fixture.directory, file)

      if (existsSync(path)) locks[key] = readFileSync(path, 'utf8')
    }

    assert.deepEqual(checkLockfiles(fixture.name, manifest, locks), [], fixture.name)
  }
})

const MANIFEST = {
  dependencies: {
    '@zeus-js/zeus': '0.2.0-rc.8',
    '@zeus-web/button': '0.2.0-rc.8',
  },
  devDependencies: {
    '@zeus-js/vite-plugin': '0.0.6',
  },
}

function pnpmLock(entries) {
  return [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    ...entries.dependencies,
    '    devDependencies:',
    ...entries.devDependencies,
    '',
    'packages:',
    '',
  ].join('\n')
}

const PNPM_ENTRIES = {
  dependencies: [
    "      '@zeus-js/zeus':",
    '        specifier: 0.2.0-rc.8',
    '        version: 0.2.0-rc.8',
    "      '@zeus-web/button':",
    '        specifier: 0.2.0-rc.8',
    '        version: 0.2.0-rc.8(@zeus-js/zeus@0.2.0-rc.8)(vite@8.3.8)',
  ],
  devDependencies: [
    "      '@zeus-js/vite-plugin':",
    '        specifier: 0.0.6',
    '        version: 0.0.6(vite@8.3.8)',
  ],
}

function npmLock(versions = {}) {
  const packages = {
    '': {
      dependencies: {
        '@zeus-js/zeus': '0.2.0-rc.8',
        '@zeus-web/button': '0.2.0-rc.8',
      },
      devDependencies: { '@zeus-js/vite-plugin': '0.0.6' },
    },
  }

  for (const [name, version] of Object.entries({
    '@zeus-js/zeus': '0.2.0-rc.8',
    '@zeus-web/button': '0.2.0-rc.8',
    '@zeus-js/vite-plugin': '0.0.6',
    ...versions,
  })) {
    packages[`node_modules/${name}`] = { version }
  }

  return JSON.stringify({ lockfileVersion: 3, packages })
}

test('accepts pnpm and npm lockfiles that resolve every pin exactly', () => {
  assert.deepEqual(
    checkLockfiles('f', MANIFEST, {
      pnpmLock: pnpmLock(PNPM_ENTRIES),
      npmLock: npmLock(),
    }),
    [],
  )
})

test('rejects a pnpm lockfile whose resolved version drifted from the manifest', () => {
  const stale = pnpmLock({
    dependencies: PNPM_ENTRIES.dependencies.map(line =>
      line === '        version: 0.2.0-rc.8' ? '        version: 0.2.0-rc.7' : line,
    ),
    devDependencies: PNPM_ENTRIES.devDependencies,
  })
  const errors = checkLockfiles('f', MANIFEST, { pnpmLock: stale })

  assert.equal(errors.length, 1)
  assert.match(errors[0], /pnpm-lock\.yaml resolves @zeus-js\/zeus to 0\.2\.0-rc\.7/)
  assert.match(errors[0], /manifest pins 0\.2\.0-rc\.8/)
})

test('rejects a pnpm lockfile that does not resolve a pinned dependency', () => {
  const errors = checkLockfiles('f', MANIFEST, {
    pnpmLock: pnpmLock({
      dependencies: [],
      devDependencies: PNPM_ENTRIES.devDependencies,
    }),
  })

  assert.equal(errors.length, 2)
  assert.match(errors.join('\n'), /does not resolve @zeus-js\/zeus/)
  assert.match(errors.join('\n'), /does not resolve @zeus-web\/button/)
})

test('rejects an npm package-lock entry whose version drifted from the manifest', () => {
  const errors = checkLockfiles('f', MANIFEST, {
    npmLock: npmLock({ '@zeus-js/zeus': '0.2.0-rc.7' }),
  })

  assert.equal(errors.length, 1)
  assert.match(errors[0], /package-lock\.json resolves @zeus-js\/zeus to 0\.2\.0-rc\.7/)
  assert.match(errors[0], /manifest pins 0\.2\.0-rc\.8/)
})

test('rejects an npm lockfile whose dependency entry is missing', () => {
  const lock = JSON.parse(npmLock())
  delete lock.packages['node_modules/@zeus-web/button']

  const errors = checkLockfiles('f', MANIFEST, { npmLock: JSON.stringify(lock) })

  assert.equal(errors.length, 1)
  assert.match(errors[0], /package-lock\.json does not resolve @zeus-web\/button/)
})

test('accepts the npm v1 dependencies structure', () => {
  const lock = {
    lockfileVersion: 1,
    dependencies: {
      '@zeus-js/zeus': { version: '0.2.0-rc.8' },
      '@zeus-web/button': { version: '0.2.0-rc.8' },
      '@zeus-js/vite-plugin': { version: '0.0.6' },
    },
  }

  assert.deepEqual(
    checkLockfiles('f', MANIFEST, { npmLock: JSON.stringify(lock) }),
    [],
  )
})

test('requires at least one committed lockfile but not an npm one specifically', () => {
  assert.match(
    checkLockfiles('f', MANIFEST, {}).join('\n'),
    /no committed lockfile/,
  )
  assert.deepEqual(
    checkLockfiles('f', MANIFEST, { pnpmLock: pnpmLock(PNPM_ENTRIES) }),
    [],
  )
  assert.deepEqual(
    checkLockfiles('f', MANIFEST, { npmLock: npmLock() }),
    [],
  )
})
