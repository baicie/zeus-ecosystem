/**
 * Applies a Core/UI candidate to one application's install tree.
 *
 * The published dependency graph and the candidate graph are kept apart: the
 * checkout is clean when the run starts, this module writes the temporary
 * overrides, and the generated lockfile makes the substitution auditable. A
 * package that resolves back to the registry is a failed candidate, not a
 * partial success.
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  CANDIDATE_SET_SCHEMA,
  MANAGED_SCOPES,
  createCandidateSet,
  managedPackagesForUnit,
  sha256File,
  sha256Hex,
} from './demo-candidate.mjs'

export const INSTALL_SCHEMA = 'zeus.demo-candidate-install/v1'

const UNIT_WORKSPACE = {
  playground: '@zeus-ecosystem/playground',
  admin: '@zeus-ecosystem/admin',
  ai: '@zeus-ecosystem/ai-workbench',
}

const UNIT_APP = {
  playground: 'apps/playground/package.json',
  admin: 'apps/admin/package.json',
  ai: 'apps/ai-workbench/package.json',
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies']
const NATIVE_PLATFORM_PREFIX = '@zeus-js/compiler-native-'

function yamlQuote(value) {
  return JSON.stringify(value)
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Adds managed overrides without dropping the workspace's own overrides.
 *
 * A conflicting entry for the same package is refused rather than replaced:
 * an application override can hide a peer mismatch, and the caller must
 * decide which graph is intended.
 */
