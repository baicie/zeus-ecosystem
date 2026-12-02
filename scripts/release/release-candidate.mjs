/**
 * Aggregates the evidence that already exists into one Release Candidate.
 *
 * ## What this is not
 *
 * It is not a release. Nothing here tags, publishes, pushes or deploys. A
 * Release Candidate is a *claim that this tree, with these dependency
 * versions, has been exercised this far* — and the only honest way to make
 * that claim is to read what was actually produced and refuse to fill gaps.
 *
 * ## Why aggregation rather than a checklist
 *
 * The migration produced evidence in eight places: three rehearsal report
 * families, six per-app gate reports, delivery evidence per image, provenance
 * verification, CI conclusions, the visual baseline, and the compatibility
 * matrix. A reader asking "is this releasable" had to open all of them and
 * hold the answer in their head. That is how a stage gets marked complete
 * because the last three things someone looked at were green.
 *
 * ## The three verdicts
 *
 * - `READY` — every dimension this repository can answer answered `PASS`, at
 *   **this commit**.
 * - `INCOMPLETE` — some dimension has no evidence, or its evidence is stale.
 *   Not a failure: nobody has looked, or looked at a different tree.
 * - `BLOCKED` — some dimension answered `FAIL`, or is a dimension only a
 *   person or an authorization outside this repository can answer.
 *
 * `INCOMPLETE` and `BLOCKED` are different questions with different actions,
 * and collapsing them is how "we never checked" starts reading as "it's fine".
 *
 * ## What it refuses to do
 *
 * - Count evidence produced for a different commit as evidence for this one,
 *   unless the report records no commit at all (recorded as `UNSTAMPED` and
 *   counted as incomplete, because an unstamped report could be from anywhere).
 * - Treat a rehearsal whose candidate images are the baseline images as a
 *   cross-version rehearsal. That is the specific fake this project forbids.
 * - Mark `PRODUCTION_ACCEPTED`. No production deployment has happened.
 *
 * Usage:
 *   node scripts/release/release-candidate.mjs [--commit <sha>] [--out <file>]
 *   node scripts/release/release-candidate.mjs --offline   # skip network checks
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

import { withGateIdentity } from './gate-identity.mjs'
import { candidateIdentity } from './candidate-identity.mjs'
import { sourceVerdict } from './product-source.mjs'

export { candidateIdentity }
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { approvalApplies, readApproval } from './design-approval.mjs'
import { primaryConfig } from './registry-config.mjs'
import { readAcceptance, validateAcceptance } from './visual-acceptance.mjs'

const FULL_SHA = /^[0-9a-f]{40}$/

/**
 * Whether a configured registry host can only be a local rehearsal.
 *
 * A loopback registry is a real registry and a useful release rehearsal, but it
 * is not where a deployment pulls from. Letting its `PUSHED` report satisfy the
 * product candidate's `image-delivery` dimension is how an isolated test run
 * becomes a green delivery claim without any production address involved.
 */
function isLoopbackRegistryHost(host) {
  const bare = String(host ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '')
  return (
    bare === 'localhost' ||
    bare === 'host.docker.internal' ||
    bare === '0.0.0.0' ||
    bare === '::1' ||
    /^127\./.test(bare)
  )
}

/**
 * Why a publish report cannot speak for production delivery.
 *
 * The report is written by `publish-images.mjs`, whose target is whatever the
 * environment names. The candidate must compare that target with the configured
 * production primary, not just ask whether some registry accepted a push.
 */
export function productionDeliveryProblems(record, primary = primaryConfig()) {
  if (!primary || primary.invalid) {
    return [
      'no production primary registry is configured (ZEUS_PRIMARY_REGISTRY_HOST / ZEUS_PRIMARY_NAMESPACE)',
    ]
  }
  if (isLoopbackRegistryHost(primary.host)) {
    return [`the configured primary registry ${primary.host} is loopback, not a production delivery target`]
  }
  if (record?.schema !== 'zeus.ecosystem.image-delivery/v1') {
    return ['no image-delivery report']
  }
  if (record.conclusion !== 'PUSHED') {
    return [`the image-delivery report conclusion is ${JSON.stringify(record.conclusion)}`]
  }

  const named = record.registries?.primary
  if (!named?.configured) {
    return ['the image-delivery report does not name a configured primary registry']
  }
  if (named.host !== primary.host || named.namespace !== primary.namespace) {
    return [
      `the report targets ${String(named.host)}/${String(named.namespace)}, ` +
        `the production primary is ${primary.host}/${primary.namespace}`,
    ]
  }

  const prefix = `${primary.host}/${primary.namespace}/`
  for (const entry of record.products ?? []) {
    if (typeof entry?.reference !== 'string' || !entry.reference.startsWith(prefix)) {
      return [
        `${String(entry?.product)} is recorded against ${String(entry?.reference)}, ` +
          `not the production primary ${prefix}<product>`,
      ]
    }
  }

  return []
}

/** The dimensions a candidate is judged on, in the order a reader needs them. */
export const DIMENSIONS = [
  'published-pair',
  'contracts-in-sync',
  'build',
  'unit-tests',
  'browser-gates',
  'visual',
  'cross-version',
  'provenance',
  'image-delivery',
  'data-compatibility',
  'design-review',
  'production-authorization',
]

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

/**
 * Every JSON document under `temp/` that names one of these schemas.
 *
 * Reports accumulate: a rehearsal run writes a new file each time and the old
 * ones stay. The caller picks the newest *passing* one rather than the newest
 * one, because the newest may be a failed experiment whose point was the
 * failure — `rehearsal-faults` exists precisely to produce those.
 */
export function readReports(root, schema) {
  const base = join(root, 'temp/rehearsal')

  if (!existsSync(base)) return []

  return readdirSync(base)
    .filter(name => name.endsWith('.json'))
    .map(name => ({ file: join(base, name), ...(readJson(join(base, name)) ?? {}) }))
    .filter(report => report.schema === schema)
    .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
}

/** The newest report that says it passed. */
export function newestPassing(reports) {
  return reports.find(report => report.passed === true)
}

/**
 * Image IDs a rehearsal used for its baseline and its candidate.
 *
 * The two report families spell this differently and the difference is not
 * cosmetic — one records a list, the other a single image ID per side. Reading
 * only one spelling reports the other family as "a side recorded no images",
 * which reads like a broken rehearsal rather than a reader that assumed a
 * shape. Both are handled here so the caller does not have to know which
 * family produced the file.
 */
export function rehearsalImages(report) {
  const ids = side => {
    if (!side) return []

    if (Array.isArray(side.imageIds)) return side.imageIds.filter(id => typeof id === 'string')

    if (typeof side.imageId === 'string') return [side.imageId]

    return []
  }

  return { baseline: ids(report?.baseline), candidate: ids(report?.candidate) }
}

/**
 * Whether a rehearsal actually compared two different builds.
 *
 * A run whose candidate images equal its baseline images is the same image
 * twice. It is recorded, it can say `passed: true`, and it proves nothing
 * about upgrading — this is the fake cross-version test the project forbids by
 * name, so the aggregate refuses to count it.
 */
/**
 * Whether a rehearsal was a real cross-version test, or one image twice.
 *
 * ## Two independent things have to hold
 *
 * 1. **The images differ.** Same image on both sides is the same deployment
 *    run twice; it can pass every step and prove nothing about upgrading.
 * 2. **Data crossed the boundary.** A rehearsal that never wrote under one
 *    version and read under the other is a restart test. For Admin that is
 *    `upgrade.matched` plus a row the candidate created; for the AI unit it is
 *    a conversation the baseline wrote that the candidate read back.
 *
 * Checking only the first was the mistake in the first draft: it reported
 * `PASS` for a run whose only claim was "two different image IDs existed". The
 * second check is what the project's own prohibition is about — a rehearsal
 * that looks cross-version and never moves data.
 */
/**
 * Which rehearsal family produced a report, from its schema.
 *
 * Three families now: the admin SQLite rehearsal, the AI conversation
 * rehearsal, and the Playground's browser-storage rehearsal. They record the
 * data-crossing claim differently because the data lives differently, and a
 * reader that assumes one spelling reports the other two as broken.
 */
export function rehearsalFamily(report) {
  switch (report?.schema) {
    case 'zeus.ecosystem.cross-version-rehearsal/v1':
      return 'admin'
    case 'zeus.ecosystem.ai-rehearsal/v1':
      return 'ai'
    case 'zeus.playground-upgrade-rehearsal/v1':
    /*
     * v2 answers three separate questions instead of one boolean, and still
     * belongs to the Playground family. Refusing it here made the reader skip
     * every current report as "not a rehearsal at all".
     */
    case 'zeus.playground-upgrade-rehearsal/v2':
      return 'playground'
    default:
      return undefined
  }
}

/** Which deployment unit a rehearsal report is evidence for. */
export function rehearsalUnit(report) {
  const family = rehearsalFamily(report)
  if (family === 'admin' || family === 'ai') return report?.unit ?? family
  if (family === 'playground') return 'playground'
  return undefined
}

/**
 * The newest passing report for one unit, by that unit's own family.
 *
 * `newestPassing` over every report in `temp/` is how a Playground report could
 * be offered as Admin evidence: both are "the newest passing cross-version
 * run", and the schema is the only thing that says which product it proves
 * anything about. Selecting by unit first, family second, makes that
 * impossible.
 */
