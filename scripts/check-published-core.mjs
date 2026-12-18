/**
 * Verifies the published Core packages on the public npm registry.
 *
 * The Core version is read from `infra/contracts/published-pair.json`
 * (`core.version`), not from the compatibility matrix: the matrix is history,
 * and picking a `status === 'blocked'` entry always checked an ancient Core
 * version. `--core <exact>` overrides the contract for a deliberate probe.
 *
 * A fetched package's `@zeus-js/*` dependencies must equal the Core version
 * unless the dependency is recorded in the contract's `independent` map, in
 * which case it must equal its own version there. Exempting only
 * `vite-plugin` left the other independent packages (compiler-wasm,
 * devtools-consumer) judged against the Core line.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONTRACT_PATH = 'infra/contracts/published-pair.json'
const REGISTRY = 'https://registry.npmjs.org/'
const CORE_PACKAGES = ['@zeus-js/zeus', '@zeus-js/signal', '@zeus-js/runtime-dom']
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const USAGE = 'Usage: check-published-core.mjs [--core <exact version>]'

export function readContract(rootDir = root) {
  return JSON.parse(readFileSync(resolve(rootDir, CONTRACT_PATH), 'utf8'))
}

export function parseOptions(argv) {
  const values = {}

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--core') throw new Error(USAGE)

    const value = argv[++i]

    if (!value) throw new Error('--core requires an exact version')
    if (!EXACT_VERSION.test(value)) {
      throw new Error('--core must be an exact version, not a range or tag')
    }

    values.core = value
  }

  return values
}

export function resolveCoreVersion(contract, override) {
  const core = override ?? contract?.core?.version

  if (!core) {
    throw new Error(
      'no Core version: pass --core or record core.version in ' + CONTRACT_PATH,
    )
  }

  if (!EXACT_VERSION.test(core)) {
    throw new Error('Core version must be an exact version, not a range or tag: ' + core)
  }

  return core
}

export function checkDependencies(packageName, dependencies = {}, { core, independent = {} }) {
  const errors = []

  for (const [dep, version] of Object.entries(dependencies)) {
    if (!dep.startsWith('@zeus-js/')) continue

    const independentVersion = independent[dep]

    if (independentVersion !== undefined) {
      if (version !== independentVersion) {
        errors.push(
          `${packageName} depends on independent ${dep}@${version}, expected ${independentVersion}`,
        )
      }
      continue
    }

    if (version !== core) {
      errors.push(`${packageName} depends on ${dep}@${version}, expected ${core}`)
    }
  }

  return errors
}

export async function checkPackage(
  name,
  { core, independent, fetchImpl = fetch },
) {
  const url = REGISTRY + encodeURIComponent(name) + '/' + encodeURIComponent(core)
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(15000) })

  if (!response.ok) {
    return [`${name}@${core} registry status ${response.status}`]
  }

  const pkg = await response.json()
  const errors = []

  if (pkg.version !== core) {
    errors.push(`${name} returned registry version ${pkg.version}, expected ${core}`)
  }

  errors.push(...checkDependencies(name, pkg.dependencies, { core, independent }))

  return errors
}

async function main() {
  const options = parseOptions(process.argv.slice(2))
  const contract = readContract()
  const core = resolveCoreVersion(contract, options.core)
  const independent = contract?.independent ?? {}
  let failed = false

  for (const name of CORE_PACKAGES) {
    const errors = await checkPackage(name, { core, independent })

    if (errors.length > 0) {
      for (const error of errors) console.error('FAIL: ' + error)
      failed = true
      continue
    }

    console.log('PASS: ' + name + '@' + core + ' is published with aligned Core dependencies')
  }

  if (failed) process.exitCode = 1
  else console.log('This is Core-only registry evidence, not an approved UI pairing.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