export function mergeWorkspaceOverrides(source, overrides) {
  const keys = Object.keys(overrides).sort()
  if (keys.length === 0) return source

  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => /^overrides:\s*(?:\{\s*\})?\s*(?:#.*)?$/.test(line))

  if (start === -1) {
    const trimmed = source.endsWith(newline) ? source.slice(0, -newline.length) : source
    return [
      trimmed,
      'overrides:',
      ...keys.map(key => `  ${yamlQuote(key)}: ${yamlQuote(overrides[key])}`),
      '',
    ].join(newline)
  }

  if (/^overrides:\s*\{\s*\}\s*(?:#.*)?$/.test(lines[start])) {
    lines[start] = 'overrides:'
  }

  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line !== '' && !line.startsWith(' ') && !line.startsWith('\t') && !line.startsWith('#')) {
      break
    }
    end += 1
  }

  let insertAt = start + 1
  for (let index = start + 1; index < end; index += 1) {
    if (lines[index].trim() !== '') insertAt = index + 1
  }

  for (const key of keys) {
    const pattern = new RegExp(`^\\s+${escapeRegex(yamlQuote(key))}\\s*:\\s*(.*)$`)
    const existing = lines
      .slice(start + 1, end)
      .map((line, offset) => ({ line, index: start + 1 + offset }))
      .find(entry => pattern.test(entry.line))

    if (existing) {
      const match = existing.line.match(pattern)
      const raw = (match?.[1] ?? '').trim()
      const value = raw.replace(/^(['"])(.*)\1$/, '$2')
      if (value !== overrides[key]) {
        throw new Error(
          `pnpm-workspace.yaml already overrides ${key} as ${value}; candidate needs ${overrides[key]}`,
        )
      }
      continue
    }

    lines.splice(insertAt, 0, `  ${yamlQuote(key)}: ${yamlQuote(overrides[key])}`)
    insertAt += 1
    end += 1
  }

  return lines.join(newline)
}

/**
 * Allows the candidate Core runtime to satisfy peers declared by workspace
 * importers that are not part of the selected unit.
 *
 * `pnpm install --lockfile-only` still resolves every workspace importer even
 * with `--filter`. Playground has no UI candidate overrides, so Admin's
 * published `@zeus-web/*` packages would otherwise fail the whole install
 * because their peer range names the previous Core version. The exception is
 * narrow: it names only the candidate Core version and leaves every other peer
 * check strict.
 */
export function mergeWorkspacePeerRules(source, allowedVersions) {
  const keys = Object.keys(allowedVersions).sort()
  if (keys.length === 0) return source

  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line =>
    /^peerDependencyRules:\s*(?:#.*)?$/.test(line),
  )

  if (start === -1) {
    const trimmed = source.endsWith(newline)
      ? source.slice(0, -newline.length)
      : source
    return [
      trimmed,
      'peerDependencyRules:',
      '  allowedVersions:',
      ...keys.map(
        key => `    ${yamlQuote(key)}: ${yamlQuote(allowedVersions[key])}`,
      ),
      '',
    ].join(newline)
  }

  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    if (
      line !== '' &&
      !line.startsWith(' ') &&
      !line.startsWith('\t') &&
      !line.startsWith('#')
    ) {
      break
    }
    end += 1
  }

  const allowed = lines.findIndex(
    (line, index) =>
      index > start &&
      index < end &&
      /^ {2}allowedVersions:\s*(?:#.*)?$/.test(line),
  )
  if (allowed === -1) {
    lines.splice(
      start + 1,
      0,
      '  allowedVersions:',
      ...keys.map(
        key => `    ${yamlQuote(key)}: ${yamlQuote(allowedVersions[key])}`,
      ),
    )
    return lines.join(newline)
  }

  let allowedEnd = allowed + 1
  while (allowedEnd < end) {
    const line = lines[allowedEnd]
    if (
      line !== '' &&
      !line.startsWith('    ') &&
      !line.startsWith('\t\t') &&
      !line.startsWith('#')
    ) {
      break
    }
    allowedEnd += 1
  }

  let insertAt = allowed + 1
  for (let index = allowed + 1; index < allowedEnd; index += 1) {
    if (lines[index].trim() !== '') insertAt = index + 1
  }

  for (const key of keys) {
    const pattern = new RegExp(`^\\s{4}${escapeRegex(yamlQuote(key))}\\s*:\\s*(.*)$`)
    const existing = lines
      .slice(allowed + 1, allowedEnd)
      .map((line, offset) => ({ line, index: allowed + 1 + offset }))
      .find(entry => pattern.test(entry.line))

    if (existing) {
      const match = existing.line.match(pattern)
      const raw = (match?.[1] ?? '').trim()
      const value = raw.replace(/^(['"])(.*)\1$/, '$2')
      if (value !== allowedVersions[key]) {
        throw new Error(
          `pnpm-workspace.yaml already allows ${key} ${value} as a peer; candidate needs ${allowedVersions[key]}`,
        )
      }
      continue
    }

    lines.splice(insertAt, 0, `    ${yamlQuote(key)}: ${yamlQuote(allowedVersions[key])}`)
    insertAt += 1
    allowedEnd += 1
    end += 1
  }

  return lines.join(newline)
}

function packageVersionMap(packages) {
  return new Map(packages.map(entry => [entry.name, entry.version]))
}

/**
 * Rewrites only managed dependencies the package already declares.
 *
 * A missing candidate package is an error when the manifest names it: silently
 * leaving the registry pin in place would build a mixed Core/UI graph.
 */
export function alignPackageVersions(pkg, versions) {
  const changedFields = []

  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = pkg[field]
    if (!dependencies || typeof dependencies !== 'object') continue

    for (const name of Object.keys(dependencies)) {
      if (!MANAGED_SCOPES.some(scope => name.startsWith(scope))) continue
      const version = versions.get(name)
      if (!version) {
        throw new Error(`${pkg.name ?? 'package'} depends on ${name}, which the candidate does not contain`)
      }
      if (dependencies[name] !== version) {
        dependencies[name] = version
        changedFields.push(`${field}.${name}`)
      }
    }
  }

  return changedFields
}

function safePackageDirectory(name) {
  return name.replace(/^@/, '').replace(/[^0-9a-zA-Z._-]+/g, '-')
}

function overrideSpec(entry) {
  return entry.name.startsWith(NATIVE_PLATFORM_PREFIX)
    ? `file:./.demo-candidates/${entry.source}/extracted/${safePackageDirectory(entry.name)}`
    : `file:./.demo-candidates/${entry.source}/${basename(entry.file)}`
}

export function candidateOverrides(packages) {
  return Object.fromEntries(
    packages
      .map(entry => [entry.name, overrideSpec(entry)])
      .sort(([left], [right]) => left.localeCompare(right)),
  )
}

function copyVerified(sourceFile, destinationFile, expectedSha256) {
  if (!existsSync(sourceFile)) throw new Error(`candidate tarball is missing: ${sourceFile}`)
  const actual = sha256File(sourceFile)
  if (actual !== `sha256:${expectedSha256}`) {
    throw new Error(`${sourceFile} has ${actual}, expected sha256:${expectedSha256}`)
  }
  mkdirSync(dirname(destinationFile), { recursive: true })
  copyFileSync(sourceFile, destinationFile)
  const copied = sha256File(destinationFile)
  if (copied !== actual) throw new Error(`${destinationFile} changed while copying`)
}

export function stageCandidateTarballs({ root, candidatesDir, packages }) {
  const staged = []
  for (const entry of packages) {
    const sourceFile = join(candidatesDir, entry.source, entry.file)
    const destinationFile = join(root, '.demo-candidates', entry.source, basename(entry.file))
    copyVerified(sourceFile, destinationFile, entry.sha256)
    if (entry.name.startsWith(NATIVE_PLATFORM_PREFIX)) {
      const extracted = join(
        root,
        '.demo-candidates',
        entry.source,
        'extracted',
        safePackageDirectory(entry.name),
      )
      rmSync(extracted, { recursive: true, force: true })
      mkdirSync(extracted, { recursive: true })
      execFileSync('tar', [
        '-xzf',
        destinationFile,
        '-C',
        extracted,
        '--strip-components=1',
      ])
      const manifest = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'))
      if (manifest.name !== entry.name || manifest.version !== entry.version) {
        throw new Error(
          `${entry.name}: extracted candidate manifest is ${manifest.name}@${manifest.version}`,
        )
      }
    }
    staged.push({
      name: entry.name,
      version: entry.version,
      source: entry.source,
      file: posix.join('.demo-candidates', entry.source, basename(entry.file)),
      sha256: entry.sha256,
    })
  }
  return staged
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function prepareInstall({
  root = process.cwd(),
  unit,
  candidateSet,
  candidatesDir,
}) {
  if (!UNIT_WORKSPACE[unit]) throw new Error(`unknown deployment unit: ${unit}`)
  if (candidateSet?.schema !== CANDIDATE_SET_SCHEMA) {
    throw new Error(`candidate set schema must be ${CANDIDATE_SET_SCHEMA}`)
  }

  const normalized = createCandidateSet({
    coreManifest: candidateSet.core,
    coreManifestSha256: candidateSet.sources?.core?.manifestSha256,
    uiManifest: candidateSet.ui,
    uiManifestSha256: candidateSet.sources?.ui?.manifestSha256,
    expectedCoreCommit: candidateSet.core?.sourceCommit,
    expectedUiCommit: candidateSet.ui?.sourceCommit,
  })
  const packages = managedPackagesForUnit(normalized, unit)
  const staged = stageCandidateTarballs({ root, candidatesDir, packages })
  const versions = packageVersionMap(packages)
  const overrides = candidateOverrides(packages)

  const workspaceFile = join(root, 'pnpm-workspace.yaml')
  const workspace = readFileSync(workspaceFile, 'utf8')
  let candidateWorkspace = mergeWorkspaceOverrides(workspace, overrides)
  const candidateCoreVersion = versions.get('@zeus-js/zeus')
  if (unit === 'playground' && candidateCoreVersion) {
    candidateWorkspace = mergeWorkspacePeerRules(candidateWorkspace, {
      '@zeus-js/zeus': candidateCoreVersion,
    })
  }
  writeFileSync(workspaceFile, candidateWorkspace)

  const appFile = join(root, UNIT_APP[unit])
  const appPackage = readJson(appFile)
  const changed = alignPackageVersions(appPackage, versions)
  if (changed.length > 0) writeFileSync(appFile, `${JSON.stringify(appPackage, null, 2)}\n`)

  return {
    schema: INSTALL_SCHEMA,
    unit,
    app: UNIT_APP[unit],
    workspacePackage: UNIT_WORKSPACE[unit],
    candidateSet: normalized,
    packages: staged,
    changed,
  }
}

function pnpm(args, root) {
  execFileSync('pnpm', args, {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      npm_config_manage_package_manager_versions: 'false',
    },
  })
}

export function installCandidate({ root = process.cwd(), unit }) {
  const workspacePackage = UNIT_WORKSPACE[unit]
  if (!workspacePackage) throw new Error(`unknown deployment unit: ${unit}`)

  pnpm(
    [
      'install',
      '--lockfile-only',
      '--no-frozen-lockfile',
      '--ignore-scripts',
      '--strict-peer-dependencies',
      '--filter',
      `${workspacePackage}...`,
    ],
    root,
  )
  /*
   * A lockfile-only pass does not need a node_modules tree. pnpm can leave
   * optional file: tarballs linked as raw files there, so remove the partial
   * tree before the frozen install creates the real package layout.
   */
  rmSync(join(root, 'node_modules'), { recursive: true, force: true })
  pnpm(
    [
      'install',
      '--frozen-lockfile',
      '--force',
      '--strict-peer-dependencies',
      '--filter',
      `${workspacePackage}...`,
    ],
    root,
  )

  return {
    lockfileSha256: sha256Hex(readFileSync(join(root, 'pnpm-lock.yaml'))),
  }
}

export function collectManagedDependencies(
  node,
  packages,
  found = new Map(),
  seen = new WeakSet(),
) {
  if (!node || typeof node !== 'object') return found
  if (seen.has(node)) return found
  seen.add(node)
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, entry] of Object.entries(node[field] ?? {})) {
      if (!entry || typeof entry !== 'object') continue
      if (packages.has(name)) {
        const records = found.get(name) ?? []
        let version = entry.version
        if (
          (!version || !/^\d+\.\d+\.\d+/.test(String(version))) &&
          entry.path
        ) {
          try {
            const manifest = JSON.parse(
              readFileSync(join(entry.path, 'package.json'), 'utf8'),
            )
            if (manifest.name === name) version = manifest.version
          } catch {
            // The subsequent verification reports the unusable record.
          }
        }
        records.push({
          version,
          resolved: entry.resolved ?? null,
          path: entry.path ?? null,
        })
        found.set(name, records)
      }
      collectManagedDependencies(entry, packages, found, seen)
    }
  }
  return found
}

export function installationProblems({ found, expected, direct }) {
  const problems = []
  for (const name of direct) {
    if (!found.has(name)) problems.push(`${name} is not installed`)
  }
  for (const [name, records] of found) {
    const entry = expected.get(name)
    if (!entry) {
      problems.push(`${name} is installed but is absent from the candidate`)
      continue
    }
    for (const record of records) {
      if (record.version !== entry.version) {
        problems.push(`${name} installed ${record.version}, candidate is ${entry.version}`)
      }
      const resolved = String(record.resolved ?? '')
      const installedPath = String(record.path ?? '')
      if (!resolved.includes('.demo-candidates') && !installedPath.includes('.demo-candidates')) {
        problems.push(
          `${name}@${record.version} resolved from ${resolved || installedPath || '(unknown)'}, not the candidate tarball`,
        )
      }
    }
  }

  for (const runtime of ['@zeus-js/zeus', '@zeus-js/runtime-dom', '@zeus-js/signal']) {
    const records = found.get(runtime) ?? []
    const paths = [...new Set(records.map(record => record.path).filter(Boolean))]
    if (paths.length > 1) {
      problems.push(`${runtime} is installed more than once: ${paths.join(', ')}`)
    }
  }
  return problems
}

export function verifyInstalledCandidate({ root = process.cwd(), unit, packages }) {
  const workspacePackage = UNIT_WORKSPACE[unit]
  if (!workspacePackage) throw new Error(`unknown deployment unit: ${unit}`)
  const expected = new Map(packages.map(entry => [entry.name, entry]))
  const appPackage = readJson(join(root, UNIT_APP[unit]))
  const direct = new Set(
    DEPENDENCY_FIELDS.flatMap(field =>
      Object.keys(appPackage[field] ?? {}).filter(name =>
        MANAGED_SCOPES.some(scope => name.startsWith(scope)),
      ),
    ),
  )
  const output = execFileSync(
    'pnpm',
    ['--filter', workspacePackage, 'list', '--depth', 'Infinity', '--json'],
    { cwd: root, encoding: 'utf8' },
  )
  const projects = JSON.parse(output)
  const found = new Map()
  for (const project of projects) collectManagedDependencies(project, expected, found)

  const problems = installationProblems({ found, expected, direct })

  if (problems.length > 0) {
    throw new Error(`candidate install verification failed:\n  ${problems.join('\n  ')}`)
  }

  return {
    workspacePackage,
    packages: Object.fromEntries(
      [...found.entries()].map(([name, records]) => [
        name,
        [...new Set(records.map(record => record.version))].sort(),
      ]),
    ),
  }
}

/**
 * The selected app must not retain a managed pin the rewrite missed.
 *
 * Other apps are deliberately not checked: an Admin-only run leaves
 * Playground on the published graph, and the filtered install makes the
 * selected app the unit of evidence.
 */
export function unexpectedManagedPins({ root = process.cwd(), unit, versions }) {
  const problems = []
  for (const file of [join(root, UNIT_APP[unit]), join(root, 'package.json')]) {
    let pkg
    try {
      pkg = readJson(file)
    } catch {
      continue
    }
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, version] of Object.entries(pkg[field] ?? {})) {
        if (!MANAGED_SCOPES.some(scope => name.startsWith(scope))) continue
        const expected = versions.get(name)
        if (expected && version !== expected) {
          problems.push(
            `${file}: ${field}.${name} is ${version}, candidate uses ${expected}`,
          )
        }
      }
    }
  }
  return problems
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command] = process.argv.slice(2)
    const args = process.argv.slice(2)
    const root = resolve(flag(args, '--root') ?? process.cwd())

    if (command === 'prepare') {
      const unit = flag(args, '--unit')
      const setFile = flag(args, '--set')
      const candidatesDir = flag(args, '--candidates')
      const out = flag(args, '--out')
      if (!unit || !setFile || !candidatesDir) {
        throw new Error('prepare needs --unit, --set and --candidates')
      }

      const prepared = prepareInstall({
        root,
        unit,
        candidateSet: readJson(setFile),
        candidatesDir: resolve(candidatesDir),
      })
      const installed = installCandidate({ root, unit })
      const versions = new Map(prepared.packages.map(entry => [entry.name, entry.version]))
      const pins = unexpectedManagedPins({ root, unit, versions })
      if (pins.length > 0) {
        throw new Error(`candidate install left managed pins behind:\n  ${pins.join('\n  ')}`)
      }
      const verified = verifyInstalledCandidate({
        root,
        unit,
        packages: prepared.packages,
      })
      const result = {
        ...prepared,
        ...installed,
        verified,
      }
      if (out) writeJson(resolve(out), result)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else if (command === 'check-clean') {
      const output = execFileSync('git', ['status', '--porcelain'], {
        cwd: root,
        encoding: 'utf8',
      }).trim()
      if (output) {
        throw new Error(`candidate install must start from a clean checkout:\n${output}`)
      }
    } else {
      throw new Error('usage: demo-install.mjs prepare|check-clean [options]')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