export function newestPassingForUnit(reports, unit) {
  return reports.find(
    report => rehearsalUnit(report) === unit && report.passed === true,
  )
}

export function isRealCrossVersion(report) {
  const family = rehearsalFamily(report)
  if (family === 'playground') return isRealPlaygroundCrossVersion(report)
  const { baseline, candidate } = rehearsalImages(report)

  if (baseline.length === 0 || candidate.length === 0) return { real: false, reason: 'a side recorded no images' }

  const overlap = candidate.filter(id => baseline.includes(id))

  if (overlap.length > 0) {
    return {
      real: false,
      reason: `${overlap.length} candidate image(s) are also baseline images — that is one build compared with itself`,
    }
  }

  /*
   * The data claim. Each family records it differently:
   *
   *   cross-version (admin)  `upgrade.matched` and `upgrade.createdUnderCandidateId`
   *   ai-rehearsal           `baseline.written` and a candidate step reading it
   */
  const adminCrossed = report?.upgrade?.matched === true && typeof report?.upgrade?.createdUnderCandidateId === 'string'

  const aiCrossed =
    report?.baseline?.written !== undefined &&
    Number(report?.baseline?.written?.bytes ?? 0) > 0

  if (!adminCrossed && !aiCrossed) {
    return {
      real: false,
      reason:
        'the images differ but no row or conversation was written under one version and read under the other — ' +
        'that is a restart, not an upgrade',
    }
  }

  /*
   * The backward direction, read from the rehearsal's own steps.
   *
   * `adminCrossed` proves a row written under the baseline survived into the
   * candidate. Whether a row written under the *candidate* can be read by the
   * baseline is a separate question and the one that decides whether a rollback
   * loses data: the admin rehearsal performs it as "the baseline reads the row
   * the candidate modified" and "the baseline starts again on the upgraded
   * database".
   *
   * Reported separately rather than folded into `real`, because a forward
   * success and a backward success mean different things about a rollback.
   */
  const step = name => (report?.steps ?? []).find(entry => entry.name === name)

  /*
   * The backward direction is asked in each family's own vocabulary.
   *
   * It used to be asked only in Admin's — "the baseline reads the row the
   * candidate modified" — so the AI unit's report, whose step is "the baseline
   * reads the conversation the candidate appended to", came out `backward:
   * false` no matter how the run went. That is not a conservative default; it
   * is a reader that cannot see the evidence it was handed, and it is why the
   * AI unit could never contribute to `data-compatibility`.
   *
   * Each family is listed with the steps that together mean "the previous
   * version read what the candidate wrote". Missing steps make the dimension
   * INCOMPLETE rather than PASS, so a report from an older runner that never
   * performed the check does not inherit a pass.
   */
  const backwards = {
    admin: [
      ['the baseline reads the row the candidate modified', 'the baseline starts again on the upgraded database'],
      'the baseline read the row the candidate modified, after a restart on the upgraded database',
    ],
    ai: [
      [
        'the baseline reads the conversation the candidate appended to',
        'the baseline reads the conversation the candidate created',
      ],
      'the baseline read both conversations the candidate wrote',
    ],
  }
  const [names, backwardReason] = backwards[family] ?? [[], '']
  const performed = names.length > 0 && names.every(name => step(name) !== undefined)
  const backward = performed && names.every(name => step(name).ok === true)

  return {
    real: true,
    backward,
    backwardPerformed: performed,
    reason: `${baseline.length} baseline image(s) against ${candidate.length} candidate image(s), with data read across the boundary`,
    ...(backward
      ? { backwardReason }
      : performed
        ? { backwardReason: `the previous version could not read what the candidate wrote: ${names.map(name => `${name} → ${step(name).ok ? 'ok' : 'failed'}`).join('; ')}` }
        : { backwardReason: 'this report has no backward-read step; it predates the check' }),
  }
}

/**
 * Whether a Playground rehearsal crossed a version boundary with data.
 *
 * The claim is different in kind from the other two. There is no row and no
 * conversation: the state is `indexedDB` + `localStorage` keyed by the host
 * origin, and what a rehearsal can prove is that the candidate *read a project
 * the baseline wrote* and that the write survived the round trip. `upgrade.matched`
 * does not exist in this family and looking for it would report every
 * Playground run as a restart.
 */
export function isRealPlaygroundCrossVersion(report) {
  const { baseline, candidate } = rehearsalImages(report)

  if (baseline.length === 0 || candidate.length === 0) {
    return { real: false, reason: 'a side recorded no images' }
  }
  if (candidate.some(id => baseline.includes(id))) {
    return { real: false, reason: 'the candidate is one of the baseline images — one build compared with itself' }
  }

  /*
   * Two generations of step names, both real.
   *
   * v1 said "the candidate reads the project the baseline wrote"; v2 says
   * "the candidate reads the same project **bytes**" and checks sha256 per
   * file instead of comparing path lists — a stronger assertion, renamed
   * because the name is now true. Reading only the old spelling would report
   * the stronger run as "the candidate did not read what the baseline wrote",
   * which is the opposite of what happened.
   */
  const step = (...names) =>
    (report?.steps ?? []).find(entry => names.includes(entry.name))
  const read = step(
    'the candidate reads the project the baseline wrote',
    'the candidate reads the same project bytes the baseline wrote',
  )
  const survived = step(
    'the project content survived the round trip byte for byte',
    'the rollback target reads the file the candidate edited',
  )
  const wrote = step(
    'the baseline persisted its project to IndexedDB',
  )

  /*
   * All three, and each must have run. A "read the project" step that compared
   * two empty lists says `ok: true` — the first version of the Playground
   * rehearsal did exactly that — so `ok` alone is not the claim. The baseline
   * writing something first is what makes the comparison non-vacuous.
   */
  if (!wrote?.ok) {
    return { real: false, reason: 'the baseline never persisted a project, so nothing crossed the boundary' }
  }
  if (!read?.ok) {
    return { real: false, reason: read?.detail ?? 'the candidate did not read what the baseline wrote' }
  }
  if (!survived?.ok) {
    return { real: false, reason: survived?.detail ?? 'the project content did not survive the round trip' }
  }

  /*
   * The backward direction for this family.
   *
   * The rollback phase restarts the baseline image on the storage the candidate
   * wrote — that is the same question as the other two families' backward
   * read, with the storage swapped. `survived` covers one of its two steps, so
   * the second is read by name here; a report that only has one of them has not
   * proved the rollback reads the candidate's *new* files, which is the case an
   * older binary silently fails.
   */
  const rollbackAdded = step('the rollback target reads the file the candidate added')
  const backwardPerformed = survived !== undefined && rollbackAdded !== undefined
  const backward = backwardPerformed && survived.ok === true && rollbackAdded.ok === true

  return {
    real: true,
    backward,
    backwardPerformed,
    reason: `browser storage read across the boundary: ${read.detail ?? 'project matched'}`,
    ...(backward
      ? { backwardReason: 'the rollback target read both files the candidate wrote' }
      : backwardPerformed
        ? { backwardReason: 'the rollback target could not read what the candidate wrote' }
        : { backwardReason: 'this report has no rollback-target read of the candidate\'s new file' }),
  }
}

/**
 * Whether a report's own identity matches this candidate.
 *
 * Reports record their commit under different names — `commit`, `sourceCommit`,
 * `coreCommit`, or nothing at all. A report with no commit is `UNSTAMPED`: it
 * may well be about this tree, but nothing says so, and "probably this one" is
 * how a stale pass becomes this candidate's evidence.
 */
export function reportMatchesCandidate(report, identity) {
  const reported =
    report?.sourceCommit ??
    report?.commit ??
    report?.ecosystemCommit ??
    report?.appCommit
  if (typeof reported !== 'string' || reported === '') return 'UNSTAMPED'
  return reported === identity.ecosystemCommit ? 'MATCHES' : 'STALE'
}

/**
 * Whether a report describes the commit under test.
 *
 * Reports that record no commit are `UNSTAMPED`: they may well be about this
 * tree, but nothing says so, and "probably this one" is not a stage.
 */
export function commitVerdict(reported, expected) {
  if (typeof reported !== 'string' || !FULL_SHA.test(reported)) return 'UNSTAMPED'
  if (reported === expected) return 'MATCHES'
  return 'STALE'
}

/**
 * `commitVerdict`, with the one distinction that keeps delivery possible.
 *
 * ## The loop this breaks
 *
 * Every evidence reader compared a report's commit to HEAD and called any
 * difference STALE. Fix a defect in a release script, commit it, and every
 * gate report — browser gates, rehearsals, unit tests — became stale, so the
 * fix required re-running all of them. The next fix invalidated those. A
 * delivery that needs twelve fixes never converges.
 *
 * ## What "equivalent" means
 *
 * A report from commit A read at commit B is equivalent when git shows no
 * change to any product build input between them — computed, not asserted, by
 * `product-source.mjs`, which walks each app's import closure because a vite
 * config really does import a release script.
 *
 * Equivalent is not stale-dressed-as-fresh: the answer carries both commits and
 * the empty diff that justifies it, so a reader can check the claim.
 */
