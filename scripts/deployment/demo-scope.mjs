/**
 * Decides which demo deployment units a commit changes.
 *
 * The demo path deploys three independent units. A commit that touches one
 * app must not rebuild or restart the other two, while a commit that changes a
 * shared build input (the lockfile, the published pair, the build-identity
 * script) must propagate to every unit that consumes it.
 *
 * ## Fail-safe, not fail-open
 *
 * A file this script does not recognise selects every unit. Deploying one
 * unit too many costs a rebuild; deploying one too few leaves production on
 * old code while the run is green. The second is the failure that hides.
 *
 * Usage:
 *   node scripts/deployment/demo-scope.mjs --base <sha> --head <sha> \
 *     --out temp/demo/scope.json
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SCHEMA = 'zeus.ecosystem.demo-scope/v1'

/**
 * The deployment units and the app tree each one owns.
 *
 * `product` is the image product from `infra/contracts/products.json`; the
 * workflow builds and deploys by unit, so the mapping lives here rather than
 * being repeated in YAML.
 */
export const UNITS = {
  playground: {
    unit: 'playground',
    product: 'playground',
    appPath: 'apps/playground',
    compose: 'infra/deployment/production/playground/compose.yml',
    publicUrl: 'https://playground.moonbyte.top:8443',
  },
  admin: {
    unit: 'admin',
    product: 'admin',
    appPath: 'apps/admin',
    compose: 'infra/deployment/production/admin/compose.yml',
    publicUrl: 'https://admin.moonbyte.top:8443',
  },
  ai: {
    unit: 'ai',
    product: 'ai-workbench',
    appPath: 'apps/ai-workbench',
    compose: 'infra/deployment/production/ai/compose.yml',
    publicUrl: 'https://ai.moonbyte.top:8443',
  },
}

export const UNIT_ORDER = ['playground', 'admin', 'ai']

/**
 * Shared build inputs, and why each one propagates.
 *
 * These are not style categories: every entry changes bytes inside more than
 * one image, or changes how all three images are built.
 */
const SHARED_BUILD_INPUTS = new Set([
  '.dockerignore',
  '.npmrc',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'infra/contracts/products.json',
  'infra/contracts/published-pair.json',
  'scripts/release/build-info.mjs',
  'scripts/release/product-release-identity.mjs',
  'scripts/release/demo-build.mjs',
  'scripts/deployment/demo-scope.mjs',
  'scripts/deployment/demo-deploy.mjs',
])

/**
 * Paths that cannot change a deployed image.
 *
 * Documentation and evidence are the common case. GitHub workflow files are
 * here too: changing how a deployment is triggered does not change an app, and
 * the first run after such a change is a manual `workflow_dispatch`.
 */
function isNonRuntime(path) {
  if (path.startsWith('docs/')) return true
  if (path.startsWith('demos/')) return true
  if (path.startsWith('delivery/')) return true
  if (path.startsWith('e2e/')) return true
  if (path.startsWith('reports/')) return true
  if (path.startsWith('temp/')) return true
  if (path.startsWith('.github/')) return true
  if (path.startsWith('scripts/__tests__/')) return true
  if (path.startsWith('scripts/checks/')) return true
  if (path === 'README.md' || path === 'SECURITY.md') return true
  if (path.endsWith('.md')) return true
  return false
}

/**
 * Classifies one changed file.
 *
 * Returns `undefined` for a file that does not matter, a unit name for a file
 * that matters to one unit, or `all` for a shared input. Callers treat an
 * unrecognised path as `all`, which is the safe direction.
 */
export function classifyPath(path) {
  if (!path) return undefined
  if (isNonRuntime(path)) return undefined

  if (SHARED_BUILD_INPUTS.has(path)) return 'all'

  for (const unit of UNIT_ORDER) {
    const declaration = UNITS[unit]
    if (path === declaration.appPath || path.startsWith(`${declaration.appPath}/`)) {
      return unit
    }
    if (path === declaration.compose || path.startsWith(dirname(declaration.compose))) {
      return unit
    }
  }

  // `apps/ai-host` is built and tested but is not a deployment unit. Its
  // source does not change the AI Workbench image.
  if (path === 'apps/ai-host' || path.startsWith('apps/ai-host/')) return undefined

  /*
   * Every other application tree is either undeployed or unknown. Selecting
   * all units is the only answer that cannot leave a stale image running.
   */
  if (path.startsWith('apps/')) return 'all'
  if (path.startsWith('infra/')) return 'all'
  if (path.startsWith('scripts/')) return 'all'
  if (path.startsWith('fixtures/')) return 'all'

  return 'all'
}

/**
 * Computes the unit selection for a set of paths.
 *
 * `reasons` names the file that selected each unit so a run summary can
 * explain why an app was rebuilt without reading the workflow.
 */
export function selectUnits(paths) {
  const selected = new Set()
  const reasons = {}
  const ignored = []
  let all = false

  for (const path of paths) {
    const verdict = classifyPath(path)
    if (verdict === undefined) {
      ignored.push(path)
      continue
    }
    if (verdict === 'all') {
      all = true
      reasons.all ??= path
      continue
    }
    selected.add(verdict)
    reasons[verdict] ??= path
  }

  const units = all ? [...UNIT_ORDER] : UNIT_ORDER.filter(unit => selected.has(unit))

  return {
    units,
    matrix: units.map(unit => UNITS[unit]),
    reasons: Object.fromEntries(
      Object.entries(reasons).filter(([key]) => key === 'all' || units.includes(key)),
    ),
    ignored,
  }
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function commitExists(root, revision) {
  if (!revision || /^0+$/.test(revision)) return false
  try {
    git(['cat-file', '-e', `${revision}^{commit}`], root)
    return true
  } catch {
    return false
  }
}

export function computeScope({ root = process.cwd(), base, head, force }) {
  if (force) {
    const requested = force === 'all' ? [...UNIT_ORDER] : force.split(',').map(value => value.trim())
    const unknown = requested.filter(unit => !UNITS[unit])
    if (unknown.length > 0) throw new Error(`unknown deployment unit(s): ${unknown.join(', ')}`)
    return {
      schema: SCHEMA,
      mode: 'forced',
      base: null,
      head: head ?? null,
      files: [],
      units: requested,
      matrix: requested.map(unit => UNITS[unit]),
      reasons: Object.fromEntries(requested.map(unit => [unit, 'workflow_dispatch input'])),
      ignored: [],
    }
  }

  /*
   * A first push has an all-zero `before`. There is no diff to inspect, and
   * treating "no previous commit" as "nothing changed" would deploy nothing.
   */
  if (!commitExists(root, base)) {
    return {
      schema: SCHEMA,
      mode: 'initial',
      base: base ?? null,
      head: head ?? null,
      files: [],
      units: [...UNIT_ORDER],
      matrix: UNIT_ORDER.map(unit => UNITS[unit]),
      reasons: { all: 'no reachable base commit' },
      ignored: [],
    }
  }

  const files = git(['diff', '--name-only', base, head], root)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)

  const selection = selectUnits(files)

  return {
    schema: SCHEMA,
    mode: 'diff',
    base,
    head,
    files,
    ...selection,
  }
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2)
    const result = computeScope({
      base: flag(args, '--base'),
      head: flag(args, '--head') ?? git(['rev-parse', 'HEAD'], process.cwd()),
      force: flag(args, '--force'),
    })
    const out = flag(args, '--out')

    if (out) {
      const absolute = resolve(out)
      if (!existsSync(dirname(absolute))) mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, `${JSON.stringify(result, null, 2)}\n`)
    }

    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
