/**
 * Which commits a piece of evidence is actually about.
 *
 * ## The problem
 *
 * Evidence used to have one identity test: `report.sourceCommit === HEAD`.
 * That is right for a tree where every commit changes the product, and it is
 * wrong for this repository every time somebody edits a release script, a
 * document or a test. The alternative — re-running every gate after every
 * tooling commit — costs hours and proves nothing, because the bytes that
 * became the product are unchanged.
 *
 * Neither answer is acceptable, so the question is split in two:
 *
 *   * **product source commit** — the commit whose build inputs produced the
 *     images and the screenshots. Evidence is about this.
 *   * **delivery tooling commit** — the commit that ran the gates, wrote the
 *     reports and pushed the images. Evidence was *produced* by this.
 *
 * A report is current when both are the same commit. It is **equivalent** when
 * the tree moved but no product build input changed between them — a state
 * that is checkable with git rather than asserted. Anything else is stale.
 *
 * ## Why the build inputs are the list below
 *
 * `apps/**` is the product. `infra/contracts/**` decides what the products are
 * and which versions they consume. The lockfile decides the dependency
 * resolution. `pnpm-workspace.yaml` decides which packages exist and how they
 * are linked. The root `package.json` pins the toolchain versions the builds
 * run under. Nothing else can change a build output.
 *
 * `scripts/**` is deliberately partial: most of it is tooling, but
 * each app's `vite.config.ts` imports `scripts/release/build-info.mjs`, so a blanket
 * "scripts never matter" would be false. The import closure is computed rather
 * than listed — see `productBuildClosure` — so a script that becomes a build
 * input is picked up the moment a config imports it.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * Paths whose content decides a product build, in git pathspec form.
 *
 * `apps/` covers each app's source, its vite config and its package.json.
 * The rest are the resolution and toolchain inputs.
 */
/**
 * Paths a product build reads, named precisely.
 *
 * ## Why not `apps/` and `infra/`
 *
 * Both directories contain things no build reads. Each app's `scripts/`
 * directory holds the browser and visual gates, and `infra/deployment` holds
 * the deployment topology and the production compose templates. A change to a
 * test assertion or to a compose template marked every published image stale,
 * and clearing that meant rebuilding four images to deploy a tree whose product
 * bytes were identical.
 *
 * What a build actually reads is the app's source, the two files that configure
 * it, and the contracts that decide versions. The import closure below adds
 * anything outside these — a release script a vite config imports, for instance
 * — so this list is a floor rather than the whole answer.
 */
/**
 * Turns the human-readable path list into pathspecs git will actually match.
 *
 *   * a trailing slash becomes a recursive glob, because a directory pathspec
 *     with a slash matches nothing at all
 *   * the magic prefix turns on recursive `**`, so a pattern's wildcard may
 *     stand for one name and the rest of the pattern still reaches any depth
 *
 * The list stays readable because it is also documentation — the tests assert
 * its contents by name — and this is the one place that translates it.
 */
export function pathspecs(paths) {
  return paths.map(path => {
    if (path.endsWith('/')) return `:(glob)${path}**`
    if (path.includes('*')) return `:(glob)${path}`
    return path
  })
}

export const BUILD_INPUT_PATHS = [
  'apps/*/src/',
  'apps/*/vite.config.ts',
  'apps/*/vite.config.mjs',
  'apps/*/package.json',
  'apps/*/index.html',
  'apps/*/Dockerfile',
  'infra/contracts/',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
]

/** Extensions a build can execute. A data file cannot import another module. */
const MODULE_EXTENSIONS = ['.mjs', '.js', '.cjs', '.ts', '.tsx', '.mts', '.cts']