export function reportVerdictAgainst({ root, report, expected }) {
  const reported =
    report?.sourceCommit ?? report?.commit ?? report?.ecosystemCommit ?? report?.appCommit
  const base = commitVerdict(reported, expected)
  if (base !== 'STALE') return { state: base, reported, expected }

  const equivalence = sourceVerdict({ root, recorded: reported, tree: expected })
  if (equivalence.state === 'EQUIVALENT') {
    return {
      state: 'EQUIVALENT',
      reported,
      expected,
      /* Empty by construction; carried so the claim is checkable. */
      changed: equivalence.changed,
    }
  }
  return { state: base, reported, expected, ...(equivalence.why ? { why: equivalence.why } : {}) }
}

/** The lockfile digest, or undefined when the repository has none. */
function readLockfileSha(root) {
  for (const name of ['pnpm-lock.yaml', 'package-lock.json']) {
    const file = join(root, name)
    if (existsSync(file)) {
      return createHash('sha256').update(readFileSync(file)).digest('hex')
    }
  }
  return undefined
}

/**
 * The image digests this candidate would deploy.
 *
 * Read from the delivery evidence each product's build writes, when it exists.
 * Absent evidence is an empty map, not an error: a candidate can be evaluated
 * before any image is built, and the identity simply covers fewer inputs.
 */
function readImageDigests(root) {
  const out = {}
  for (const product of ['playground', 'admin', 'ai-host', 'ai-workbench']) {
    const file = join(root, 'temp', 'deploy', 'local', `image-${product}.json`)
    const value = readJson(file)
    if (value?.imageId) out[product] = value.imageId
  }
  return out
}

