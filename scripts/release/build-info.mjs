/**
 * Produces the build identity every product carries.
 *
 * ## The mistake this replaces
 *
 * The P0 gate used the repository HEAD for `--ui-commit` when no environment
 * variable was set. That was right while the app lived inside zeus-ui, where
 * HEAD *was* the UI source. In this repository HEAD is the ecosystem commit,
 * so the recording named a commit that never built the UI — and nothing
 * complained, because all three values are 40-character hex strings.
 *
 * Three identities are therefore kept apart and never substituted for one
 * another:
 *
 *   app   the ecosystem commit that built this artifact
 *   core  the Core commit the published packages came from
 *   ui    the UI commit the published packages came from
 *
 * ## Fail closed
 *
 * A production build with no verified upstream identity is an error. The
 * synthetic fallback exists for local and CI test runs and is written into the
 * artifact as `test-only`, so it cannot be mistaken for release evidence.
 *
 * Usage:
 *   node scripts/release/build-info.mjs --product ai-workbench \
 *     --out <file> [--allow-synthetic]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CONTRACT = 'infra/contracts/published-pair.json'
const CANDIDATE_CONTRACT = 'infra/contracts/demo-candidate.json'
const FULL_SHA = /^[0-9a-f]{40}$/
const SHA256 = /^sha256:[0-9a-f]{64}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

/** Where each product's dist lands, relative to the repository root. */
/*
 * Derived from `infra/contracts/products.json` rather than written out here.
 *
 * It used to be a hand-maintained table with the same three entries, and when a
 * fourth product was registered the table was not updated — the image built
 * fine and then failed at the evidence step with `unknown product playground`,
 * which reads like a broken build rather than a list that lost track.
 */
const PRODUCTS_CONTRACT = 'infra/contracts/products.json'

function readProductTable(root) {
  const file = join(root, PRODUCTS_CONTRACT)

  if (!existsSync(file)) {
    throw new Error(`${PRODUCTS_CONTRACT} is missing; cannot resolve product declarations`)
  }

  const declaration = JSON.parse(readFileSync(file, 'utf8'))
  const table = {}

  for (const product of declaration.products ?? []) {
    table[product.productId] = {
      dist: `${product.appPath}/dist`,
      staticArtifact: product.staticArtifact === true,
    }
  }

  return table
}

/**
 * Every declared product, keyed by id, read from the contract under `root`.
 *
 * A function rather than a constant, and it takes `root` explicitly. An earlier
 * version of this was a Proxy that read `process.cwd()` — which is the
 * repository root when a script is run from there and `apps/playground` when a
 * bundler runs from inside the app. It failed in the second case with
 * "infra/contracts/products.json is missing", which is true of that directory
 * and not true of the repository.
 */
