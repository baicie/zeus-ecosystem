import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  alignPackageVersions,
  candidateOverrides,
  collectManagedDependencies,
  installationProblems,
  unitWorkspace,
  mergeWorkspaceOverrides,
  prepareInstall,
  unexpectedManagedPins,
} from '../../deployment/demo-install.mjs'
import { CORE_SCHEMA, UI_SCHEMA, sha256Value, validateCoreCandidate } from '../../deployment/demo-candidate.mjs'

const CORE = 'a'.repeat(40)
const UI = 'b'.repeat(40)
const HEX = 'c'.repeat(64)

test('candidate overrides merge with existing workspace overrides', () => {
  const source = `catalog:
  react: 19.2.7

packages:
  - 'apps/*'

overrides:
  chokidar: 4.0.2
  vue: 3.5.38
`
  const result = mergeWorkspaceOverrides(source, {
    '@zeus-js/zeus': 'file:./.demo-candidates/core/zeus.tgz',
    '@zeus-web/button': 'file:./.demo-candidates/ui/button.tgz',
  })
  assert.match(result, /chokidar: 4\.0\.2/)
  assert.match(result, /vue: 3\.5\.38/)
  assert.match(result, /"@zeus-js\/zeus": "file:\.\/\.demo-candidates\/core\/zeus\.tgz"/)
  assert.match(result, /"@zeus-web\/button": "file:\.\/\.demo-candidates\/ui\/button\.tgz"/)
  assert.equal(result.match(/^overrides:$/gm)?.length, 1)
})

test('installation verification includes dev and optional dependencies', () => {
  const packages = new Map([
    ['@zeus-js/devtools-consumer', {}],
    ['@zeus-js/optional', {}],
  ])
  const found = collectManagedDependencies(
    {
      devDependencies: {
        '@zeus-js/devtools-consumer': {
          version: '0.1.1-beta.15',
          resolved: 'file:./.demo-candidates/core/devtools.tgz',
        },
      },
      optionalDependencies: {
        '@zeus-js/optional': {
          version: '0.2.0-rc.9',
          resolved: 'file:./.demo-candidates/core/optional.tgz',
        },
      },
    },
    packages,
  )
  assert.equal(found.get('@zeus-js/devtools-consumer')?.length, 1)
  assert.equal(found.get('@zeus-js/optional')?.length, 1)
})

test('verification checks used packages, not every package in the candidate', () => {
  const expected = new Map([
    ['@zeus-js/zeus', { name: '@zeus-js/zeus', version: '0.2.0-rc.9' }],
    ['@zeus-web/admin-only', { name: '@zeus-web/admin-only', version: '0.2.0-rc.8' }],
    ['@zeus-web/ai-only', { name: '@zeus-web/ai-only', version: '0.2.0-rc.8' }],
  ])
  const found = new Map([
    [
      '@zeus-js/zeus',
      [
        {
          version: '0.2.0-rc.9',
          resolved: 'file:./.demo-candidates/core/zeus.tgz',
          path: '/tmp/.pnpm/file+zeus/node_modules/@zeus-js/zeus',
        },
      ],
    ],
    [
      '@zeus-web/admin-only',
      [
        {
          version: '0.2.0-rc.8',
          resolved: 'file:./.demo-candidates/ui/admin.tgz',
          path: '/tmp/.pnpm/file+admin/node_modules/@zeus-web/admin-only',
        },
      ],
    ],
  ])

  assert.deepEqual(
    installationProblems({
      found,
      expected,
      direct: new Set(['@zeus-js/zeus', '@zeus-web/admin-only']),
    }),
    [],
  )
})

test('verification refuses a used registry package and an absent direct package', () => {
  const expected = new Map([
    ['@zeus-js/zeus', { name: '@zeus-js/zeus', version: '0.2.0-rc.9' }],
    ['@zeus-web/button', { name: '@zeus-web/button', version: '0.2.0-rc.8' }],
  ])
  const found = new Map([
    [
      '@zeus-js/zeus',
      [
        {
          version: '0.2.0-rc.9',
          resolved: 'https://registry.npmjs.org/@zeus-js/zeus/-/zeus.tgz',
          path: '/tmp/.pnpm/registry/node_modules/@zeus-js/zeus',
        },
      ],
    ],
  ])
  const problems = installationProblems({
    found,
    expected,
    direct: new Set(['@zeus-js/zeus', '@zeus-web/button']),
  })
  assert.ok(problems.some(problem => problem.includes('resolved from')))
  assert.ok(problems.some(problem => problem.includes('@zeus-web/button is not installed')))
})