/** sha256 of a buffer, in the `sha256:<hex>` form the approval records. */
function sha256OfFileString(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`
}

function dimension(name, verdict, detail, evidence = undefined) {
  return { name, verdict, detail, ...(evidence ? { evidence } : {}) }
}

/**
 * Counts what a gate actually asserted.
 *
 * ## Why this is per-shape rather than one rule
 *
 * The gates were written at different times and none of them shares a report
 * schema. Measured, they emit four shapes:
 *
 *   admin-browser    `results[]`, one entry per engine *and* scenario  → 14
 *   admin-permissions `results[]`, one entry per assertion             → 16
 *   admin-visual     `comparisons[]`, one per scenario                 → 8
 *   ai-workbench p0  `results[]`, each with a `checks[]`               → 72
 *   ai-workbench byok `results[]`, each with a `checks[]`              → 69
 *   csp / host       a flat `checks[]`                                 → 5 / 9
 *
 * A single rule (`results.length`) reported the 14-scenario browser run as
 * "14 checks, floor 42" and the 8-scenario visual run as 0 — both wrong, and
 * both wrong in the direction that looks like a missing gate. The count is
 * therefore whatever the document actually contains, read in that order.
 */
export function countChecks(report) {
  const results = Array.isArray(report?.results) ? report.results : []
  const comparisons = Array.isArray(report?.comparisons) ? report.comparisons : []
  const flatChecks = Array.isArray(report?.checks) ? report.checks : []

  if (results.some(entry => Array.isArray(entry?.checks))) {
    return results.reduce((total, entry) => total + (Array.isArray(entry.checks) ? entry.checks.length : 0), 0)
  }

  if (results.length > 0) return results.length
  if (comparisons.length > 0) return comparisons.length
  if (flatChecks.length > 0) return flatChecks.length

  return 0
}

/**
 * Reads a per-app gate report.
 *
 * The gates write into each app's own `temp/`, not into `temp/rehearsal`, and
 * they do not all share a schema. What they do share is a `passed` boolean and
 * a count of some kind, so the aggregate asks only for what every one provides.
 */
export function gateReport(root, relative, options = {}) {
  const file = join(root, relative)
  const report = readJson(file)

  if (!report) return { present: false, passed: false, count: 0, file }

  return {
    present: true,
    passed: report.passed === true,
    count: countChecks(report),
    file,
    startedAt: report.startedAt ?? report.createdAt,
    commit: options.commitField ? report[options.commitField] : undefined,
  }
}

/**
 * The gate reports a candidate depends on.
 *
 * ## The floors are per-report, not per-engine
 *
 * `admin-browser` writes one result per engine *and* scenario, so a
 * three-engine run produces 42. A local run with `ZEUS_ADMIN_BROWSERS=chromium`
 * produces 14, and both are genuine — the engine set is an environment choice,
 * recorded in the report's `engines` field. Pinning the floor at 42 would fail
 * every local aggregate for a reason that is a machine's browser inventory.
 *
 * What the floor does guard is the thing that actually regresses: a gate that
 * stops asserting. Fourteen scenarios is the chromium floor; CI's three-engine
 * run is checked by `assert-gate-baseline.mjs`, which counts engines, and that
 * is the check that owns the three-engine claim. One check owning one claim.
 */
/**
 * The Playground's gates, which do not share the `passed` + count shape.
 *
 * Every other gate report answers one boolean. The Playground writes three
 * different documents, and the most important one — the cross-version
 * rehearsal — answers **three** questions that must not be collapsed:
 *
 *   IMAGE_ROLLBACK     can the image go back to the previous version at all
 *   STORAGE_ROLLBACK   do the user's projects and settings survive the trip
 *   COMPILER_ROLLBACK  does the inherited project still build and run
 *
 * A run can preserve every byte and still fail to execute it — that is what a
 * permissive engine flag against an old image produces — so a single `passed`
 * would report a failed upgrade as a successful one. `playgroundGateVerdicts`
 * returns them separately and the dimension requires all three.
 */
export const PLAYGROUND_GATES = [
  {
    name: 'playground image acceptance',
    path: 'apps/playground/temp/playground-image/report.json',
    verdict: report => report.decision === 'PASSED',
    count: report => (Array.isArray(report.checks) ? report.checks.length : 0),
    floor: 12,
  },
  {
    name: 'playground performance',
    path: 'apps/playground/temp/playground-performance/report.json',
    verdict: report => report.passed === true,
    count: report => Object.keys(report.budgets ?? {}).length,
    floor: 6,
  },
  {
    name: 'playground sandbox CSP',
    path: 'apps/playground/temp/playground-sandbox-csp/report.json',
    verdict: report =>
      Array.isArray(report.checks) && report.checks.every(check => check.passed === true),
    count: report => (Array.isArray(report.checks) ? report.checks.length : 0),
    floor: 1,
  },
  {
    /*
     * `verdict`, not `passed`.
     *
     * The visual report records a `verdict` and a per-scenario `status`; it has
     * no `passed` field, and a reader that looks for one finds `undefined` and
     * reports a passing gate as a failure. Worse in the other direction: a
     * `Boolean(undefined)` check written carelessly would call everything
     * broken. The schema is read here as it is written.
     */
    name: 'playground visual',
    path: 'apps/playground/temp/playground-visual/report.json',
    verdict: report => report.verdict === 'MATCH',
    count: report => (Array.isArray(report.comparisons) ? report.comparisons.length : 0),
    floor: 6,
  },
]

/**
 * The three cross-version verdicts, read apart.
 *
 * Returns `undefined` when there is no report at all — which the caller must
 * treat as "nobody looked", not as "it passed".
 */
export function playgroundUpgradeVerdicts(root) {
  const report = readJson(join(root, 'apps/playground/temp/playground-upgrade/report.json'))
  if (!report || report.schema !== 'zeus.playground-upgrade-rehearsal/v2') return undefined
  const gates = report.gates ?? {}
  const verdict = name => ({
    passed: gates[name]?.passed === true,
    steps: Number.isFinite(gates[name]?.steps) ? gates[name].steps : 0,
    failed: Array.isArray(gates[name]?.failed) ? gates[name].failed : [],
  })
  return {
    IMAGE_ROLLBACK: verdict('IMAGE_ROLLBACK'),
    STORAGE_ROLLBACK: verdict('STORAGE_ROLLBACK'),
    COMPILER_ROLLBACK: verdict('COMPILER_ROLLBACK'),
  }
}

export const GATES = [
  { name: 'admin browser acceptance', path: 'apps/admin/temp/admin-browser/report.json', floor: 14 },
  { name: 'admin permissions', path: 'apps/admin/temp/admin-permissions/report.json', floor: 16 },
  { name: 'admin visual parity', path: 'apps/admin/temp/admin-visual/report.json', floor: 8 },
  { name: 'ai-workbench P0', path: 'apps/ai-workbench/temp/ai-workbench-p0/report.json', floor: 72 },
  { name: 'ai-workbench BYOK', path: 'apps/ai-workbench/temp/ai-workbench-byok/report.json', floor: 69 },
  { name: 'ai-workbench CSP', path: 'apps/ai-workbench/temp/ai-workbench-csp/report.json', floor: 5 },
  { name: 'ai-host protocol', path: 'apps/ai-host/temp/ai-host-protocol/report.json', floor: 9 },
]

/**
 * Builds the candidate document.
 *
 * Pure over the tree: it reads files and asks git, and the only network call
 * is provenance verification, which `--offline` skips.
 */
export function buildCandidate(root, options = {}) {
  const commit = options.commit
    ?? process.env.ZEUS_APP_COMMIT
    ?? git(root, ['rev-parse', 'HEAD'])

  /*
   * A working tree that git cannot read is not a dirty one.
   *
   * `buildCandidate` is documented as pure over the tree, and it takes
   * `--commit` precisely so it can be pointed at a checkout without asking
   * git for HEAD. Asking git about the working tree anyway made it throw
   * inside a temp directory — which is how a caller that supplied everything
   * it needed still could not run it. Where git is unavailable the answer is
   * "unknown", reported as such rather than as clean.
   */
  const dirty = (() => {
    try {
      return git(root, ['status', '--porcelain']).length > 0
    } catch {
      return undefined
    }
  })()
  const pair = readJson(join(root, 'infra/contracts/published-pair.json'))
  const products = readJson(join(root, 'infra/contracts/products.json'))
  const matrix = readJson(join(root, 'docs/compatibility-matrix.json'))
  const visualBaselines = readJson(join(root, 'apps/admin/visual-baselines/reference.json'))

  const dimensions = []

  /* ---- published pair ------------------------------------------------ */
  if (pair) {
    dimensions.push(
      dimension(
        'published-pair',
        'PASS',
        `Core ${pair.core.version} (${pair.core.commit.slice(0, 8)}) + UI ${pair.ui.version} (${pair.ui.commit.slice(0, 8)})`,
        'infra/contracts/published-pair.json',
      ),
    )
  } else {
    dimensions.push(dimension('published-pair', 'BLOCKED', 'no published-pair contract'))
  }

  /* ---- contracts in sync --------------------------------------------- */
  /*
   * The three-app test: every manifest names the versions the pair records.
   * A manifest that drifted is the failure `check:published-fixtures` exists
   * for, and a candidate built on one is a candidate of a different tree.
   */
  if (pair && products) {
    const drift = []

    for (const entry of products.products ?? []) {
      const manifest = readJson(join(root, entry.appPath, 'package.json'))

      if (!manifest) continue

      const deps = { ...manifest.dependencies, ...manifest.devDependencies }

      for (const [name, expected] of [
        ['@zeus-js/zeus', pair.core.version],
        ['@zeus-js/router', pair.core.version],
      ]) {
        if (deps[name] !== undefined && deps[name] !== expected) {
          drift.push(`${entry.productId}: ${name} is ${deps[name]}, the pair records ${expected}`)
        }
      }

      for (const [name, version] of Object.entries(deps)) {
        if (name.startsWith('@zeus-web/') && name !== '@zeus-web/registry' && version !== pair.ui.version) {
          drift.push(`${entry.productId}: ${name} is ${version}, the pair records ${pair.ui.version}`)
        }
      }
    }

    dimensions.push(
      drift.length === 0
        ? dimension('contracts-in-sync', 'PASS', `${products.products.length} manifest(s) agree with the pair`)
        : dimension('contracts-in-sync', 'BLOCKED', drift.join('; ')),
    )
  } else {
    dimensions.push(dimension('contracts-in-sync', 'BLOCKED', 'cannot compare manifests without both contracts'))
  }

  /* ---- build --------------------------------------------------------- */
  /*
   * `build` is answered by the images existing, not by a `dist/` being on
   * disk: `dist/` is gitignored and regenerated, and a stale one says nothing.
   * Delivery evidence is the record that a build actually happened.
   */
  const evidenceFiles = readdirSync(join(root, 'temp'), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.startsWith('delivery-evidence-'))
    .map(entry => join(root, 'temp', entry.name))

  const delivery = evidenceFiles
    .map(file => ({ file, ...(readJson(file) ?? {}) }))
    .filter(record => record.schema === 'zeus.ecosystem.delivery-evidence/v1')

  const expectedProducts = (products?.products ?? []).map(product => product.productId)
  const deliveredProducts = new Set(delivery.map(record => record.product))
  const missingProducts = expectedProducts.filter(product => !deliveredProducts.has(product))

  dimensions.push(
    missingProducts.length === 0
      ? dimension(
          'build',
          'PASS',
          `${delivery.length} delivery record(s) cover ${expectedProducts.length} product(s)`,
          delivery.map(record => record.product),
        )
      : dimension(
          'build',
          'INCOMPLETE',
          `no delivery evidence for ${missingProducts.join(', ')}; run scripts/release/build-image.mjs`,
        ),
  )

  /* ---- unit tests and browser gates ---------------------------------- */
  /*
   * Every gate report is checked against this candidate's commit.
   *
   * A report from another tree used to count: `gateReport` asked only for
   * `passed` and a count. A green run from last week would satisfy today's
   * candidate, which is the specific confusion this dimension is supposed to
   * prevent.
   */
  const identity = candidateIdentity({
    commit,
    lockfileSha256: readLockfileSha(root),
    pair,
    images: readImageDigests(root),
  })
  const gateResults = GATES.map(gate => {
    const report = gateReport(root, gate.path)
    return {
      gate,
      report,
      /*
       * `MATCHES`, `EQUIVALENT` and `STALE` are three different things.
       *
       * A report from a commit that changed no build input describes the same
       * product, and re-running the gate would produce the same result — so
       * `EQUIVALENT` counts as this candidate's evidence and says how it got
       * that way. Anything else stays `STALE`.
       */
      commitVerdict: report.present
        ? reportVerdictAgainst({ root, report: readJson(join(root, gate.path)), expected: identity.ecosystemCommit }).state
        : 'NO_REPORT',
    }
  })
  /*
   * The Playground gates do not share the `passed` + count shape, so they are
   * evaluated by their own predicates rather than forced through `gateReport`.
   * Forcing them would have meant inventing a `passed` field they do not
   * write, which is how a gate gets marked complete by a reader that could not
   * find anything to disagree with.
   */
  const playgroundResults = PLAYGROUND_GATES.map(gate => {
    const report = readJson(join(root, gate.path))
    return {
      name: gate.name,
      floor: gate.floor,
      present: Boolean(report),
      passed: report ? gate.verdict(report) : false,
      count: report ? gate.count(report) : 0,
      /*
       * Checked against the candidate like every other gate.
       *
       * These were hard-coded `NOT_CHECKED`, which meant a Playground report
       * from any commit counted. That is the same hole the commit filter closed
       * for the other seven and left open for these four.
       */
      commitVerdict: report
        ? reportVerdictAgainst({ root, report, expected: identity.ecosystemCommit }).state
        : 'NO_REPORT',
    }
  })
  const playgroundUpgrade = playgroundUpgradeVerdicts(root)

  /*
   * One shape for "what did not hold", from both families.
   *
   * `reason` is a sentence the reader can act on; the earlier version joined
   * three different failure kinds into one ternary chain, and each kind needed
   * a different next step.
   */
  const short = [
    ...gateResults.map(({ gate, report, commitVerdict: verdict }) => ({
      name: gate.name,
      floor: gate.floor,
      present: report.present,
      passed: report.passed,
      count: report.count,
      commitVerdict: verdict,
    })),
    ...playgroundResults,
  ].filter(
    entry =>
      !entry.present ||
      !entry.passed ||
      entry.count < entry.floor ||
      /*
       * Three ways a report can be about something other than this candidate.
       *
       * `STALE` names another commit. `UNSTAMPED` names none, so it could be
       * from anywhere — "probably this one" is how a stale pass becomes this
       * candidate's evidence. `NO_REPORT` is already covered by `!present`.
       */
      entry.commitVerdict === 'STALE' ||
      entry.commitVerdict === 'UNSTAMPED',
  )

  /*
   * The cross-version rehearsal is its own entry because it answers three
   * questions, and all three must hold.
   *
   * A run can preserve every byte and still fail to execute it — that is what
   * a permissive engine flag against an old image produces — so collapsing the
   * three into one boolean would report a broken upgrade as a good one.
   */
  const upgradeFailures = playgroundUpgrade
    ? Object.entries(playgroundUpgrade)
        .filter(([, verdict]) => !verdict.passed)
        .map(([name, verdict]) => ({
          name: `playground cross-version · ${name}`,
          floor: 1,
          present: true,
          passed: false,
          count: verdict.steps,
          detail: verdict.failed[0],
        }))
    : [
        {
          name: 'playground cross-version',
          floor: 1,
          present: false,
          passed: false,
          count: 0,
        },
      ]

  const missing = [...short, ...upgradeFailures]
  dimensions.push(
    missing.length === 0
      ? dimension(
          'browser-gates',
          'PASS',
          [...gateResults.map(entry => [entry.gate.name, entry.report.count]), ...playgroundResults.map(entry => [entry.name, entry.count])]
            .map(([name, count]) => `${name}: ${count}`)
            .join(', ') +
            (playgroundUpgrade
              ? `, playground cross-version: ${Object.values(playgroundUpgrade)
                  .reduce((total, verdict) => total + verdict.steps, 0)}`
              : ''),
        )
      : dimension(
          'browser-gates',
          'INCOMPLETE',
          missing
            .map(entry =>
              !entry.present
                ? `${entry.name}: no report`
                : entry.commitVerdict === 'STALE'
                  ? `${entry.name}: the report is from another commit that changed a build input`
                  : entry.commitVerdict === 'UNSTAMPED'
                    ? `${entry.name}: the report records no commit, so it cannot be shown to be this candidate's`

                  : !entry.passed
                    ? `${entry.name}: did not pass${entry.detail ? ` (${entry.detail})` : ''}`
                    : `${entry.name}: ${entry.count} checks, floor ${entry.floor}`,
            )
            .join('; '),
        ),
  )

  /*
   * Unit tests, from the strongest evidence available.
   *
   * `run-unit-tests.mjs` writes `temp/release/unit-tests.json` from a real run:
   * the counts and the exit code are the runner's, stamped with the commit and
   * lockfile it ran against. That is the record the evidence bundle consumes,
   * so it is also the right source here — a candidate aggregate that says
   * "no run recorded" while that file exists disagrees with the bundle built
   * from the same tree.
   *
   * The caller's declaration is the fallback for a tree where no run was
   * recorded, and it says so in the detail, because a claim is not a record.
   */
  const unitRecordFile = join(root, 'temp', 'release', 'unit-tests.json')
  const unitRecord = readJson(unitRecordFile)
  /*
   * `EQUIVALENT` counts here too: a unit run on a tree whose product build
   * inputs are unchanged describes this candidate's code, and re-running the
   * suite on an identical tree produces an identical result.
   */
  const unitRecordVerdict = unitRecord
    ? reportVerdictAgainst({ root, report: unitRecord, expected: identity.ecosystemCommit }).state
    : 'NO_REPORT'
  const unitRecordMatches = unitRecordVerdict === 'MATCHES' || unitRecordVerdict === 'EQUIVALENT'

  dimensions.push(
    unitRecord && unitRecordMatches
      ? dimension(
          'unit-tests',
          unitRecord.passed === true && unitRecord.failedCount === 0 ? 'PASS' : 'INCOMPLETE',
          `${unitRecord.passedCount ?? '?'}/${unitRecord.total ?? '?'} from the runner, exit ${unitRecord.exitCode} (${unitRecord.command ?? 'command not recorded'})`,
          [relative(root, unitRecordFile)],
        )
      : options.unitTestsPassed === true
        ? dimension('unit-tests', 'PASS', options.unitTestsDetail ?? 'reported by the caller, not a machine record')
        : dimension(
            'unit-tests',
            'INCOMPLETE',
            unitRecord
              ? `the run recorded in temp/release/unit-tests.json is from ${String(unitRecord.sourceCommit ?? 'an unknown tree').slice(0, 12)}, not this candidate`
              : 'no run recorded; run node scripts/release/run-unit-tests.mjs, or pass --unit-tests-passed for a caller claim',
          ),
  )

  /* ---- visual -------------------------------------------------------- */
  /*
   * The pixel half of the visual dimension, from whichever gate measured it.
   *
   * This used to read `apps/admin/temp/admin-visual/report.json` alone, and
   * that report compares this tree against a published image that renders
   * Chinese whatever the harness sets — so its pixel half is `NOT_RUN` for
   * eight of eight scenarios, by design, and this dimension could never read
   * anything but INCOMPLETE. It also read `visualBaselines.approvalStatus`,
   * which no automated path ever sets.
   *
   * The acceptance is the authority now. It reports, per product, how many
   * scenarios it measured and how much the picture moved; the migration gate's
   * structural half is still what answers "did the layout survive the move",
   * and it is read by `design-review`'s evidence rather than here.
   */
  const acceptanceForVisual = readAcceptance(root)
  if (!acceptanceForVisual) {
    dimensions.push(
      dimension('visual', 'INCOMPLETE', 'no automated visual acceptance; run node scripts/release/visual-acceptance.mjs'),
    )
  } else {
    const measured = acceptanceForVisual.products.reduce((total, product) => total + (product.pixelMeasured ?? 0), 0)
    const scenarios = acceptanceForVisual.products.reduce((total, product) => total + (product.scenarios ?? 0), 0)
    const failing = acceptanceForVisual.products.filter(product => product.pixelVerdict === 'FAIL')
    const unmeasured = acceptanceForVisual.products.filter(product => product.pixelVerdict !== 'PASS')

    dimensions.push(
      dimension(
        'visual',
        failing.length > 0 ? 'BLOCKED' : unmeasured.length > 0 ? 'INCOMPLETE' : 'PASS',
        `${measured}/${scenarios} scenario(s) compared pixels across ${acceptanceForVisual.products.length} product(s)` +
          (failing.length > 0
            ? `; ${failing.map(product => product.productId).join(', ')} moved`
            : unmeasured.length > 0
              ? `; ${unmeasured.map(product => `${product.productId} ${product.pixelVerdict}`).join(', ')}`
              : ''),
      ),
    )
  }

  /* ---- design review ------------------------------------------------- */
  /*
   * One candidate-level record, not three per-product strings.
   *
   * `visualBaselines.approvalStatus` was the Admin baseline's own field, so an
   * approval of Admin's screenshots — from whenever it was written — decided
   * the dimension for all three products. The record read here is bound to the
   * candidate and to the digest of the report it was made against; a re-run on
   * a moved tree changes both, and the old approval stops applying.
   */
  const approval = readApproval(root)
  const visualReportFile = join(root, 'apps/playground/temp/playground-visual/report.json')
  const visualReportSha256 = existsSync(visualReportFile) ? sha256OfFileString(readFileSync(visualReportFile)) : undefined
  const approvalVerdict = visualReportSha256
    ? approvalApplies({ approval, candidateId: identity.candidateId, visualReportSha256 })
    : { applies: false, reason: 'no visual report to approve' }

  /*
   * Two policies, and which one applies is the maintainer's decision, recorded.
   *
   * The manual path is what this dimension always did: a person's record, bound
   * to the candidate and to the report bytes it was made against. The automated
   * path reads the measurement instead, and the difference that matters is that
   * its PASS is *derived* — a document whose products read INCOMPLETE cannot
   * claim PASS, because `validateAcceptance` refuses it.
   *
   * `manual` is chosen when an approval record exists and no acceptance does;
   * otherwise the automated record is the one to read. Nothing here silently
   * falls back from one to the other: a tree with both is read as automated and
   * says so, so a stale approval cannot outvote a measured acceptance.
   */
  const acceptance = readAcceptance(root)
  const visualPolicy = acceptance ? 'automated' : approval ? 'manual' : 'automated'

  if (visualPolicy === 'automated') {
    const acceptanceProblems = acceptance
      ? validateAcceptance(acceptance, { candidateId: identity.candidateId })
      : ['there is no automated visual acceptance; run node scripts/release/visual-acceptance.mjs --write']

    const failing = (acceptance?.products ?? []).filter(product => product.verdict === 'FAIL')
    const incomplete = (acceptance?.products ?? []).filter(product => product.verdict === 'INCOMPLETE')

    dimensions.push(
      acceptanceProblems.length > 0
        ? dimension(
            'design-review',
            acceptance?.verdict === 'FAIL' || failing.length > 0 ? 'BLOCKED' : 'INCOMPLETE',
            acceptanceProblems.join('; '),
          )
        : dimension(
            'design-review',
            'PASS',
            `${acceptance.products.length} product(s) measured: ` +
              acceptance.products
                .map(product => `${product.productId} ${product.structuralVerdict}/${product.pixelVerdict}/${product.interactionVerdict}`)
                .join(', ') +
              (incomplete.length > 0 ? ` (${incomplete.length} incomplete)` : '') +
              ` — policy automated, ${acceptance.visualReportSha256.slice(0, 19)}…`,
          ),
    )
  } else {
    const rejected = (approval?.products ?? []).filter(product => product.decision === 'REJECTED')
    dimensions.push(
      rejected.length > 0
        ? dimension(
            'design-review',
            'BLOCKED',
            `${rejected.map(product => product.productId).join(', ')} rejected by ${approval.approvedBy}`,
          )
        : approvalVerdict.applies
          ? dimension(
              'design-review',
              'PASS',
              `approved by ${approval.approvedBy} at ${approval.approvedAt} (${approval.decisionReference})`,
            )
          : dimension(
              'design-review',
              'BLOCKED',
              `only a person can approve a visual difference; ${approvalVerdict.reason}`,
            ),
    )
  }

  /* ---- cross-version ------------------------------------------------- */
  /*
   * One verdict per deployment unit, from that unit's own evidence.
   *
   * This used to be two hardcoded names — `admin` and `ai` — and a single
   * `newestPassing` over every report in `temp/`. Both halves were wrong once a
   * third unit existed:
   *
   *   * a unit missing from the code could not be reported as missing, so the
   *     Playground's rehearsal was invisible to the release decision;
   *   * `newestPassing` returns the newest passing report of *any* family, so a
   *     Playground run could be offered as the Admin evidence. The schema is
   *     the only thing that says which product a report proves anything about,
   *     and nothing was reading it.
   *
   * The unit list now comes from `infra/contracts/products.json`, and evidence
   * is selected by unit first. A unit with no passing rehearsal reports
   * INCOMPLETE by name rather than being skipped.
   */
  const unitNames = Object.keys(products?.deploymentUnits ?? {}).sort()

  /*
   * The persistence kind each unit declares, from the product that defines it.
   *
   * A release gate that demands a SQLite row of every unit cannot be satisfied
   * by the Playground, which has no server state at all, and one that accepts
   * "some state existed" for every unit would accept a database for a product
   * that has none. The contract already says which is which — `server-database`
   * for Admin and AI, `browser-storage` for the Playground — so the dimension
   * below reads it instead of inventing a rule.
   */
  const persistenceOf = unit => {
    const productIds = products?.deploymentUnits?.[unit]?.products ?? []
    const kinds = productIds
      .map(productId => (products?.products ?? []).find(entry => entry.productId === productId))
      .map(product => product?.persistence?.kind)
      .filter(kind => typeof kind === 'string')
    /*
     * Several products, several kinds.
     *
     * Taking `products[0]` was wrong for the AI unit, whose two products are
     * listed with the workbench first: it declared `browser-storage` while the
     * conversation data — the only durable record — lives in `ai-host`'s
     * SQLite. A rehearsal that read a conversation across the boundary then
     * failed a check that said "ai declares browser-storage".
     *
     * A unit's evidence is only wrong if it matches *none* of its products'
     * kinds, and the check below says which kind it matched.
     */
    return kinds.length > 0 ? kinds : ['unknown']
  }
  const unitVerdicts = unitNames.map(unit => {
    const family = unit === 'admin' ? 'cross-version' : unit === 'ai' ? 'ai-rehearsal' : 'playground-upgrade'
    const schema =
      family === 'cross-version'
        ? 'zeus.ecosystem.cross-version-rehearsal/v1'
        : family === 'ai-rehearsal'
          ? 'zeus.ecosystem.ai-rehearsal/v1'
          : 'zeus.playground-upgrade-rehearsal/v1'
    /*
     * The Playground rehearsal writes v2 with a v1-shaped view inside it, and
     * keeps a copy under `temp/rehearsal/` so this reader finds it. Accepting
     * both schema names here means a report picked up from either location is
     * recognised; `rehearsalFamily` still decides which unit it proves.
     */
    const reports = readReports(root, schema)
      .concat(family === 'playground-upgrade' ? readReports(root, 'zeus.playground-upgrade-rehearsal/v2') : [])
    /*
     * The newest passing rehearsal *for this candidate*, or nothing.
     *
     * `newestPassingForUnit` asked only for the unit and `passed: true`, so a
     * rehearsal of an earlier tree could satisfy today's candidate. The filter
     * below asks for the same three things as the gate reports — right unit,
     * passed, and stamped with this commit — and `no passing rehearsal for this
     * candidate` is the honest answer when one of them is missing.
     *
     * A rehearsal with no commit at all is not offered as a fallback. A
     * cross-version rehearsal is precisely a claim about two specific builds;
     * one that cannot say which tree it ran is not evidence for any candidate.
     */
    const candidatesForUnit = reports.filter(
      report => rehearsalUnit(report) === unit && report.passed === true,
    )
    /*
     * A rehearsal is about two images, so what makes it this candidate's
     * evidence is that it ran the same product build — not that it ran at the
     * same commit as the scripts around it.
     *
     * The report records the candidate images it used. When those are the
     * images this candidate deploys, the rehearsal is this candidate's,
     * whatever commit the harness itself was at. That is a stronger check than
     * the commit comparison it replaces: two commits that both changed a build
     * input still produce the *same* images only if the change did not reach
     * them.
     */
    const stamped = candidatesForUnit.filter(report => {
      const images = rehearsalImages(report)
      const candidateImages = Object.values(images?.candidate ?? {})
      const deployed = Object.values(identity.images ?? {})
      if (candidateImages.length > 0 && deployed.length > 0 && candidateImages.every(image => deployed.includes(image))) {
        return true
      }
      const verdict = reportVerdictAgainst({ root, report, expected: identity.ecosystemCommit }).state
      return verdict === 'MATCHES' || verdict === 'EQUIVALENT'
    })
    const passing = stamped[0]
    const real = passing
      ? isRealCrossVersion(passing)
      : {
          real: false,
          reason:
            candidatesForUnit.length === 0
              ? 'no passing rehearsal for this unit'
              : `no passing rehearsal stamped with this candidate's commit (${candidatesForUnit.length} rehearsal(s) for other trees)`,
        }
    return { unit, passing, real }
  })

  const crossEvidence = unitVerdicts
    .filter(verdict => verdict.passing)
    .map(verdict => verdict.passing.file.replace(`${root}/`, ''))
  const crossPassed = unitVerdicts.every(verdict => verdict.real.real)

  dimensions.push(
    dimension(
      'cross-version',
      crossPassed ? 'PASS' : 'INCOMPLETE',
      unitVerdicts
        .map(
          verdict =>
            `${verdict.unit} (${persistenceOf(verdict.unit)}): ${verdict.real.reason}`,
        )
        .join('; '),
      crossEvidence,
    ),
  )

  /*
   * A unit whose declared persistence is not what its rehearsal exercised is a
   * contract mismatch, not a passing dimension. This is the same class of
   * mistake as a rehearsal that compares one image with itself: the evidence
   * exists, it is simply about something else.
   */
  /*
   * What a rehearsal's evidence looks like, per persistence kind.
   *
   *   server-database — a row, a conversation or a message written under one
   *                     version and read under the other.
   *   browser-storage — the same, but in `indexedDB`/`localStorage`, and the
   *                     Playground's report says so by name.
   */
  const evidenceMatches = (kind, reason) => {
    if (kind === 'server-database') return /row|conversation|written|read across/i.test(reason)
    if (kind === 'browser-storage') return /browser storage|read across/i.test(reason)
    return false
  }

  const persistenceMismatches = unitVerdicts
    .filter(verdict => verdict.real.real)
    .filter(verdict => !persistenceOf(verdict.unit).some(kind => evidenceMatches(kind, verdict.real.reason)))

  dimensions.push(
    ...persistenceMismatches.map(mismatch =>
      dimension(
        'persistence-contract',
        'FAIL',
        `${mismatch.unit} declares ${persistenceOf(mismatch.unit).join('/')} but its evidence reads "${mismatch.real.reason}"`,
      ),
    ),
  )
  if (persistenceMismatches.length === 0) {
    dimensions.push(
      dimension(
        'persistence-contract',
        'PASS',
        unitVerdicts
          .map(verdict => `${verdict.unit}: ${persistenceOf(verdict.unit).join('/')}`)
          .join(', '),
      ),
    )
  }

  /* ---- provenance ---------------------------------------------------- */
  /*
   * The verifier is per-product and writes only where `--out` points, so the
   * reports arrive as `temp/provenance-<product>.json`. An earlier version of
   * this reader looked for one file called `temp/provenance-report.json`,
   * which nothing produces by default — so this dimension reported INCOMPLETE
   * for every product while three passing reports sat beside it. A reader that
   * names a path no writer writes is a reader that always says "no evidence".
   *
   * Both shapes are accepted: the per-product files, and a single aggregate if
   * somebody generates one.
   */
  const provenanceReports = (() => {
    const single = readJson(join(root, 'temp/provenance-report.json'))

    if (single) return [single]

    if (!existsSync(join(root, 'temp'))) return []

    return readdirSync(join(root, 'temp'))
      .filter(name => /^provenance-.+\.json$/.test(name))
      .map(name => readJson(join(root, 'temp', name)))
      .filter(Boolean)
  })()

  const verified = provenanceReports.filter(report => report.verdict === 'PASS')
  const failed = provenanceReports.filter(report => report.verdict === 'FAIL')
  const inconclusive = provenanceReports.filter(
    report => report.verdict !== 'PASS' && report.verdict !== 'FAIL',
  )

  if (failed.length > 0) {
    dimensions.push(
      dimension(
        'provenance',
        'BLOCKED',
        `${failed.length} report(s) verified as failing: ${failed.map(entry => entry.productId).join(', ')}`,
      ),
    )
  } else if (verified.length > 0 && verified.length === provenanceReports.length) {
    const total = verified.reduce((sum, entry) => sum + (entry.packages?.length ?? 0), 0)

    dimensions.push(
      dimension(
        'provenance',
        'PASS',
        `${total} package(s) across ${verified.length} product report(s), every attestation verified`,
        verified.map(entry => `temp/provenance-${entry.productId}.json`),
      ),
    )
  } else if (inconclusive.length > 0 && verified.length === 0) {
    dimensions.push(
      dimension(
        'provenance',
        'INCOMPLETE',
        `${inconclusive.length} report(s) did not reach a verdict: ${inconclusive
          .map(entry => `${entry.productId ?? '?'}=${entry.verdict}`)
          .join(', ')}`,
      ),
    )
  } else {
    dimensions.push(
      dimension(
        'provenance',
        options.offline ? 'INCOMPLETE' : 'INCOMPLETE',
        'no report; run pnpm check:provenance --product <id> --out temp/provenance-<id>.json',
      ),
    )
  }

  /* ---- image delivery ------------------------------------------------ */
  /*
   * Two records, and the publish one is the authority.
   *
   * `delivery-evidence-<product>.json` is written by the *build* and carries a
   * registry digest only when the build itself pushed. The publish path writes
   * `temp/release/image-delivery.json`, which is the record of what actually
   * reached a registry — and this dimension read only the first, so a release
   * that had been published successfully still reported `0/4 pushed`. That is
   * the same defect the evidence bundle had: two documents describing one
   * delivery, and the reader looking at the one that does not record it.
   */
  const publishRecord = readJson(join(root, 'temp', 'release', 'image-delivery.json'))
  const primary = primaryConfig()
  const publishProblems = publishRecord ? productionDeliveryProblems(publishRecord, primary) : []
  const productionPrefix =
    primary && !primary.invalid && !isLoopbackRegistryHost(primary.host)
      ? `${primary.host}/${primary.namespace}/`
      : undefined

  const published =
    publishRecord && publishProblems.length === 0
      ? (publishRecord.products ?? []).filter(
          entry =>
            (entry.status === 'PUSHED' || entry.status === 'REUSED') &&
            typeof entry.manifestDigest === 'string',
        )
      : []

  /*
   * A build that pushed its own image is delivery evidence too, but only when
   * the record names the production primary. A digest with no address cannot
   * tell a production push from a local rehearsal.
   */
  const pushed = delivery.filter(
    record =>
      typeof record.imageDigest === 'string' &&
      /^sha256:[0-9a-f]{64}$/.test(record.imageDigest) &&
      typeof record.imageReference === 'string' &&
      productionPrefix !== undefined &&
      record.imageReference.startsWith(productionPrefix),
  )

  const publishedProducts = new Set(published.map(entry => entry.product))

  const allPublished =
    published.length > 0 && expectedProducts.every(product => publishedProducts.has(product))
  const allPushed =
    pushed.length === expectedProducts.length && expectedProducts.length > 0

  const deliveryDetail = publishProblems.length > 0
    ? `no production delivery: ${publishProblems[0]}`
    : !publishRecord
      ? productionPrefix
        ? `no published image-delivery report; ${pushed.length}/${expectedProducts.length} build record(s) name the production primary`
        : productionDeliveryProblems(undefined, primary)[0]
      : `${published.length}/${expectedProducts.length} image(s) published to ${primary.host}/${primary.namespace}`

  dimensions.push(
    allPublished
      ? dimension(
          'image-delivery',
          'PASS',
          `${published.length} image(s) published to ${published[0].reference ?? 'a registry'}`,
          published.map(entry => `${entry.product}@${String(entry.manifestDigest).slice(0, 19)}…`),
        )
      : allPushed
        ? dimension(
            'image-delivery',
            'PASS',
            `${pushed.length} image(s) have production registry digests`,
            pushed.map(record => `${record.product}@${record.imageDigest.slice(0, 19)}…`),
          )
        : dimension(
            'image-delivery',
            'INCOMPLETE',
            deliveryDetail,
          ),
  )

  /* ---- data compatibility -------------------------------------------- */
  /*
   * The cross-version dimension answers a narrower question than this one.
   *
   * `cross-version` asks "did a candidate read what a baseline wrote". This one
   * asks the direction that decides a rollback strategy: after the candidate
   * has written, can the *previous* version read it. A rehearsal that writes
   * under the candidate and reads under the baseline — which is what the admin,
   * AI and Playground rehearsals all do — answers it; one that only reads
   * forward does not.
   *
   * The two are reported separately because they fail differently: a forward
   * read failing means the upgrade is broken, and a backward read failing means
   * a rollback would lose data.
   *
   * ## Why every unit, not any unit
   *
   * This used to be `backwardReads.length > 0`: one unit succeeding was enough
   * for the whole dimension. A production deployment reconciles all three
   * units, so a full-stack release that can roll back Admin and Playground but
   * not the AI unit is a release that loses conversations — and it read PASS.
   *
   * The required set is now derived from `products.json`: every deployment unit
   * the contract declares, and every persistence kind its products name. A unit
   * whose evidence is missing is listed as missing, not skipped.
   */
  const REQUIRED_UNITS = Object.keys(products?.deploymentUnits ?? {}).sort()

  /** Each unit's evidence, one entry per unit, with its own verdict. */
  const dataCompatibility = REQUIRED_UNITS.map(unit => {
    const verdict = unitVerdicts.find(entry => entry.unit === unit)
    const kinds = persistenceOf(unit)

    /*
     * A unit whose rehearsal passed but whose report predates the backward
     * check reports NOT_RUN for that direction — not PASS. The distinction is
     * the whole point of the field: "the check failed" and "the check was never
     * made" are different facts with different next steps.
     */
    /*
     * `forward` is PASS only for evidence that actually crossed a version
     * boundary. A rehearsal that passed with the same image on both sides is
     * *not* a failed forward read — nothing was lost, nothing was read — so it
     * reports NOT_RUN with the reason attached, rather than FAIL. Reporting it
     * as FAIL would send an operator to look for a data problem that does not
     * exist; NOT_RUN sends them to run a real rehearsal.
     */
    const forward = verdict?.real?.real === true
      ? 'PASS'
      : 'NOT_RUN'
    /*
     * The reason, once.
     *
     * `verdict.passing` being undefined means there is no report for this
     * candidate at all, and that reason is the whole story — appending
     * `verdict.real.reason` to it produced the same sentence twice in every
     * unit's line. Only a report that exists but was refused has a second
     * thing to say, and only then is it added.
     */
    const forwardNote = verdict?.real?.real === true
      ? undefined
      : verdict?.passing
        ? `the only report is not a cross-version run: ${verdict.real.reason}`
        : verdict?.real?.reason
    const backwardPerformed = verdict?.real?.backwardPerformed === true
    const backward = backwardPerformed
      ? verdict.real.backward === true
        ? 'PASS'
        : 'FAIL'
      : 'NOT_RUN'

    /*
     * A candidate write is what every rehearsal family performs as part of
     * crossing the boundary — the Admin row it modifies, the AI conversation it
     * appends, the Playground file it edits. `real` is only true when the
     * candidate wrote and the baseline read it, so a `real` verdict is the
     * candidate-write claim as well; naming it separately makes the report
     * readable without changing what is measured.
     */
    const candidateWrite = verdict?.real?.real === true ? 'PASS' : 'NOT_RUN'

    return {
      unit,
      forward,
      candidateWrite,
      backward,
      backwardPerformed,
      persistenceKinds: kinds,
      /*
       * Every unit's rehearsal restores the previous images and keeps the data
       * the candidate wrote — that is what "cross-version rehearsal" means here.
       * None of them restores a pre-deployment snapshot, so no unit is reported
       * as `snapshot-restore`. If one ever is, it cannot count as lossless
       * compatibility and must be authorised as a data risk instead.
       */
      rollbackStrategy: 'lossless-version-rollback',
      requiresApproval: false,
      report: verdict?.passing ? verdict.passing.file.replace(`${root}/`, '') : undefined,
      /*
       * `backwardReason` when the run happened, `reason` when it did not — and
       * never both, because when there is no passing report `backwardReason` is
       * absent anyway and `reason` is the whole explanation.
       */
      note: [forwardNote, verdict?.real?.backwardPerformed ? verdict?.real?.backwardReason : undefined]
        .filter(Boolean)
        .join('; '),
    }
  })

  const missingUnits = dataCompatibility.filter(entry => entry.forward === 'NOT_RUN').map(entry => entry.unit)
  const failedUnits = dataCompatibility.filter(
    entry => entry.forward === 'FAIL' || entry.backward === 'FAIL' || entry.candidateWrite === 'FAIL',
  ).map(entry => entry.unit)
  const unverifiedBackward = dataCompatibility.filter(entry => entry.backward === 'NOT_RUN').map(entry => entry.unit)

  /*
   * PASS requires every required unit to have passed forward, written as the
   * candidate, and read back under the baseline. Anything less is INCOMPLETE,
   * and a failure is FAIL — the two are not collapsed, because one means "run
   * the missing rehearsal" and the other means "the rollback loses data".
   */
  const dataCompatibilityVerdict = failedUnits.length > 0
    ? 'FAIL'
    : missingUnits.length === 0 && unverifiedBackward.length === 0
      ? 'PASS'
      : 'INCOMPLETE'

  const dataCompatibilityDetail = dataCompatibility
    .map(entry => {
      const kinds = entry.persistenceKinds.join('+')
      if (entry.forward === 'NOT_RUN') return `${entry.unit} (${kinds}): ${entry.note ?? 'no passing rehearsal for this candidate'}`
      if (entry.forward === 'FAIL') return `${entry.unit} (${kinds}): the candidate could not read what the baseline wrote`
      if (entry.backward === 'FAIL') return `${entry.unit} (${kinds}): ${entry.note}`
      if (entry.backward === 'NOT_RUN') return `${entry.unit} (${kinds}): the report has no backward-read check`
      return `${entry.unit} (${kinds}): forward, candidate write and backward read all passed`
    })
    .join('; ')

  dimensions.push(
    dimension(
      'data-compatibility',
      dataCompatibilityVerdict,
      dataCompatibilityDetail,
      dataCompatibility.filter(entry => entry.report).map(entry => entry.report),
    ),
  )

  /* ---- production authorization -------------------------------------- */
  /*
   * ## An authorization is a fact about the world, not a constant
   *
   * This dimension was the string `BLOCKED` with a sentence explaining why. That
   * was correct while this repository had no production access and wrong the
   * moment it had — and a hardcoded verdict is wrong in the direction nobody
   * notices: it keeps reporting BLOCKED after the blocker is gone, so the one
   * dimension that gates a release is the one that never changes.
   *
   * The evidence is what production actually reports about itself. A deployment
   * that this engine performed writes `temp/deploy/production/<unit>/adopted.json`
   * per unit; a unit that is adopted at this candidate's images is authorized
   * and deployed. Anything else is reported by name, with what is still missing.
   */
  const productionReadiness = readProductionReadiness(root, identity)
  dimensions.push(
    dimension('production-authorization', productionReadiness.verdict, productionReadiness.detail),
  )

  return {
    schema: 'zeus.ecosystem.release-candidate/v1',
    generatedAt: new Date().toISOString(),
    commit,
    dirty,
    /*
     * The identity every other evidence reader compares against.
     *
     * It was computed here and used for nine comparisons, then dropped from the
     * document — so a consumer that needed the candidate id had to derive it a
     * second time, and any difference between the two derivations surfaced as
     * "this evidence is about another candidate". That is a correct refusal for
     * the wrong reason: it sends a reader to look at the tree instead of at the
     * code. Emitting it means there is one derivation and a reader can take it
     * rather than reconstruct it.
     */
    identity: {
      candidateId: identity.candidateId,
      ecosystemCommit: identity.ecosystemCommit,
      lockfileSha256: identity.lockfileSha256,
      coreCommit: identity.coreCommit,
      uiCommit: identity.uiCommit,
      images: identity.images,
    },
    pair: pair
      ? {
          core: { version: pair.core.version, commit: pair.core.commit },
          ui: { version: pair.ui.version, commit: pair.ui.commit },
        }
      : null,
    matrix: matrix
      ? {
          schema: matrix.schema,
          entries: (matrix.entries ?? []).length,
          validated: (matrix.entries ?? []).filter(entry => entry.status === 'validated').length,
        }
      : null,
    dimensions,
    /*
     * The per-unit detail behind the `data-compatibility` dimension, kept as
     * structure rather than only as the sentence in `detail`.
     *
     * `deploy:evidence` writes a bundle whose `data-compatibility` entry needs
     * a verdict, and reading it back out of a formatted sentence would be
     * parsing prose. The dimension's own verdict stays the single authority;
     * this is what says which unit made it that way.
     */
    dataCompatibility,
    verdict: overallVerdict(dimensions),
  }
}


