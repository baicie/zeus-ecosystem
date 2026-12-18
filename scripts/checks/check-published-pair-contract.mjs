/**
 * Checks that the recorded release identity still matches reality.
 *
 * ## Why this file exists rather than a comment
 *
 * `infra/contracts/published-pair.json` names the Core and UI commits that the
 * apps are built against. A hand-written record drifts: someone bumps a
 * dependency, the manifest moves, and the contract keeps naming a commit that
 * no longer corresponds to anything. The recorded identity is only worth
 * something if something checks it.
 *
 * ## What "matches" means here
 *
 * Three separate facts, which the task explicitly keeps apart:
 *
 * 1. **Upstream identity** — the tag resolves to the recorded commit. Checked
 *    against GitHub, and annotated tags are peeled: `v0.2.0-rc.8` is annotated
 *    and its ref points at a tag object, not a commit, so a naive read of
 *    `ref.object.sha` yields a SHA that never built anything. A tag that could
 *    not be read (HTTP error) or could not be reached (network, timeout) is
 *    reported as unverified, never as an identity match or mismatch.
 * 2. **Consumer pinning** — every app manifest and the fixtures ask for exactly
 *    the recorded versions, from the registry, in every dependency field, with
 *    no duplicate declaration and no local override.
 * 3. **Compatibility** — the matrix records the contract pair with the
 *    contract's status. Several scopes may describe the same pair, but at
 *    least one row has to agree with the contract, and every row's version
 *    fields have to be exact versions.
 *
 * ## What it is not
 *
 * This is *not* an upstream release pairing attestation. It records what a
 * consumer measured. The Core RC/stable attestation lives in the Core
 * repository's tagged tree, and beta compatibility does not substitute for it.
 *
 * Usage:
 *   node scripts/checks/check-published-pair-contract.mjs [--offline]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CONTRACT = 'infra/contracts/published-pair.json'
const MATRIX = 'docs/compatibility-matrix.json'
const ROOT_MANIFEST = 'package.json'
const FULL_SHA = /^[0-9a-f]{40}$/
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const LOCAL_SPEC = /^(?:workspace|file|link|portal):|^(?:\.{1,2}\/|\/|~\/)/
const ZEUS_SCOPES = ['@zeus-js/', '@zeus-web/']
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]
const LIFECYCLE_LABELS = new Set(['historical', 'current', 'control', 'verified'])
const OVERRIDE_FIELDS = [
  ['overrides', manifest => manifest.overrides],
  ['resolutions', manifest => manifest.resolutions],
  ['pnpm.overrides', manifest => manifest.pnpm?.overrides],
]

/**
 * Every manifest in the repository that pins a Zeus dependency.
 *
 * A manifest found by `discoverDependentManifests` but absent here is reported:
 * an app carrying Zeus dependencies that nobody covers is how Playground was
 * missed until now.
 */
export const DEPENDENT_MANIFESTS = [
  'apps/ai-workbench/package.json',
  'apps/ai-host/package.json',
  'apps/admin/package.json',
  'apps/playground/package.json',
  'fixtures/published-consumer/native/package.json',
  'fixtures/published-consumer/web-components/package.json',
  'fixtures/published-consumer/react/package.json',
  'fixtures/published-consumer/vue/package.json',
  'fixtures/published-consumer/ai/package.json',
]

/**
 * Packages a manifest has to keep declaring.
 *
 * Playground is the only tree that exercises the browser compiler, so the
 * independent `@zeus-js/compiler-wasm` pin silently disappearing from its
 * manifest would leave the contract recording a version nothing consumes.
 */
const REQUIRED_PINS = {
  'apps/playground/package.json': ['@zeus-js/compiler-wasm'],
}

export const DEFAULT_TIMEOUT_MS = 15_000