const IMPORT_SPECIFIER =
  /(?:import|export)[^'"()]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/**
 * Every non-installed module a product build can reach, by relative import.
 *
 * ## Why this is computed
 *
 * `scripts/release/build-info.mjs` is imported by all three vite configs, so it
 * is a build input — and so is everything it imports in turn. A hand-written
 * list of "important scripts" would be wrong the first time somebody adds an
 * import, and wrong in the direction that matters: a changed build input would
 * be read as tooling.
 *
 * ## What it walks
 *
 * Each app's `vite.config.*`, its `scripts/` directory and its `src/`, then the
 * relative imports found there transitively. Bare specifiers are skipped: they
 * resolve into `node_modules`, which the lockfile already covers.
 */
export function productBuildClosure(root, appIds) {
  const top = resolve(root)
  const entries = []

  const walk = (directory, out = []) => {
    if (!existsSync(directory)) return out
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', 'temp', 'dist', 'coverage', '.vite'].includes(entry.name)) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path, out)
      else if (MODULE_EXTENSIONS.includes(extname(entry.name))) out.push(path)
    }
    return out
  }

  for (const app of appIds) {
    const directory = join(top, 'apps', app)
    for (const config of ['vite.config.ts', 'vite.config.mjs', 'vite.config.js']) {
      const file = join(directory, config)
      if (existsSync(file)) entries.push(file)
    }
    /*
     * `src/` only — not `scripts/`.
     *
     * The app's `scripts/` directory holds the browser gates and the visual
     * checks. They import `@playwright/test` and this repository's release
     * tooling; the product build imports neither. Including them made a change
     * to a *test assertion* mark the built images stale, which would force a
     * four-image rebuild to deploy a tree whose product bytes were identical.
     *
     * What still counts is anything the build actually reaches: each app's
     * `vite.config.ts` is an entry point above, and it imports
     * `scripts/release/build-info.mjs`, so that file and its imports are in the
     * closure through the config rather than through a blanket directory walk.
     */
    entries.push(...walk(join(directory, 'src')))
  }

  const seen = new Set()
  const stack = [...entries]
  while (stack.length > 0) {
    const file = stack.pop()
    if (seen.has(file) || !existsSync(file) || !statSync(file).isFile()) continue
    seen.add(file)

    let source
    try {
      source = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    IMPORT_SPECIFIER.lastIndex = 0
    let match
    while ((match = IMPORT_SPECIFIER.exec(source)) !== null) {
      const specifier = match[1] ?? match[2] ?? match[3]
      /* A build input is a file in this repository; a package is the lockfile's job. */
      if (!specifier.startsWith('.')) continue
      const base = resolve(dirname(file), specifier)
      const candidates = [
        base,
        ...MODULE_EXTENSIONS.map(extension => base + extension),
        ...MODULE_EXTENSIONS.map(extension => join(base, `index${extension}`)),
      ]
      const hit = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      if (hit) stack.push(hit)
    }
  }

  return new Set([...seen].map(file => relative(top, file).split('\\').join('/')))
}

function extname(name) {
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index)
}