/**
 * What production says about itself, as far as this tree can see.
 *
 * Three answers, and they mean different things:
 *
 *   PASS       every deployment unit is running this candidate's images
 *   INCOMPLETE some units are, or an adoption record exists but is not current
 *   BLOCKED    no unit has been adopted, so nothing proves access exists
 *
 * The record is written by the deployment, not by this reader. A candidate that
 * could write its own authorization would be a candidate that authorizes
 * itself.
 */
function readProductionReadiness(root, identity) {
  const directory = join(root, 'temp', 'deploy', 'production')
  const units = ['playground', 'admin', 'ai']

  const adopted = []
  const missing = []

  for (const unit of units) {
    const record = readJson(join(directory, unit, 'adopted.json'))
    if (!record || record.schema !== 'zeus.ecosystem.production-adoption/v1') {
      missing.push(unit)
      continue
    }
    /*
     * The record names the images it deployed. A unit adopted at other images
     * is not this candidate's, which is a different fact from "not adopted" and
     * needs a different action — redeploy that unit, rather than obtain access.
     */
    const deployed = record.products ?? {}
    const current = Object.entries(deployed).every(([product, digest]) => identity.images?.[product] === digest)
    adopted.push({ unit, current, record })
  }

  if (adopted.length === 0) {
    return {
      verdict: 'BLOCKED',
      detail:
        'no production unit has been adopted; there is no record that this repository can deploy to production',
    }
  }

  if (missing.length > 0) {
    return {
      verdict: 'INCOMPLETE',
      detail: `adopted: ${adopted.map(entry => entry.unit).join(', ')}; not yet adopted: ${missing.join(', ')}`,
    }
  }

  const stale = adopted.filter(entry => !entry.current)
  if (stale.length > 0) {
    return {
      verdict: 'INCOMPLETE',
      detail: `adopted at other images: ${stale.map(entry => entry.unit).join(', ')}; this candidate is not deployed`,
    }
  }

  return {
    verdict: 'PASS',
    detail: `all three units are running this candidate: ${adopted
      .map(entry => `${entry.unit} at ${String(entry.record.adoptedAt ?? '').slice(0, 19)}`)
      .join(', ')}`,
  }
}