export function readJson(root, file) {
  const path = join(root, file)

  if (!existsSync(path)) return undefined

  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function isZeusPackage(name) {
  return ZEUS_SCOPES.some(scope => name.startsWith(scope))
}

function expectedVersion(contract, name) {
  if (name.startsWith('@zeus-web/')) return contract.ui?.version
  if (name.startsWith('@zeus-js/')) {
    return contract.independent?.[name] ?? contract.core?.version
  }
  return undefined
}

/** Package names named by an override selector, including `a>b` chains. */
function selectorNames(selector) {
  return String(selector)
    .split('>')
    .map(part => part.trim().replace(/\(.*$/, ''))
    .map(part => {
      if (part.startsWith('@')) {
        const at = part.indexOf('@', 1)
        return at === -1 ? part : part.slice(0, at)
      }
      const at = part.indexOf('@')
      return at <= 0 ? part : part.slice(0, at)
    })
    .filter(Boolean)
}

function inspectOverrideMap(map, label, file, contract, errors, chain) {
  for (const [selector, value] of Object.entries(map)) {
    const names = selectorNames(selector).filter(isZeusPackage)
    const targets = [...chain, ...names]

    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      inspectOverrideMap(value, label, file, contract, errors, targets)
      continue
    }

    if (targets.length === 0) continue

    const target = targets[targets.length - 1]
    const spec = String(value)

    if (LOCAL_SPEC.test(spec)) {
      errors.push(
        `${file}: ${label} overrides ${target} with the local specifier ${spec} — a local override of a Zeus package is not allowed`,
      )
      continue
    }

    const expected = expectedVersion(contract, target)
    if (expected !== undefined && spec !== expected) {
      errors.push(`${file}: ${label} overrides ${target} to ${spec}, the contract records ${expected}`)
    }
  }
}

function checkOverrides(manifest, file, contract, errors) {
  for (const [label, read] of OVERRIDE_FIELDS) {
    const overrides = read(manifest)
    if (overrides === undefined) continue

    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      errors.push(`${file}: ${label} must be an object`)
      continue
    }

    inspectOverrideMap(overrides, label, file, contract, errors, [])
  }
}

/**
 * Checks one manifest and returns the Zeus packages it declares.
 *
 * The check is deliberately strict on the specifier itself rather than only
 * comparing to the recorded version: an exact version that happens to equal
 * the record is still wrong if it is written as a range or a local path.
 */
function checkManifest(file, manifest, contract, errors) {
  const declared = new Map()

  for (const field of DEPENDENCY_FIELDS) {
    const deps = manifest[field]
    if (deps === undefined) continue

    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
      errors.push(`${file}: ${field} must be an object`)
      continue
    }

    for (const [name, spec] of Object.entries(deps)) {
      if (!isZeusPackage(name)) continue

      const prior = declared.get(name)
      if (prior !== undefined) {
        errors.push(`${file}: ${name} is declared in both ${prior} and ${field}`)
      } else {
        declared.set(name, field)
      }

      const text = String(spec)
      const expected = expectedVersion(contract, name)

      if (typeof spec !== 'string' || LOCAL_SPEC.test(text)) {
        errors.push(`${file}: ${name} uses ${text}, a local specifier; only published versions are allowed`)
        continue
      }

      if (!EXACT_VERSION.test(text)) {
        errors.push(`${file}: ${name} is ${text}, a range or tag; an exact version is required`)
        continue
      }

      if (expected !== undefined && text !== expected) {
        errors.push(`${file}: ${name} is ${text}, the contract records ${expected}`)
      }
    }
  }

  for (const name of REQUIRED_PINS[file] ?? []) {
    if (!declared.has(name)) {
      errors.push(
        `${file}: does not declare ${name}; the contract records ${String(expectedVersion(contract, name))}`,
      )
    }
  }

  checkOverrides(manifest, file, contract, errors)

  return declared
}

/** Apps and fixtures that pin Zeus packages, whether or not they are listed. */
function discoverDependentManifests(root) {
  const found = []

  for (const directory of ['apps', 'fixtures/published-consumer']) {
    const base = join(root, directory)
    if (!existsSync(base)) continue

    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue

      const file = `${directory}/${entry.name}/package.json`
      const manifest = readJson(root, file)
      if (!manifest) continue

      const hasZeus = DEPENDENCY_FIELDS.some(field =>
        Object.keys(manifest[field] ?? {}).some(isZeusPackage),
      )

      if (hasZeus) found.push(file)
    }
  }

  return found
}

function checkRootOverrides(root, contract, errors) {
  const manifest = readJson(root, ROOT_MANIFEST)

  if (!manifest) {
    errors.push(`${ROOT_MANIFEST} is missing or is not valid JSON`)
    return
  }

  checkOverrides(manifest, ROOT_MANIFEST, contract, errors)
}

/**
 * The compatibility matrix.
 *
 * A pair may be recorded more than once when its scopes differ (`all`,
 * `playground`, …). What is not allowed is leaving the contract's pair at a
 * status the contract does not name, listing a non-exact version, or giving
 * the same pair and scope two conflicting verdicts.
 */
