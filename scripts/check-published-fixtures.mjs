/**
 * Guards the published-consumer fixtures against becoming a lie.
 *
 * A fixture earns its name only while every Zeus dependency resolves to a
 * tarball from the public registry at an exact published version. Four ways it
 * can silently stop being true:
 *
 * 1. a `workspace:` or `file:` specifier, or a `link:` dependency;
 * 2. a `paths` / alias entry pointing at another checkout;
 * 3. a range instead of an exact version (so the fixture drifts under you);
 * 4. a committed lockfile that still resolves a package at another version
 *    (the manifest was bumped without regenerating the lockfile) or that
 *    records no resolution for a pinned dependency.
 *
 * This checks all four and exits non-zero on any of them. It does not install
 * anything and does not need the network. Registry availability itself is
 * proven by the install run, not here; this compares the committed lockfile's
 * recorded resolution against the manifest's exact pin.
 *
 * Lockfile semantics: every fixture must commit at least one lockfile
 * (`pnpm-lock.yaml` today). `package-lock.json` is generated per npm CI run
 * and is not committed, so its absence is normal. Every lockfile that is
 * present — pnpm's or npm's — must resolve every Zeus dependency to exactly
 * the version the manifest pins.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const FIXTURES_ROOT = 'fixtures/published-consumer'
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const ZEUS_SCOPES = ['@zeus-js/', '@zeus-web/']

/**
 * Packages on their own version line, read from the contract.
 *
 * This was a hardcoded table, and it went stale the moment `vite-plugin` moved
 * to 0.0.6 — the check then reported the *fixture* as wrong for carrying the
 * published version. A version that has to be typed into a second file is a
 * version that will disagree with the first; `published-pair.json` already
 * records which packages sit outside the Core line and at what version, so this
 * reads it instead of repeating it.
 */
function readIndependentVersions(root) {
  const contractPath = resolve(root, 'infra/contracts/published-pair.json')

  if (!existsSync(contractPath)) return {}

  try {
    const contract = JSON.parse(readFileSync(contractPath, 'utf8'))
    return contract.independent ?? {}
  } catch {
    return {}
  }
}

const INDEPENDENT_VERSIONS = readIndependentVersions(resolve(import.meta.dirname, '..'))

export function listFixtures(root) {
  const directory = resolve(root, FIXTURES_ROOT)

  if (!existsSync(directory)) return []

  return readdirSync(directory)
    .filter(name => statSync(join(directory, name)).isDirectory())
    .map(name => ({ name, directory: join(directory, name) }))
}

/** Every specifier in a manifest that points at Zeus. */
export function zeusSpecifiers(manifest) {
  const found = []

  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      if (ZEUS_SCOPES.some(scope => name.startsWith(scope))) {
        found.push({ field, name, version: String(version) })
      }
    }
  }

  return found
}

/** Strips pnpm's peer-dependency suffix: `0.2.0-rc.8(foo@1)` -> `0.2.0-rc.8`. */
function resolvedVersion(version) {
  return String(version ?? '').split('(')[0]
}

function unquote(value) {
  const text = value.trim()
  return /^'.*'$/.test(text) || /^".*"$/.test(text) ? text.slice(1, -1) : text
}

/**
 * Reads the `importers` block of a pnpm lockfile.
 *
 * Only the root importer's dependency fields are needed, so this reads the
 * fixed indentation pnpm emits instead of pulling in a YAML parser.
 */