/**
 * The document's single verdict, derived from its dimensions.
 *
 * `BLOCKED` outranks `INCOMPLETE`: a dimension that answered "no" is a
 * different situation from one that never answered, and reporting the second
 * when the first is true understates what is wrong.
 *
 * An empty list is `INCOMPLETE`, never `READY`. `[].every(...)` is `true`, and
 * that predicate has already produced a green gate that checked nothing in
 * this repository once — the Workbench gates carry their own guard against it.
 * A candidate with no dimensions has not been assessed, and "not assessed"
 * must not read as "ready".
 */
export function overallVerdict(dimensions) {
  const verdicts = dimensions.map(entry => entry.verdict)

  if (verdicts.length === 0) return 'INCOMPLETE'
  if (verdicts.includes('BLOCKED')) return 'BLOCKED'
  if (verdicts.includes('INCOMPLETE')) return 'INCOMPLETE'
  return 'READY'
}

export function formatCandidate(candidate) {
  const lines = [
    `release candidate for ${candidate.commit.slice(0, 12)}${
      candidate.dirty === true ? ' (working tree dirty)'
        : candidate.dirty === undefined ? ' (working tree state unknown)'
          : ''
    }`,
    candidate.pair
      ? `  Core ${candidate.pair.core.version} + UI ${candidate.pair.ui.version}`
      : '  no published pair',
    '',
  ]

  for (const entry of candidate.dimensions) {
    lines.push(`  ${entry.verdict.padEnd(11)} ${entry.name.padEnd(26)} ${entry.detail}`)
  }

  lines.push('', `  verdict: ${candidate.verdict}`)

  return lines.join('\n')
}