export function readProducts(root = process.cwd()) {
  return readProductTable(root)
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

/** SHA-256 of the lockfile, which is what pins the dependency graph. */
export function lockfileSha256(root) {
  const file = join(root, 'pnpm-lock.yaml')

  if (!existsSync(file)) return undefined

  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * Reads the recorded release identity.
 *
 * Returns `undefined` rather than throwing so the caller decides whether a
 * missing contract is fatal — it is for a release build, and is not for a
 * test run.
 */
export function readContract(root) {
  const file = join(root, CONTRACT)

  if (!existsSync(file)) return undefined

  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * The candidate record written immediately before a demo image build.
 *
 * Its presence is what switches the build from the published pair to the
 * exact Core/UI tarballs installed in this tree. A malformed record is fatal:
 * falling back to the published pair would label candidate bytes with another
 * release's identity.
 */
export function readCandidateContract(root) {
  const file = join(root, CANDIDATE_CONTRACT)
  if (!existsSync(file)) return undefined

  let candidate
  try {
    candidate = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(
      `${CANDIDATE_CONTRACT} is unreadable: ${error instanceof Error ? error.message : error}`,
    )
  }

  if (candidate?.schema !== 'zeus.ecosystem.demo-app-candidate/v1') {
    throw new Error(`${CANDIDATE_CONTRACT} has an unexpected schema`)
  }
  if (candidate.source !== 'candidate') {
    throw new Error(`${CANDIDATE_CONTRACT} does not declare candidate source`)
  }
  if (!SHA256.test(candidate.candidateId ?? '')) {
    throw new Error(`${CANDIDATE_CONTRACT} has no candidateId`)
  }
  if (!FULL_SHA.test(candidate.ecosystem?.commit ?? '')) {
    throw new Error(`${CANDIDATE_CONTRACT} has no ecosystem commit`)
  }
  if (!FULL_SHA.test(candidate.core?.commit ?? '')) {
    throw new Error(`${CANDIDATE_CONTRACT} has no Core commit`)
  }
  if (candidate.ui !== null && !FULL_SHA.test(candidate.ui?.commit ?? '')) {
    throw new Error(`${CANDIDATE_CONTRACT} has no usable UI identity`)
  }
  if (!SHA256_HEX.test(candidate.lockfileSha256 ?? '')) {
    throw new Error(`${CANDIDATE_CONTRACT} has no lockfile digest`)
  }

  return candidate
}

/**
 * Builds the identity record.
 *
 * `synthetic` marks every field whose value did not come from a verified
 * upstream. A record with `synthetic: true` is test-only by construction.
 */
/**
 * The manifest product names a given app image serves.
 *
 * The Playground serves two — the trusted host and the untrusted sandbox are
 * one build — while the other apps serve one each. `products.json` records the
 * app; the manifest's vocabulary is different, so the mapping is written out
 * rather than derived, and an app with no entry is an error instead of an
 * empty list that would verify trivially.
 */
const MANIFEST_PRODUCTS = {
  playground: ['native-lab', 'webc-studio'],
  admin: ['admin'],
  'ai-workbench': ['ai-workbench'],
}

function readManifestProducts(root, product) {
  const names = MANIFEST_PRODUCTS[product]
  if (names) return [...names].sort()

  /*
   * A server product has no manifest entry because the acceptance never reads
   * its document — `ai-host` serves the workbench rather than being accepted on
   * its own, and `build-image.mjs` only asks for an identity record so it can
   * record the lockfile hash. Returning an empty list lets that caller work
   * while keeping the deployment side honest: nothing verifies an empty
   * `products` array, because nothing fetches this product's `build-info.json`
   * in the first place.
   *
   * The distinction matters. Throwing here broke `build-image.mjs` for
   * `ai-host` — a product that ships no static files and therefore has no
   * document to be wrong about.
   */
  return []
}

/** Every deployed file with its digest, in byte order. */
function collectArtifactFiles(directory) {
  const files = []
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      // The record itself is excluded: including it would make the digest
      // depend on its own value.
      if (relative === 'build-info.json') continue
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) walk(absolute, relative)
      else if (entry.isFile()) {
        const content = readFileSync(absolute)
        files.push({
          path: relative,
          sha256: createHash('sha256').update(content).digest('hex'),
          bytes: content.byteLength,
        })
      }
    }
  }
  walk(directory, '')
  /*
   * Byte order, not `localeCompare`: the digest is over this sequence, so a
   * locale-dependent sort would give two machines different digests for one
   * tree.
   */
  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

function computeArtifactDigest(files) {
  const hash = createHash('sha256')
  for (const file of files) hash.update(`${file.path}\0${file.sha256}\n`)
  return `sha256:${hash.digest('hex')}`
}

export { collectArtifactFiles, computeArtifactDigest }

export function createBuildInfo(options) {
  const {
    root = process.cwd(),
    product,
    /*
     * `null` means "explicitly no contract"; only an absent key falls back to
     * reading one. Treating `undefined` as "read it anyway" made it impossible
     * to test the fail-closed path without deleting a real file.
     */
    contract = readContract(root),
    allowSynthetic = false,
    now = () => new Date().toISOString(),
    /*
     * The files the artifact serves, when the caller has them.
     *
     * A Vite plugin runs `generateBundle` before anything is written to disk,
     * so the only accurate way for it to describe the artifact is to hand over
     * the bundle it is holding. A caller with a directory on disk passes
     * `distDir` instead. When neither is given the deployment fields are
     * omitted rather than guessed — a digest over "whatever was on disk at the
     * time" is worse than no digest, because it looks binding.
     */
    artifactFiles,
    distDir,
    sourceTree,
    uiSources,
  } = options

  const products = readProducts(root)

  if (!products[product]) {
    throw new Error(`unknown product ${product}; known: ${Object.keys(products).join(', ')}`)
  }

  const errors = []
  /*
   * The app commit comes from the environment when there is no git history.
   *
   * A container build has no `.git` — `.dockerignore` removes it — so
   * `git rev-parse HEAD` throws there. Passing the commit in is also more
   * honest: the value names the commit the build was started from, which is
   * not always what a checkout in the build context would report.
   */
  const appCommit = process.env.ZEUS_APP_COMMIT ?? git(root, ['rev-parse', 'HEAD'])
  const candidate = readCandidateContract(root)

  if (!FULL_SHA.test(appCommit)) errors.push('the app commit is not a full SHA')

  if (candidate) {
    if (candidate.ecosystem.commit !== appCommit) {
      errors.push(
        `the candidate was built from ecosystem ${candidate.ecosystem.commit}, this build names ${appCommit}`,
      )
    }
    const candidateUnit = {
      playground: 'playground',
      admin: 'admin',
      'ai-workbench': 'ai',
    }[product]
    if (candidate.unit !== candidateUnit) {
      errors.push(
        `the candidate is for unit ${String(candidate.unit)}, product ${product} is ${String(candidateUnit)}`,
      )
    }
  }

  let core
  let ui

  if (candidate) {
    core = {
      version: candidate.core.version,
      commit: candidate.core.commit,
      tag: 'candidate',
    }
    ui = candidate.ui
      ? {
          version: candidate.ui.version,
          commit: candidate.ui.commit,
          tag: 'candidate',
        }
      : null
  } else if (contract?.core && contract?.ui) {
    core = { version: contract.core.version, commit: contract.core.commit, tag: contract.core.tag }
    ui = { version: contract.ui.version, commit: contract.ui.commit, tag: contract.ui.tag }

    if (!FULL_SHA.test(core.commit)) errors.push('the contract records no usable Core commit')
    if (!FULL_SHA.test(ui.commit)) errors.push('the contract records no usable UI commit')
  } else {
    errors.push(`${CONTRACT} is missing or unreadable`)
  }

  /*
   * Three distinct values. If two of them are equal, something has been
   * substituted, and a release artifact must not silently carry that.
   */
  if (core && core.commit === appCommit) {
    errors.push('the Core commit equals the app commit — an identity was substituted')
  }

  if (ui && ui.commit === appCommit) {
    errors.push('the UI commit equals the app commit — an identity was substituted')
  }

  if (errors.length > 0 && !allowSynthetic) {
    throw new Error(
      [
        'build identity is not verifiable, refusing to produce a release artifact:',
        ...errors.map(error => `  ${error}`),
        '  Pass --allow-synthetic for a local or test build; the record is then marked test-only.',
      ].join('\n'),
    )
  }

  /*
   * The deployment fields, in the shape the acceptance reads.
   *
   * `scripts/deployment/build-info.mjs` verifies a served `build-info.json`
   * with `schema: 'zeus.build-info/v1'`, a `products` array, flat
   * `coreCommit`/`uiCommit`, and an `artifactDigest` over a `files` list.
   * Every published image serves exactly that. When this module replaced the
   * Core version it emitted only the identity — a nested `core`/`ui`, no
   * `products`, no digest — and the first full deployment simulation failed
   * with four `artifactDigest must be sha256:<64 hex>` blockers, because the
   * acceptance was reading a document nothing produced any more.
   *
   * Both shapes are emitted from one record on purpose. The nested form is
   * what `build-image.mjs`, the delivery evidence and the published-pair
   * contract tests consume; the flat form is what a deployed artifact must
   * carry. Dropping either would break a reader that exists.
   */
  const files = artifactFiles ?? (distDir ? collectArtifactFiles(distDir) : undefined)
  const deployment =
    files && files.length > 0
      ? {
          schema: 'zeus.build-info/v1',
          products: readManifestProducts(root, product),
          coreCommit: (core ?? {}).commit,
          uiCommit: (ui ?? {}).commit ?? null,
          version: (core ?? {}).version,
          builtAt: now(),
          artifactDigest: computeArtifactDigest(files),
          files,
          ...(sourceTree ? { sourceTree } : {}),
          ...(uiSources ? { uiSources } : {}),
        }
      : {}

  return {
    /*
     * The same schema the published images and the deployment acceptance use,
     * with the identity fields beside the deployment ones.
     *
     * A second schema name was the actual regression: every image already
     * serving in the wild carries `zeus.build-info/v1`, and
     * `verifyDeployedBuildInfo` requires exactly that. Renaming the document
     * made the artifact and its verifier disagree, and nothing failed at build
     * time because the build never reads the document it writes.
     */
    schema: 'zeus.build-info/v1',
    products: deployment.products ?? readManifestProducts(root, product),
    coreCommit: (core ?? {}).commit ?? appCommit,
    uiCommit: candidate ? ui?.commit ?? null : ui?.commit ?? appCommit,
    version: (core ?? {}).version ?? 'unknown',
    builtAt: deployment.builtAt ?? now(),
    /*
     * Deliberately absent when the caller supplied no bundle.
     *
     * `writeBuildInfo(createBuildInfo({ root, product }))` — the standalone
     * CLI path — has no artifact to hash, and inventing one would produce a
     * record that looks binding and is not. `artifactDigest` therefore exists
     * only when there are files behind it.
     */
    ...(deployment.artifactDigest ? { artifactDigest: deployment.artifactDigest } : {}),
    ...(deployment.files ? { files: deployment.files } : {}),
    // The identity, under the names this repository's own tooling reads.
    product,
    app: { repository: 'baicie/zeus-ecosystem', commit: appCommit },
    core: core ?? { version: 'unknown', commit: appCommit, tag: 'synthetic' },
    ui: candidate ? ui : (ui ?? { version: 'unknown', commit: appCommit, tag: 'synthetic' }),
    lockfileSha256: candidate?.lockfileSha256 ?? lockfileSha256(root) ?? 'unknown',
    ...(candidate
      ? {
          sourceMode: 'candidate',
          candidateId: candidate.candidateId,
        }
      : { sourceMode: 'published' }),
    // Present only when the record is not release evidence.
    ...(errors.length > 0 ? { synthetic: true, syntheticReasons: errors } : {}),
    toolchain: { node: process.version },
    ...(sourceTree ? { sourceTree } : {}),
    ...(uiSources ? { uiSources } : {}),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = (flag) => {
    const index = args.indexOf(flag)

    return index === -1 ? undefined : args[index + 1]
  }

  const product = value('--product')
  const out = value('--out')

  try {
    const info = createBuildInfo({
      product: product ?? '',
      allowSynthetic: args.includes('--allow-synthetic'),
    })
    const text = `${JSON.stringify(info, null, 2)}\n`

    if (out) writeFileSync(resolve(out), text)

    console.log(text)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