test('an inline empty overrides map is replaced in place', () => {
  const result = mergeWorkspaceOverrides(
    `packages:\n  - 'apps/*'\n\noverrides: {}\n`,
    { '@zeus-js/zeus': 'file:./.demo-candidates/core/zeus.tgz' },
  )
  assert.match(result, /^overrides:$/m)
  assert.doesNotMatch(result, /overrides: \{\}/)
  assert.equal(result.match(/^overrides:/gm)?.length, 1)
})

test('a conflicting workspace override is refused rather than hidden', () => {
  assert.throws(
    () =>
      mergeWorkspaceOverrides(
        `overrides:\n  "@zeus-js/zeus": file:./old.tgz\n`,
        { '@zeus-js/zeus': 'file:./.demo-candidates/core/zeus.tgz' },
      ),
    /already overrides/,
  )
})

test('candidate workspaces retain the toolchain and isolate each app without peer exceptions', () => {
  const source = "catalog:\n  tool: 1\npackages:\n  - 'apps/*'\n  # other contexts\n  - 'demos/*'\nsupportedArchitectures:\n  os: [current]\n"
  for (const unit of ['admin', 'playground']) {
    assert.equal(unitWorkspace(source, unit),
      `catalog:\n  tool: 1\npackages:\n  - 'apps/${unit}'\nsupportedArchitectures:\n  os: [current]\n`)
  }
  assert.throws(() => unitWorkspace('packages: []', 'ai'), /packages list/)
})

test('package versions align only managed declared dependencies', () => {
  const pkg = {
    name: 'app',
    dependencies: { '@zeus-js/zeus': '0.2.0-rc.8', react: '19.2.7' },
    devDependencies: { '@zeus-js/vite-plugin': '0.0.6' },
    peerDependencies: { '@zeus-js/zeus': '0.2.0-rc.8' },
  }
  const changed = alignPackageVersions(
    pkg,
    new Map([
      ['@zeus-js/zeus', '0.2.0-rc.9'],
      ['@zeus-js/vite-plugin', '0.0.6'],
    ]),
  )
  assert.deepEqual(changed, ['dependencies.@zeus-js/zeus'])
  assert.equal(pkg.dependencies['@zeus-js/zeus'], '0.2.0-rc.9')
  assert.equal(pkg.dependencies.react, '19.2.7')
  assert.equal(pkg.peerDependencies['@zeus-js/zeus'], '0.2.0-rc.8')
})

test('a managed dependency absent from the candidate is refused', () => {
  assert.throws(
    () =>
      alignPackageVersions(
        { name: 'app', dependencies: { '@zeus-web/missing': '0.2.0-rc.8' } },
        new Map(),
      ),
    /candidate does not contain/,
  )
})

test('override paths are relative to the workspace root', () => {
  assert.deepEqual(
    candidateOverrides([
      { name: '@zeus-js/zeus', source: 'core', file: 'archives/zeus.tgz' },
      {
        name: '@zeus-js/compiler-native-linux-x64-gnu',
        source: 'core',
        file: 'archives/native.tgz',
      },
      { name: '@zeus-web/button', source: 'ui', file: 'archives/button.tgz' },
    ]),
    {
      '@zeus-js/zeus': 'file:./.demo-candidates/core/zeus.tgz',
      '@zeus-js/compiler-native-linux-x64-gnu':
        'file:./.demo-candidates/core/extracted/zeus-js-compiler-native-linux-x64-gnu',
      '@zeus-web/button': 'file:./.demo-candidates/ui/button.tgz',
    },
  )
})