async function main() {
  const args = process.argv.slice(2).filter(arg => arg !== '--')
  const value = flag => {
    const index = args.indexOf(flag)

    return index === -1 ? undefined : args[index + 1]
  }

  const root = resolve(value('--root') ?? process.cwd())

  /*
   * Provenance needs the network, and this script is also useful on a machine
   * that has none. `--offline` is not a way to pass: the dimension still
   * reports INCOMPLETE, because a skipped check and a passed check are not the
   * same value.
   */
  const candidate = buildCandidate(root, {
    commit: value('--commit'),
    offline: args.includes('--offline'),
    unitTestsPassed: args.includes('--unit-tests-passed'),
    unitTestsDetail: value('--unit-tests-detail'),
  })

  /*
   * The unit-test report the evidence bundle expects.
   *
   * `deploy:evidence` reads `temp/release/unit-tests.json`, and nothing ever
   * wrote it: `--unit-tests-passed` only flipped a flag inside this document,
   * so the bundle reported `MISSING unit-tests` on a green tree and the one
   * flag that said "the tests passed" was not evidence anything could read.
   *
   * Written here, next to the candidate that used it, and stamped with the same
   * gate identity so a bundle cannot carry it into another tree.
   */
  if (args.includes('--unit-tests-passed')) {
    /*
     * Never over a machine record.
     *
     * `run-unit-tests.mjs` writes the same path from a real run, with the exit
     * code and the counts the runner printed. Overwriting that with a caller
     * declaration would silently downgrade the strongest unit-test evidence in
     * the tree to the weakest — and the downgrade would be invisible, because
     * both files are called the same thing.
     */
    const existing = join(root, 'temp', 'release', 'unit-tests.json')
    const prior = (() => {
      try {
        return JSON.parse(readFileSync(existing, 'utf8'))
      } catch {
        return undefined
      }
    })()
    if (prior && typeof prior.exitCode === 'number') {
      console.log(
        `unit-tests: keeping the machine record at temp/release/unit-tests.json ` +
          `(${prior.passedCount}/${prior.total}, exit ${prior.exitCode}); --unit-tests-passed does not overwrite it`,
      )
    } else {
    const detail = value('--unit-tests-detail') ?? 'the caller reports a green run'
    const report = withGateIdentity(root, {
      schema: 'zeus.ecosystem.unit-tests/v1',
      passed: true,
      failed: 0,
      detail,
      /*
       * Where the number came from, in the document itself. A hand-typed
       * "269 pass" is a claim; saying so is what keeps it from reading like a
       * machine-verified count.
       */
      source: 'reported by the caller of release-candidate --unit-tests-passed',
    })
    mkdirSync(join(root, 'temp', 'release'), { recursive: true })
    writeFileSync(join(root, 'temp', 'release', 'unit-tests.json'), `${JSON.stringify(report, null, 2)}\n`)
    }
  }

  const out = value('--out') ?? join(root, 'temp/release-candidate.json')

  writeFileSync(out, `${JSON.stringify(candidate, null, 2)}\n`)

  console.log(formatCandidate(candidate))
  console.log(`\nreport: ${out}`)

  /*
   * A candidate that is not `READY` exits non-zero so a pipeline notices, but
   * the document is written either way: the dimensions are the useful output
   * and losing them because the verdict was bad is exactly backwards.
   */
  if (candidate.verdict !== 'READY' && !args.includes('--allow-not-ready')) process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