/** The product build inputs for this repository, including the computed closure. */
export function buildInputs(root) {
  const products = readJson(join(root, 'infra/contracts/products.json'))
  const appIds = (products?.products ?? []).map(product => product.productId)
  return { paths: BUILD_INPUT_PATHS, closure: productBuildClosure(root, appIds) }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Compares a record's source commit with the tree the reader is standing in.
 *
 * Returns one of:
 *
 *   CURRENT     same commit — the strongest answer, and the common one
 *   EQUIVALENT  different commits, and `git diff` over every build input is
 *               empty — the product these bytes describe is this tree's product
 *   STALE       a build input changed between them
 *   UNSTAMPED   the record names no commit, so nothing can be compared
 *   UNKNOWN     git could not answer (shallow clone, missing object)
 *
 * `EQUIVALENT` is not a weaker `CURRENT` dressed up: it carries the diff that
 * proves it, so a reader can check the claim instead of trusting it.
 */
export function sourceVerdict({ root, recorded, tree }) {
  if (typeof recorded !== 'string' || !/^[0-9a-f]{40}$/.test(recorded)) {
    return { state: 'UNSTAMPED', why: 'the record names no source commit' }
  }
  if (typeof tree !== 'string' || !/^[0-9a-f]{40}$/.test(tree)) {
    return { state: 'UNKNOWN', why: 'the tree commit is not known' }
  }
  if (recorded === tree) {
    return { state: 'CURRENT', recorded, tree, changed: [] }
  }

  const diff = changedBuildInputs({ root, from: recorded, to: tree })
  if (diff.state !== 'COMPARED') {
    return { state: 'UNKNOWN', recorded, tree, why: diff.why }
  }
  if (diff.changed.length === 0) {
    return { state: 'EQUIVALENT', recorded, tree, changed: [] }
  }
  return {
    state: 'STALE',
    recorded,
    tree,
    changed: diff.changed,
    why: `${diff.changed.length} product build input(s) changed between ${recorded.slice(0, 12)} and ${tree.slice(0, 12)}`,
  }
}

/**
 * Which build inputs differ between two commits.
 *
 * One `git diff --name-only` over the fixed paths, plus a second pass that
 * keeps any file inside the computed import closure. Two commands rather than
 * one because the closure is a set of unrelated paths, and a pathspec with
 * several hundred entries is slower than filtering the result.
 *
 * ## Why the pathspecs are rewritten before use
 *
 * BUILD_INPUT_PATHS is written for a human: the app source entry reads as
 * "every app's source tree". Git does not read it that way. Without the glob
 * magic a pathspec wildcard does not cross a directory boundary, so the
 * pattern matches one segment and stops — and a directory pathspec with a
 * trailing slash matches nothing at all. Measured on this repository, between
 * two commits that changed three Admin source files:
 *
 *     $ git diff --name-only A B -- <the entry as written>
 *     (no output)
 *     $ git diff --name-only A B -- <the entry with glob magic>
 *     apps/admin/src/locales/en.ts
 *
 * A commit that changed nothing but Admin's locale files was therefore
 * reported as EQUIVALENT, and a deployment would have kept images built from
 * the old bytes. The import closure covered some of it by accident — the
 * changed files happened to be reachable from a config — which is why the bug
 * survived: it looked like the closure was doing its job.
 */
export function changedBuildInputs({ root, from, to }) {
  let names
  try {
    names = git(root, ['diff', '--name-only', from, to, '--', ...pathspecs(BUILD_INPUT_PATHS)])
  } catch (error) {
    return {
      state: 'UNKNOWN',
      why: `git could not compare ${String(from).slice(0, 12)} with ${String(to).slice(0, 12)}: ${String(error?.stderr ?? error?.message ?? error).trim().slice(0, 200)}`,
    }
  }

  const changed = names === '' ? [] : names.split('\n').filter(Boolean)

  /*
   * A commit outside `apps/` can still be a build input when a config imports
   * it. The closure is taken at the *tree* being read, which is the right side:
   * a script that became a build input in `to` is a build input for `to`.
   */
  const { closure } = buildInputs(root)
  let outside = []
  try {
    outside = git(root, ['diff', '--name-only', from, to]).split('\n').filter(Boolean)
  } catch {
    return { state: 'COMPARED', changed }
  }
  for (const file of outside) {
    if (changed.includes(file)) continue
    if (closure.has(file)) changed.push(file)
  }

  return { state: 'COMPARED', changed: changed.sort() }
}

/**
 * The three identities a delivery has, kept apart.
 *
 * The brief names them explicitly because they are easy to conflate and the
 * conflation is invisible: a commit hash looks like a commit hash. The product
 * source commit is what the images contain; the tooling commit is what the
 * scripts that produced them were; the evidence run identity is which
 * invocation wrote the reports. Only the first can decide whether a screenshot
 * is about this product.
 */
export function deliveryIdentities({ root, productSourceCommit, toolingCommit, evidenceRunId }) {
  return {
    productSourceCommit,
    deliveryToolingCommit: toolingCommit,
    evidenceRunIdentity: evidenceRunId,
    equivalence: sourceVerdict({ root, recorded: productSourceCommit, tree: toolingCommit }),
  }
}