export function parsePnpmImporters(source) {
  const importers = {}
  let inImporters = false
  let importer = null
  let field = null
  let packageName = null

  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith('#')) continue

    if (/^\S/.test(line)) {
      inImporters = line.trim() === 'importers:'
      importer = field = packageName = null
      continue
    }

    if (!inImporters) continue

    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()

    if (!trimmed) continue

    if (indent === 2 && trimmed.endsWith(':')) {
      importer = unquote(trimmed.slice(0, -1))
      importers[importer] ??= {}
      field = packageName = null
      continue
    }

    if (!importer) continue

    if (indent === 4 && trimmed.endsWith(':')) {
      field = unquote(trimmed.slice(0, -1))
      importers[importer][field] ??= {}
      packageName = null
      continue
    }

    if (!field) continue

    if (indent === 6 && trimmed.endsWith(':')) {
      packageName = unquote(trimmed.slice(0, -1))
      importers[importer][field][packageName] ??= {}
      continue
    }

    if (packageName && indent === 8) {
      const match = trimmed.match(/^([A-Za-z]+):\s*(.*)$/)
      if (match) {
        importers[importer][field][packageName][match[1]] = unquote(match[2])
      }
    }
  }

  return importers
}

/** Every pnpm-resolved Zeus dependency must equal the manifest's exact pin. */
export function checkPnpmLockfile(fixtureName, source, manifest) {
  const importers = parsePnpmImporters(source)
  const rootImporter = importers['.']

  if (!rootImporter) {
    return [`${fixtureName}: pnpm-lock.yaml does not contain the root importer`]
  }

  const errors = []

  for (const { field, name, version } of zeusSpecifiers(manifest)) {
    const entry = rootImporter[field]?.[name]

    if (!entry) {
      errors.push(
        `${fixtureName}: pnpm-lock.yaml does not resolve ${name} (${field}); manifest pins ${version}`,
      )
      continue
    }

    const resolved = resolvedVersion(entry.version)
    const specifierMatches = entry.specifier === undefined || entry.specifier === version

    if (resolved !== version || !specifierMatches) {
      errors.push(
        `${fixtureName}: pnpm-lock.yaml resolves ${name} to ${entry.version ?? '(nothing)'} (specifier ${entry.specifier ?? '(none)'}), manifest pins ${version}`,
      )
    }
  }

  return errors
}

/** Every npm-resolved Zeus dependency must equal the manifest's exact pin. */
export function checkNpmLockfile(fixtureName, source, manifest) {
  let lock

  try {
    lock = JSON.parse(source)
  } catch {
    return [`${fixtureName}: package-lock.json is not valid JSON`]
  }

  const errors = []
  const packages = lock.packages ?? {}
  const legacy = lock.dependencies ?? {}

  for (const { field, name, version } of zeusSpecifiers(manifest)) {
    const entry = packages[`node_modules/${name}`] ?? legacy[name]

    if (!entry) {
      errors.push(
        `${fixtureName}: package-lock.json does not resolve ${name} (${field}); manifest pins ${version}`,
      )
      continue
    }

    if (entry.version !== version) {
      errors.push(
        `${fixtureName}: package-lock.json resolves ${name} to ${entry.version ?? '(nothing)'}, manifest pins ${version}`,
      )
    }
  }

  return errors
}

/**
 * Checks the committed lockfiles a fixture carries.
 *
 * `undefined` means the file is absent, not empty. A fixture must commit at
 * least one lockfile; an absent `package-lock.json` is expected because npm
 * runs regenerate it and upload it as evidence. Every present lockfile is
 * checked — one cannot excuse a wrong resolution in the other.
 */
export function checkLockfiles(fixtureName, manifest, { pnpmLock, npmLock } = {}) {
  if (pnpmLock === undefined && npmLock === undefined) {
    return [
      `${fixtureName}: no committed lockfile (pnpm-lock.yaml or package-lock.json); the exact pins cannot be verified`,
    ]
  }

  const errors = []

  if (pnpmLock !== undefined) {
    errors.push(...checkPnpmLockfile(fixtureName, pnpmLock, manifest))
  }

  if (npmLock !== undefined) {
    errors.push(...checkNpmLockfile(fixtureName, npmLock, manifest))
  }

  return errors
}