function candidateFixture(t, unit = 'admin') {
  const root = mkdtempSync(join(tmpdir(), 'zeus-demo-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'apps', 'admin'), { recursive: true })
  mkdirSync(join(root, 'apps', 'playground'), { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'ecosystem', private: true }, null, 2),
  )
  writeFileSync(
    join(root, 'pnpm-workspace.yaml'),
    `packages:\n  - 'apps/*'\n\noverrides:\n  vue: 3.5.38\n`,
  )
  writeFileSync(
    join(root, 'apps', 'admin', 'package.json'),
    JSON.stringify(
      {
        name: '@zeus-ecosystem/admin',
        dependencies: { '@zeus-js/zeus': '0.2.0-rc.8', '@zeus-web/button': '0.2.0-rc.8' },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(root, 'apps', 'playground', 'package.json'),
    JSON.stringify(
      { name: '@zeus-ecosystem/playground', dependencies: { '@zeus-js/zeus': '0.2.0-rc.8' } },
      null,
      2,
    ),
  )

  const candidates = join(root, 'candidate-artifacts')
  mkdirSync(join(candidates, 'core', 'archives'), { recursive: true })
  mkdirSync(join(candidates, 'ui', 'archives'), { recursive: true })
  const coreBytes = Buffer.from('core tarball')
  const buttonBytes = Buffer.from('button tarball')
  writeFileSync(join(candidates, 'core', 'archives', 'zeus.tgz'), coreBytes)
  writeFileSync(join(candidates, 'ui', 'archives', 'button.tgz'), buttonBytes)

  const core = {
    schema: CORE_SCHEMA,
    repository: 'baicie/zeus',
    sourceCommit: CORE,
    coreVersion: '0.2.0-rc.9',
    target: 'x86_64-unknown-linux-gnu',
    packages: [
      {
        name: '@zeus-js/zeus',
        version: '0.2.0-rc.9',
        repository: 'baicie/zeus',
        commit: CORE,
        file: 'archives/zeus.tgz',
        sha256: createHash('sha256').update(coreBytes).digest('hex'),
      },
    ],
  }
  const ui = {
    schema: UI_SCHEMA,
    repository: 'baicie/zeus-ui',
    sourceCommit: UI,
    coreManifestSha256: sha256Value(validateCoreCandidate(core)),
    consumers: { admin: ['@zeus-web/button'], ai: [] },
    packages: [
      {
        name: '@zeus-web/button',
        version: '0.2.0-rc.8',
        repository: 'baicie/zeus-ui',
        commit: UI,
        file: 'archives/button.tgz',
        sha256: createHash('sha256').update(buttonBytes).digest('hex'),
      },
    ],
  }

  return {
    root,
    unit,
    candidates,
    set: { schema: 'zeus.demo-candidate-set/v1', core, ui },
  }
}

test('prepareInstall stages bytes, rewrites the app and leaves other apps alone', t => {
  const fixture = candidateFixture(t)
  const result = prepareInstall({
    root: fixture.root,
    unit: fixture.unit,
    candidateSet: fixture.set,
    candidatesDir: fixture.candidates,
  })

  assert.equal(result.packages.length, 2)
  assert.equal(
    readFileSync(join(fixture.root, '.demo-candidates', 'core', 'zeus.tgz'), 'utf8'),
    'core tarball',
  )
  const admin = JSON.parse(readFileSync(join(fixture.root, 'apps', 'admin', 'package.json'), 'utf8'))
  assert.equal(admin.dependencies['@zeus-js/zeus'], '0.2.0-rc.9')
  assert.equal(admin.dependencies['@zeus-web/button'], '0.2.0-rc.8')
  const playground = JSON.parse(
    readFileSync(join(fixture.root, 'apps', 'playground', 'package.json'), 'utf8'),
  )
  assert.equal(playground.dependencies['@zeus-js/zeus'], '0.2.0-rc.8')
})

test('prepareInstall refuses a tarball whose bytes do not match the manifest', t => {
  const fixture = candidateFixture(t)
  fixture.set.core.packages[0].sha256 = '0'.repeat(64)
  assert.throws(
    () =>
      prepareInstall({
        root: fixture.root,
        unit: fixture.unit,
        candidateSet: fixture.set,
        candidatesDir: fixture.candidates,
      }),
    /expected sha256/,
  )
})

test('the selected app must not retain an old managed pin', t => {
  const fixture = candidateFixture(t)
  const versions = new Map([
    ['@zeus-js/zeus', '0.2.0-rc.9'],
    ['@zeus-web/button', '0.2.0-rc.8'],
  ])
  const problems = unexpectedManagedPins({ root: fixture.root, unit: 'admin', versions })
  assert.equal(problems.length, 1)
  prepareInstall({
    root: fixture.root,
    unit: fixture.unit,
    candidateSet: fixture.set,
    candidatesDir: fixture.candidates,
  })
  assert.deepEqual(unexpectedManagedPins({ root: fixture.root, unit: 'admin', versions }), [])
})

test('AI-only lock resolution excludes Admin and retains the Host used for recording', t => {
  const fixture = candidateFixture(t, 'ai')
  mkdirSync(join(fixture.root, 'apps', 'ai-workbench'))
  writeFileSync(
    join(fixture.root, 'apps', 'ai-workbench', 'package.json'),
    JSON.stringify({ name: '@zeus-ecosystem/ai-workbench', dependencies: { '@zeus-js/zeus': '0.2.0-rc.8' } }),
  )
  prepareInstall({
    root: fixture.root, unit: fixture.unit, candidateSet: fixture.set, candidatesDir: fixture.candidates,
  })
  const workspace = readFileSync(join(fixture.root, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(workspace, /apps\/ai-workbench/)
  assert.match(workspace, /apps\/ai-host/)
  assert.doesNotMatch(workspace, /apps\/(\*|admin)|peerDependencyRules/)
  assert.match(workspace, /vue: 3\.5\.38/)
})