function checkMatrix(root, contract, errors) {
  const matrix = readJson(root, MATRIX)

  if (!matrix) {
    errors.push(`${MATRIX} is missing or is not valid JSON`)
    return
  }

  if (matrix.schema !== 'zeus.ecosystem.compatibility/v1') {
    errors.push(`${MATRIX}: unexpected schema ${String(matrix.schema)}`)
  }

  if (!Array.isArray(matrix.entries) || matrix.entries.length === 0) {
    errors.push(`${MATRIX}: entries must be a non-empty list`)
    return
  }

  const verdicts = new Map()

  matrix.entries.forEach((row, index) => {
    const label = `${MATRIX} entries[${index}]`

    if (!row || typeof row !== 'object') {
      errors.push(`${label} is not an object`)
      return
    }

    if (typeof row.core !== 'string' || !EXACT_VERSION.test(row.core)) {
      errors.push(`${label}: core version ${String(row.core)} is not an exact version`)
    }

    if (row.ui !== null && (typeof row.ui !== 'string' || !EXACT_VERSION.test(row.ui))) {
      errors.push(`${label}: ui version ${String(row.ui)} is not an exact version`)
    }

    if (row.lifecycle !== undefined && !LIFECYCLE_LABELS.has(row.lifecycle)) {
      errors.push(`${label}: unknown lifecycle ${String(row.lifecycle)}`)
    }

    const key = `${String(row.core)}|${String(row.ui)}|${JSON.stringify(row.scope ?? null)}`
    const previous = verdicts.get(key)

    if (previous !== undefined && previous !== row.status) {
      errors.push(
        `${label}: ${String(row.core)} + ${String(row.ui)} is recorded with status ${previous} and ${String(row.status)} under the same scope`,
      )
    } else {
      verdicts.set(key, row.status)
    }
  })

  const core = contract.core?.version
  const ui = contract.ui?.version
  const matching = matrix.entries.filter(row => row && row.core === core && row.ui === ui)

  if (matching.length === 0) {
    errors.push(`${MATRIX}: no entry records ${String(core)} + ${String(ui)}`)
    return
  }

  const wanted = contract.compatibility?.status
  if (!matching.some(row => row.status === wanted)) {
    errors.push(
      `${MATRIX}: entries for ${String(core)} + ${String(ui)} record ${matching
        .map(row => String(row.status))
        .join(', ')}, the contract records ${String(wanted)}`,
    )
  }
}

/**
 * The structural contract, with no network.
 *
 * Kept separate from the online check so a CI run without a token can still
 * catch the common drift — a bump in one manifest that nobody recorded.
 */
export function checkContractStructure(root) {
  const errors = []
  const contract = readJson(root, CONTRACT)

  if (!contract) return [`${CONTRACT} is missing or is not valid JSON`]

  if (contract.schema !== 'zeus.ecosystem.published-pair/v1') {
    errors.push(`${CONTRACT}: unexpected schema ${String(contract.schema)}`)
  }

  for (const side of ['core', 'ui']) {
    const entry = contract[side]

    if (!entry) {
      errors.push(`${CONTRACT}: no ${side} section`)
      continue
    }

    if (!EXACT_VERSION.test(String(entry.version))) {
      errors.push(`${CONTRACT}: ${side}.version is not an exact version`)
    }

    /*
     * The tag name has to encode the recorded version; otherwise the ref this
     * file names is evidence for some other release.
     */
    if (entry.tag !== `v${String(entry.version)}`) {
      errors.push(
        `${CONTRACT}: ${side}.tag ${String(entry.tag)} does not name ${String(entry.version)}`,
      )
    }

    /*
     * A tag object is a SHA too. Requiring the commit to be present and the
     * annotated flag to agree with whether a tag object was recorded stops the
     * two from being confused, which is the mistake peeling exists to prevent.
     */
    if (!FULL_SHA.test(String(entry.commit))) {
      errors.push(`${CONTRACT}: ${side}.commit is not a 40-character SHA`)
    }

    if (typeof entry.annotated !== 'boolean') {
      errors.push(`${CONTRACT}: ${side}.annotated must be true or false`)
    }

    if (entry.annotated === true && !FULL_SHA.test(String(entry.tagObject))) {
      errors.push(`${CONTRACT}: ${side} is annotated but records no tag object`)
    }

    if (entry.annotated === false && entry.tagObject !== null) {
      errors.push(`${CONTRACT}: ${side} is lightweight but records a tag object`)
    }

    if (entry.commit === entry.tagObject) {
      errors.push(
        `${CONTRACT}: ${side}.commit equals its tag object — the tag was not peeled`,
      )
    }
  }

  const independent = contract.independent ?? {}

  if (typeof independent !== 'object' || Array.isArray(independent)) {
    errors.push(`${CONTRACT}: independent must be an object`)
  } else {
    for (const [name, version] of Object.entries(independent)) {
      if (!EXACT_VERSION.test(String(version))) {
        errors.push(`${CONTRACT}: independent.${name} is not an exact version`)
      }
    }
  }

  if (typeof contract.compatibility?.status !== 'string') {
    errors.push(`${CONTRACT}: compatibility.status is not recorded`)
  }

  const pinned = new Set()

  /*
   * Every manifest must ask for exactly what the contract records. A range or
   * a different version is the drift this check exists for.
   */
  for (const file of DEPENDENT_MANIFESTS) {
    const manifest = readJson(root, file)

    if (!manifest) {
      errors.push(`${file} is missing or is not valid JSON`)
      continue
    }

    for (const name of checkManifest(file, manifest, contract, errors).keys()) {
      pinned.add(name)
    }
  }

  for (const file of discoverDependentManifests(root)) {
    if (!DEPENDENT_MANIFESTS.includes(file)) {
      errors.push(`${file} pins Zeus packages but is not listed in DEPENDENT_MANIFESTS`)
    }
  }

  if (typeof independent === 'object' && !Array.isArray(independent)) {
    for (const name of Object.keys(independent)) {
      if (!pinned.has(name)) {
        errors.push(
          `${CONTRACT}: independent package ${name} is not pinned by any covered manifest`,
        )
      }
    }
  }

  checkRootOverrides(root, contract, errors)
  checkMatrix(root, contract, errors)

  return errors
}