function readCommittedLockfiles(directory) {
  const locks = {}

  for (const [key, file] of [
    ['pnpmLock', 'pnpm-lock.yaml'],
    ['npmLock', 'package-lock.json'],
  ]) {
    const path = join(directory, file)

    if (existsSync(path)) locks[key] = readFileSync(path, 'utf8')
  }

  return locks
}

/**
 * Checks one fixture's manifest.
 *
 * Returns messages rather than throwing so a single fixture with three
 * problems reports all three at once.
 */
export function checkManifest(fixtureName, manifest) {
  const errors = []

  for (const { field, name, version } of zeusSpecifiers(manifest)) {
    if (version.startsWith('workspace:')) {
      errors.push(`${fixtureName}: ${name} uses workspace: (${version}) in ${field}`)
      continue
    }

    if (version.startsWith('file:') || version.startsWith('link:')) {
      errors.push(`${fixtureName}: ${name} points at a local path (${version}) in ${field}`)
      continue
    }

    if (!EXACT_VERSION.test(version)) {
      errors.push(
        `${fixtureName}: ${name} is pinned to "${version}", which is a range; an exact published version is required`,
      )
    }

    const independent = INDEPENDENT_VERSIONS[name]

    if (independent && version !== independent) {
      errors.push(
        `${fixtureName}: ${name} must be ${independent} (its own version line), found ${version}`,
      )
    }
  }

  return errors
}

/** Rejects any tsconfig `paths` entry that escapes node_modules. */
export function checkTsconfig(fixtureName, tsconfig) {
  const errors = []
  const paths = tsconfig.compilerOptions?.paths ?? {}

  for (const [alias, targets] of Object.entries(paths)) {
    for (const target of targets ?? []) {
      if (!String(target).includes('node_modules')) {
        errors.push(
          `${fixtureName}: tsconfig paths maps ${alias} to ${target}, which is not a published package`,
        )
      }
    }
  }

  if (tsconfig.compilerOptions?.skipLibCheck === true) {
    errors.push(
      `${fixtureName}: skipLibCheck must be false; published .d.ts files are part of what is being verified`,
    )
  }

  return errors
}

/** Rejects a Vite config that aliases Zeus to a source checkout. */
export function checkViteConfig(fixtureName, source) {
  const errors = []

  if (!source) return errors

  if (/alias\s*:/.test(source) && /zeus/i.test(source)) {
    errors.push(`${fixtureName}: vite config declares a Zeus alias`)
  }

  if (/\.\.[\\/]\.\.[\\/]/.test(source)) {
    errors.push(`${fixtureName}: vite config reaches outside the fixture with a relative path`)
  }

  return errors
}

export function checkFixtures(root = process.cwd()) {
  const errors = []

  for (const fixture of listFixtures(root)) {
    const manifestPath = join(fixture.directory, 'package.json')

    if (!existsSync(manifestPath)) {
      errors.push(`${fixture.name}: no package.json`)
      continue
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

    errors.push(...checkManifest(fixture.name, manifest))
    errors.push(...checkLockfiles(fixture.name, manifest, readCommittedLockfiles(fixture.directory)))

    const tsconfigPath = join(fixture.directory, 'tsconfig.json')

    if (existsSync(tsconfigPath)) {
      errors.push(
        ...checkTsconfig(fixture.name, JSON.parse(readFileSync(tsconfigPath, 'utf8'))),
      )
    }

    for (const name of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
      const configPath = join(fixture.directory, name)

      if (existsSync(configPath)) {
        errors.push(
          ...checkViteConfig(fixture.name, readFileSync(configPath, 'utf8')),
        )
      }
    }
  }

  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = checkFixtures()

  if (errors.length > 0) {
    for (const error of errors) console.error(`error: ${error}`)
    process.exit(1)
  }

  console.log(
    `published fixtures PASS: ${listFixtures(process.cwd()).length} fixtures pin exact published versions and their committed lockfiles resolve them`,
  )
}