function isAbort(error) {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One GitHub read, classified rather than thrown.
 *
 * Failures are returned as outcomes so the caller can report a transport
 * problem as "not verified" instead of letting it look like an identity
 * mismatch (or worse, a pass). The timer races the request so a fetch that
 * ignores the abort signal still settles within the budget.
 */
async function fetchJson(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController()
  let timer

  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ kind: 'timeout' })
    }, timeoutMs)
  })

  const request = (async () => {
    try {
      const response = await fetchImpl(url, { headers, signal: controller.signal })

      if (!response.ok) return { kind: 'http', status: response.status }

      try {
        return { kind: 'ok', data: await response.json() }
      } catch (error) {
        if (controller.signal.aborted || isAbort(error)) return { kind: 'timeout' }
        return { kind: 'invalid', message: errorMessage(error) }
      }
    } catch (error) {
      if (controller.signal.aborted || isAbort(error)) return { kind: 'timeout' }
      return { kind: 'network', message: errorMessage(error) }
    }
  })()

  try {
    return await Promise.race([request, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

function reportReadFailure(side, entry, outcome) {
  if (outcome.kind === 'http') {
    return `${side}: ${entry.tag} could not be read (HTTP ${outcome.status}) — the tag was not verified`
  }

  return `${side}: ${entry.tag} could not be read (${outcome.message}) — the tag was not verified`
}

function reportUnverified(side, entry, reason) {
  return `${side}: ${entry.tag} could not be verified — ${reason}`
}

async function checkSide(side, entry, { errors, headers, fetchImpl, timeoutMs }) {
  if (!entry || typeof entry !== 'object') {
    errors.push(`${side}: no tag identity is recorded`)
    return
  }

  if (typeof entry.repository !== 'string' || entry.repository === '') {
    errors.push(`${side}: ${String(entry.tag)} records no repository`)
    return
  }

  if (typeof entry.version !== 'string' || !EXACT_VERSION.test(entry.version)) {
    errors.push(`${side}: ${String(entry.version)} is not an exact version`)
    return
  }

  if (entry.tag !== `v${entry.version}`) {
    errors.push(
      `${side}: ${String(entry.tag)} does not name the recorded version ${entry.version} — the tag was not checked`,
    )
    return
  }

  if (typeof entry.annotated !== 'boolean') {
    errors.push(`${side}: annotated must be true or false`)
    return
  }

  if (!FULL_SHA.test(String(entry.commit))) {
    errors.push(`${side}: recorded commit ${String(entry.commit)} is not a 40-character SHA`)
    return
  }

  if (entry.annotated && !FULL_SHA.test(String(entry.tagObject))) {
    errors.push(`${side}: annotated tag records no tag object SHA`)
    return
  }

  if (!entry.annotated && entry.tagObject !== null) {
    errors.push(`${side}: lightweight tag records tag object ${String(entry.tagObject)}`)
    return
  }

  const base = `https://api.github.com/repos/${entry.repository}`

  const ref = await fetchJson(
    fetchImpl,
    `${base}/git/ref/tags/${encodeURIComponent(entry.tag)}`,
    headers,
    timeoutMs,
  )

  if (ref.kind === 'http' || ref.kind === 'invalid') {
    errors.push(reportReadFailure(side, entry, ref))
    return
  }

  if (ref.kind === 'timeout') {
    errors.push(reportUnverified(side, entry, `the request timed out after ${timeoutMs} ms`))
    return
  }

  if (ref.kind === 'network') {
    errors.push(reportUnverified(side, entry, `network error: ${ref.message}`))
    return
  }

  const object = ref.data?.object
  const type = object?.type
  const sha = object?.sha

  if (type !== 'tag' && type !== 'commit') {
    errors.push(
      `${side}: ${entry.tag} resolves to a ref of type ${String(type)}, which is neither a tag nor a commit`,
    )
    return
  }

  if (!FULL_SHA.test(String(sha))) {
    errors.push(`${side}: ${entry.tag} resolves to ${String(sha)}, which is not a 40-character SHA`)
    return
  }

  if (type === 'tag') {
    if (!entry.annotated) {
      errors.push(
        `${side}: ${entry.tag} is an annotated tag on the remote, the contract records a lightweight tag`,
      )
      return
    }

    if (sha !== entry.tagObject) {
      errors.push(
        `${side}: ${entry.tag} tag object is ${sha}, the contract records ${entry.tagObject} — recorded tag identity does not match the remote`,
      )
    }

    const tagObject = await fetchJson(fetchImpl, `${base}/git/tags/${sha}`, headers, timeoutMs)

    if (tagObject.kind === 'http' || tagObject.kind === 'invalid') {
      errors.push(reportReadFailure(side, entry, tagObject))
      return
    }

    if (tagObject.kind === 'timeout') {
      errors.push(
        reportUnverified(side, entry, `the tag object request timed out after ${timeoutMs} ms`),
      )
      return
    }

    if (tagObject.kind === 'network') {
      errors.push(reportUnverified(side, entry, `network error: ${tagObject.message}`))
      return
    }

    const peeled = tagObject.data?.object

    if (peeled?.type !== 'commit') {
      errors.push(
        `${side}: ${entry.tag} tag object peels to type ${String(peeled?.type)}, not a commit`,
      )
      return
    }

    if (peeled.sha !== entry.commit) {
      errors.push(
        `${side}: ${entry.tag} resolves to ${String(peeled.sha)}, the contract records ${entry.commit}`,
      )
    }

    return
  }

  // The remote ref points straight at a commit: a lightweight tag.
  if (entry.annotated) {
    errors.push(
      `${side}: ${entry.tag} is lightweight on the remote (ref object type commit), the contract records an annotated tag`,
    )
    return
  }

  if (entry.tagObject !== null) {
    errors.push(
      `${side}: ${entry.tag} has no tag object on the remote, the contract records ${String(entry.tagObject)}`,
    )
  }

  if (sha !== entry.commit) {
    errors.push(
      `${side}: ${entry.tag} resolves to ${sha}, the contract records ${entry.commit}`,
    )
  }
}

/**
 * Confirms the tags still resolve to the recorded commits.
 *
 * Annotated tags are peeled with a second request, because the ref names the
 * tag object. Without that, a moved tag would silently pass. Transport
 * failures are reported as unverified and never treated as a match.
 */
export async function checkTagIdentity(contract, fetchImpl = fetch, options = {}) {
  const errors = []
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'zeus-ecosystem-pair-contract',
    ...(process.env.GITHUB_TOKEN
      ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
      : {}),
  }

  for (const side of ['core', 'ui']) {
    await checkSide(side, contract?.[side], { errors, headers, fetchImpl, timeoutMs })
  }

  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(process.cwd())
  const offline = process.argv.includes('--offline')
  const errors = checkContractStructure(root)
  const contract = readJson(root, CONTRACT)

  if (!offline && contract && errors.length === 0) {
    errors.push(...(await checkTagIdentity(contract)))
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(`error: ${error}`)
    process.exit(1)
  }

  console.log(
    `published pair contract holds: ${contract.core.version} + ${contract.ui.version}${offline ? ' (structure only)' : ', tags verified'}`,
  )
}
