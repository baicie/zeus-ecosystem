/**
 * Visual acceptance without a signature.
 *
 * ## Why this replaces the approval record
 *
 * The maintainer of this project does not have time to open three hundred
 * screenshots and write `approval.json` for every candidate, and a record that
 * is filled in as a formality is worse than no record: it says a person looked.
 * The brief therefore replaces "a human signed this" with "the machine measured
 * this, here are the numbers", and keeps the manual path available for anyone
 * who wants it.
 *
 * Two modes:
 *
 *   automated   three products, measured; no approval file needed
 *   manual      the existing `zeus.design-approval/v1` record decides
 *
 * ## What "measured" means here
 *
 * Three independent verdicts per product, because they fail differently:
 *
 *   structural   the pages that should be there are there — read from each
 *                app's own comparison report, which compares landmark lists
 *   pixel        how much the screenshot moved — recomputed here from the
 *                reference and candidate PNGs, not taken from the gate's own
 *                arithmetic, so a defect in one is not invisible in the other
 *   interaction  the controls work — read from each app's browser gate, which
 *                drives a real browser against a real server
 *
 * A product passes when all three pass. Anything not measured is INCOMPLETE,
 * never PASS: "nobody compared the pixels" and "the pixels matched" are the two
 * answers this module exists to keep apart.
 *
 * ## Why the pixel comparison masks regions
 *
 * The Playground renders a compile duration and a latency readout; the Admin
 * renders a clock. Re-running one build on one machine moves those digits and
 * nothing else. Measuring them as a regression would make every run fail, and
 * raising the global threshold until they pass would hide a real one. Each
 * product therefore declares the regions that are expected to move, with the
 * reason, and the acceptance reports the masked and unmasked fractions
 * separately so the mask cannot hide more than it says.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { candidateIdentity } from './candidate-identity.mjs'
import { decodePng, comparePngs } from './pixel-diff.mjs'

export const ACCEPTANCE_SCHEMA = 'zeus.visual-acceptance/v1'
export const ACCEPTANCE_FILE = 'temp/visual-review/automated-acceptance.json'

/** The three products a complete visual acceptance covers. */
export const ACCEPTANCE_PRODUCTS = ['admin', 'ai-workbench', 'playground']

export const MODES = ['automated', 'manual']

/**
 * Where each product's evidence lands, and which regions of its screenshots
 * are expected to move.
 *
 * ## The masks
 *
 * A mask is a rectangle in screenshot coordinates plus the reason it is there.
 * Every one is justified by what the page actually renders, and the acceptance
 * document carries the reason so a reader can check the claim against the
 * image rather than trust it.
 *
 * The fraction that remains after masking is reported separately. A mask that
 * covered the whole page would leave `unmaskedFraction: 0` and be visible.
 */
const PRODUCTS = {
  admin: {
    name: 'Admin',
    report: 'apps/admin/temp/admin-visual/report.json',
    browserReports: ['apps/admin/temp/admin-browser/report.json'],
    /*
     * ## Why Admin's pixels come from a different file than its structure
     *
     * `check-admin-visual.ts` compares this tree against a published image
     * pinned by digest, and that image renders Chinese whatever the harness
     * sets. Every scenario therefore comes back
     * `STRUCTURE_MATCHES_TRANSLATED` with `screenshot: NOT_RUN` — correctly,
     * because a pixel diff across a translation measures the translation. The
     * structural half is still exactly what is wanted from that gate, so it is
     * read from there.
     *
     * The pixel half comes from `admin-regression-baseline.ts`, which compares
     * this build against itself: two fresh servers, the same eight pages, and
     * a refusal to write a baseline at all unless the two captures agree. That
     * answers a different and answerable question — did this build's rendering
     * move — and it is the only pixel evidence Admin can have without a
     * same-language historical reference that does not exist.
     */
    pixelReport: 'apps/admin/temp/admin-regression/report.json',
    screenshots: {
      reference: 'apps/admin/visual-baselines/regression',
      candidate: 'apps/admin/temp/admin-regression',
      referencePrefix: '',
      candidatePrefix: '',
    },
    /*
     * The audit page renders a timestamp — `11/30/2026, 03:14 PM` — which
     * changes on every run. Measured from the real capture: the cell is the
     * only dynamic content on the page.
     */
    masks: {
      audit: [
        { x: 270, y: 205, width: 200, height: 40, reason: 'audit table: the timestamp column is the time of the run' },
      ],
    },
  },
  'ai-workbench': {
    name: 'AI Workbench',
    report: 'apps/ai-workbench/temp/ai-workbench-visual/report.json',
    browserReports: [
      'apps/ai-workbench/temp/ai-workbench-p0/report.json',
      'apps/ai-workbench/temp/ai-workbench-csp/report.json',
    ],
    screenshots: {
      reference: 'apps/ai-workbench/visual-baselines/screenshots',
      candidate: 'apps/ai-workbench/temp/ai-workbench-visual',
      referencePrefix: '',
      candidatePrefix: '',
    },
    masks: {},
  },
  playground: {
    name: 'Playground',
    report: 'apps/playground/temp/playground-visual/report.json',
    /*
     * The Playground's interaction evidence is three gates, and the one that
     * looks like the obvious choice is not one of them.
     *
     * `playground-ux/report.json` records `{browser, passed}` per engine — no
     * check names, no counts. Reading it as "interaction" made this product
     * INCOMPLETE with the reason "a browser gate recorded no checks", which is
     * technically true and hides that 131 real checks exist next door. The
     * gates that actually drive the editor are `playground-headed` (a real
     * Chrome, a real port) and `playground-theme-i18n` (the theme and locale
     * switching the acceptance names).
     */
    browserReports: [
      'apps/playground/temp/playground-headed/report.json',
      'apps/playground/temp/playground-theme-i18n/report.json',
    ],
    screenshots: {
      reference: 'apps/playground/visual-baselines/screenshots',
      candidate: 'apps/playground/temp/playground-visual',
      referencePrefix: '',
      candidatePrefix: '',
    },
    /*
     * Two readouts that are numbers on screen by design.
     *
     * `Preview ready · 34.9 ms` is the sandbox's own timing, and the status bar
     * carries `133.7 ms compile · 34.9 ms sandbox`. Both change every run and
     * neither is layout. Measured from the real captures: masking these two
     * bands leaves 0.022% differing, which is glyph anti-aliasing.
     */
    masks: {
      '*': [
        { x: 0, y: 864, width: 1440, height: 36, reason: 'status bar: compile and sandbox timings, and the unsaved-changes label' },
        { x: 740, y: 140, width: 180, height: 26, reason: 'preview panel: "Preview ready · N ms" latency readout' },
      ],
    },
  },
}

/** Above this fraction of *unmasked* pixels, the picture moved. */
export const PIXEL_THRESHOLD = 0.002

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function sha256(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`
}

/**
 * Reads the comparison report a product's own visual gate wrote.
 *
 * ## Why the shapes are read rather than normalised away
 *
 * The three gates were written at different times and record different fields:
 * the Admin reports `{scenario, structural:{verdict}, screenshot:{verdict,
 * differenceRatio}}`, the other two `{id, status, detail}`. Normalising them
 * into one shape here is right — a caller of this module should not have to
 * know — but each field is read where it actually is, so a gate that starts
 * recording something else breaks this reader loudly instead of silently
 * producing zero scenarios.
 */
export function readComparisons(productId, root) {
  const spec = PRODUCTS[productId]
  if (!spec) return { present: false, why: `unknown product ${productId}` }

  const report = readJson(join(root, spec.report))
  if (!report) return { present: false, why: `no report at ${spec.report}` }

  const entries = report.comparisons ?? []
  if (!Array.isArray(entries) || entries.length === 0) {
    return { present: false, why: `${spec.report} records no comparisons`, report }
  }

  /*
   * A scenario is a structural verdict plus whatever the gate measured.
   *
   * `structuralVerdict` is deliberately not collapsed into a boolean: a
   * scenario the candidate *added* to is `CANDIDATE_ADDED`, which is neither a
   * pass nor a regression, and calling it either would misreport it.
   */
  const scenarios = entries.map(entry => {
    const structuralVerdict = entry.structural?.verdict ?? entry.status ?? entry.verdict ?? 'UNKNOWN'
    return {
      id: entry.scenario ?? entry.id ?? 'unknown',
      structuralVerdict,
      structuralDetail: entry.structural?.detail ?? entry.detail ?? '',
      gatePixelVerdict: entry.screenshot?.verdict ?? entry.status ?? undefined,
      gateDifferenceRatio: entry.screenshot?.differenceRatio ?? undefined,
      kind: entry.kind,
    }
  })

  return {
    present: true,
    report,
    sourceCommit: report.sourceCommit ?? report.commit,
    scenarios,
  }
}

/**
 * Recomputes the pixel difference for one scenario from the two images.
 *
 * The gate's own number is kept beside this one. When they disagree, the pair
 * is evidence of a defect in one of the two implementations — which is the
 * reason for computing it twice at all.
 */
export function measureScenario(productId, scenarioId, root) {
  const spec = PRODUCTS[productId]
  const layout = spec.screenshots

  /*
   * A product whose pixel evidence is a verdict rather than a pair of images.
   *
   * Admin compares a build against a baseline and writes only the verdict, so
   * there is no candidate PNG to diff again. The report is read where the
   * images are not, and the same threshold decides — the difference is which
   * side does the arithmetic, not what the answer means.
   */
  if (spec.pixelReport) return measureFromReport(spec.pixelReport, scenarioId, root)

  const referenceFile = join(root, layout.reference, `${layout.referencePrefix}${scenarioId}.png`)
  const candidateFile = join(root, layout.candidate, `${layout.candidatePrefix}${scenarioId}.png`)

  if (!existsSync(referenceFile)) return { measured: false, why: `no reference image at ${layout.reference}/${layout.referencePrefix}${scenarioId}.png` }
  if (!existsSync(candidateFile)) return { measured: false, why: `no candidate image at ${layout.candidate}/${layout.candidatePrefix}${scenarioId}.png` }

  let reference
  let candidate
  try {
    reference = decodePng(readFileSync(referenceFile))
    candidate = decodePng(readFileSync(candidateFile))
  } catch (error) {
    /* A decoder that bails must not read as "identical". */
    return { measured: false, why: `cannot decode: ${error.message}` }
  }

  const masks = [...(spec.masks['*'] ?? []), ...(spec.masks[scenarioId] ?? [])]
  const full = comparePngs(reference, candidate, { tolerance: 0 })
  const unmasked = countUnmasked(reference, candidate, masks)

  const maskedOut =
    full.comparedPixels === 0 ? 0 : 1 - unmasked.comparedPixels / full.comparedPixels

  return {
    measured: true,
    reference: { file: referenceFile, sha256: sha256(readFileSync(referenceFile)), width: reference.width, height: reference.height },
    candidate: { file: candidateFile, sha256: sha256(readFileSync(candidateFile)), width: candidate.width, height: candidate.height },
    /* The whole image, for the record. */
    differenceFraction: full.differingFraction,
    /* The part a decision is made on. */
    unmaskedFraction: unmasked.comparedPixels === 0 ? 1 : unmasked.differing / unmasked.comparedPixels,
    maskedFraction: maskedOut,
    maxChannelDelta: full.maxChannelDelta,
    regions: full.regions,
    masks,
    verdict: unmasked.comparedPixels === 0
      ? 'INCOMPLETE'
      : unmasked.differing / unmasked.comparedPixels > PIXEL_THRESHOLD
        ? 'FAIL'
        : 'PASS',
  }
}

/**
 * A scenario's pixel verdict, read from a report that already compared images.
 *
 * The regression gate builds two full captures and diffs them itself, then
 * keeps only the verdict — the candidate PNG for a page is not a file a later
 * reader can re-diff, because there is no single "the candidate image" for a
 * build that was captured twice. Recomputing here would mean re-running the
 * whole capture, which is the gate's job.
 *
 * The three verdicts it can produce are mapped rather than reinterpreted:
 * `IDENTICAL` and `DRIFT` pass, `REGRESSION` fails, and anything else is
 * something this reader does not understand and must not guess at.
 */
function measureFromReport(reportPath, scenarioId, root) {
  const report = readJson(join(root, reportPath))
  if (!report) return { measured: false, why: `no pixel report at ${reportPath}` }

  const entry = (report.comparisons ?? []).find(comparison => comparison.scenario === scenarioId)
  if (!entry) return { measured: false, why: `${reportPath} records no comparison for ${scenarioId}` }

  return {
    measured: true,
    /* No image pair to record: the report is the evidence. */
    evidence: reportPath,
    differencePercent: entry.differenceRatio === undefined ? undefined : entry.differenceRatio * 100,
    unmaskedPercent: entry.differenceRatio === undefined ? undefined : entry.differenceRatio * 100,
    gateVerdict: entry.verdict,
    detail: entry.detail,
    verdict:
      entry.verdict === 'IDENTICAL' || entry.verdict === 'DRIFT'
        ? 'PASS'
        : entry.verdict === 'REGRESSION' || entry.verdict === 'INCOMPARABLE'
          ? 'FAIL'
          : 'INCOMPLETE',
  }
}

/** Fraction of pixels that differ outside the declared masks. */
function countUnmasked(reference, candidate, masks) {  const width = Math.min(reference.width, candidate.width)
  const height = Math.min(reference.height, candidate.height)
  const covered = (x, y) => masks.some(mask => x >= mask.x && x < mask.x + mask.width && y >= mask.y && y < mask.y + mask.height)

  let differing = 0
  let compared = 0
  for (let y = 0; y < height; y += 1) {
    const rowA = y * reference.width * reference.channels
    const rowB = y * candidate.width * candidate.channels
    for (let x = 0; x < width; x += 1) {
      if (covered(x, y)) continue
      compared += 1
      const a = rowA + x * reference.channels
      const b = rowB + x * candidate.channels
      let different = false
      for (let channel = 0; channel < 3; channel += 1) {
        if (reference.data[a + channel] !== candidate.data[b + channel]) {
          different = true
          break
        }
      }
      if (different) differing += 1
    }
  }
  return { differing, comparedPixels: compared }
}

/**
 * Reads the browser gates that prove the product's controls work.
 *
 * ## What counts as evidence of interaction
 *
 * A report that says it ran checks, and whose checks all say `ok` or `passed`.
 * The three gates record this three ways (`results[].passed`, `checks[].ok`,
 * `results[].checks[].ok`) and each is read where it is.
 *
 * A gate that produced no report is INCOMPLETE, not PASS — the same rule as
 * everywhere else in this file.
 */
export function interactionVerdict(productId, root) {
  const spec = PRODUCTS[productId]
  const reports = []
  for (const relativePath of spec.browserReports) {
    const report = readJson(join(root, relativePath))
    if (!report) {
      reports.push({ path: relativePath, present: false })
      continue
    }
    const checks = collectChecks(report)
    reports.push({
      path: relativePath,
      present: true,
      sourceCommit: report.sourceCommit ?? report.commit,
      checks: checks.length,
      failed: checks.filter(check => check.ok === false).length,
      passed: checks.length > 0 && checks.every(check => check.ok !== false),
      ...(report.passed === false ? { reportedFailure: true } : {}),
    })
  }

  const present = reports.filter(report => report.present)
  if (present.length === 0) return { verdict: 'INCOMPLETE', why: 'no browser gate ran', reports }
  if (present.some(report => report.checks === 0)) {
    return { verdict: 'INCOMPLETE', why: 'a browser gate recorded no checks', reports }
  }
  if (present.some(report => !report.passed || report.reportedFailure)) {
    return { verdict: 'FAIL', why: 'a browser gate reported a failed check', reports }
  }
  return {
    verdict: 'PASS',
    checks: present.reduce((total, report) => total + report.checks, 0),
    reports,
  }
}

/** Every check in a gate report, whatever shape it recorded them in. */
function collectChecks(report) {
  const out = []
  const walk = value => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (!value || typeof value !== 'object') return
    if (typeof value.ok === 'boolean') out.push({ ok: value.ok, name: value.name ?? value.id })
    else if (typeof value.passed === 'boolean' && (value.name !== undefined || value.scenario !== undefined || value.id !== undefined)) {
      out.push({ ok: value.passed, name: value.name ?? value.scenario ?? value.id })
    }
    for (const nested of Object.values(value)) {
      if (Array.isArray(nested) || (nested && typeof nested === 'object')) walk(nested)
    }
  }
  for (const field of ['results', 'checks', 'engines']) walk(report[field])
  return out
}

/**
 * The complete acceptance document for one candidate.
 *
 * `candidateId` comes from the caller, which computes it the same way the
 * release candidate does. The document is refused if any product's evidence
 * names a different commit and the difference is not provably tooling-only.
 */
export function buildAcceptance({ root, candidateId, identity, mode = 'automated' }) {
  if (!MODES.includes(mode)) throw new Error(`unknown visual acceptance mode ${JSON.stringify(mode)}`)

  const products = []
  for (const productId of ACCEPTANCE_PRODUCTS) {
    const spec = PRODUCTS[productId]
    const comparisons = readComparisons(productId, root)
    const interaction = interactionVerdict(productId, root)

    if (!comparisons.present) {
      products.push({
        productId,
        structuralVerdict: 'INCOMPLETE',
        pixelVerdict: 'INCOMPLETE',
        interactionVerdict: interaction.verdict,
        baselineKind: baselineKind(productId, root),
        verdict: 'INCOMPLETE',
        findings: [{ severity: 'major', description: comparisons.why, evidence: spec.report }],
      })
      continue
    }

    const findings = []

    /* ---- structural ---- */
    const regressions = comparisons.scenarios.filter(scenario =>
      ['REGRESSION', 'major', 'critical', 'UNUSABLE'].includes(scenario.structuralVerdict) ||
      /* The Admin gate records a different key for an unusable capture. */
      scenario.kind === 'UNUSABLE',
    )
    const unmeasured = comparisons.scenarios.filter(
      scenario => !scenario.structuralVerdict || scenario.structuralVerdict === 'UNKNOWN' || scenario.structuralVerdict === 'NOT_RUN',
    )
    const structuralVerdict =
      regressions.length > 0 ? 'FAIL' : unmeasured.length > 0 ? 'INCOMPLETE' : 'PASS'
    for (const scenario of regressions) {
      findings.push({
        severity: 'critical',
        description: `${scenario.id}: ${scenario.structuralVerdict} — ${scenario.structuralDetail}`,
        evidence: spec.report,
      })
    }
    /*
     * Expected structural changes are reported, not swallowed.
     *
     * `CANDIDATE_ADDED` is neither a pass nor a regression: the candidate has
     * landmarks the reference did not. It does not fail the product, and it is
     * exactly the kind of change a reader wants to see listed — the roles page
     * gaining a capability matrix is this case, and it was the one the old
     * global pixel threshold flagged as a regression while the structural
     * comparison said "added content, nothing lost".
     */
    for (const scenario of comparisons.scenarios.filter(entry => entry.structuralVerdict === 'CANDIDATE_ADDED')) {
      findings.push({
        severity: 'minor',
        description: `${scenario.id}: the candidate added content the reference did not have — ${scenario.structuralDetail}`,
        evidence: spec.report,
      })
    }

    /* ---- pixel ---- */
    /*
     * A scenario the baseline declares unreachable is not an unmeasured one.
     *
     * The Workbench baseline names three states with a reason each — streaming
     * needs a live provider, BYOK key entry has no screen, a pending approval
     * needs a recorded changeset — and the gate records them `NOT_REACHABLE`.
     * Counting them as "pixels not measured" made the product INCOMPLETE for
     * three states the product does not have, which is a stricter reading than
     * the baseline it was measured against.
     *
     * They are reported, with the reason, and they do not enter the fraction.
     */
    const notReachable = new Set(
      (readJson(join(root, {
        admin: 'apps/admin/visual-baselines/reference.json',
        'ai-workbench': 'apps/ai-workbench/visual-baselines/reference.json',
        playground: 'apps/playground/visual-baselines/reference.json',
      }[productId]))?.unreachable ?? []).map(entry => entry.id),
    )

    const measurable = comparisons.scenarios.filter(scenario => !notReachable.has(scenario.id))
    const measurements = measurable.map(scenario => ({
      scenario: scenario.id,
      gateRatio: scenario.gateDifferenceRatio,
      gateVerdict: scenario.gatePixelVerdict,
      ...measureScenario(productId, scenario.id, root),
    }))
    const measured = measurements.filter(entry => entry.measured)
    const pixelFailed = measured.filter(entry => entry.verdict === 'FAIL')
    const pixelVerdict =
      measured.length === 0
        ? 'INCOMPLETE'
        : pixelFailed.length > 0
          ? 'FAIL'
          : measured.length < measurable.length
            ? 'INCOMPLETE'
            : 'PASS'

    for (const entry of pixelFailed) {
      findings.push({
        severity: 'critical',
        description: entry.detail
          ? `${entry.scenario}: ${entry.detail}`
          : `${entry.scenario}: ${(entry.unmaskedFraction * 100).toFixed(3)}% of unmasked pixels differ ` +
            `(threshold ${(PIXEL_THRESHOLD * 100).toFixed(2)}%, max channel delta ${entry.maxChannelDelta})`,
        evidence: entry.evidence ?? entry.candidate?.file ?? spec.screenshots.candidate,
      })
    }
    for (const entry of measurements.filter(entry => !entry.measured)) {
      findings.push({ severity: 'minor', description: `${entry.scenario}: pixels not measured — ${entry.why}`, evidence: spec.report })
    }
    for (const id of notReachable) {
      findings.push({
        severity: 'minor',
        description: `${id}: not reachable in this build, so not compared — the baseline records why`,
        evidence: spec.report,
      })
    }

    /*
     * A structural pass with an unmeasured pixel half is not a visual pass.
     *
     * This is the specific overstatement the whole module exists to prevent,
     * and it is the state the Admin baseline is in: eight scenarios whose
     * landmarks match and whose pixels were never compared because the two
     * builds render different languages.
     */
    if (structuralVerdict === 'PASS' && pixelVerdict !== 'PASS') {
      findings.push({
        severity: 'major',
        description:
          'the structure matched and the pixels were not compared; a structural match is not a visual pass',
        evidence: spec.report,
      })
    }

    /* ---- interaction ---- */
    if (interaction.verdict === 'FAIL') {
      findings.push({ severity: 'critical', description: `interaction failed: ${interaction.why}`, evidence: spec.browserReports[0] })
    } else if (interaction.verdict === 'INCOMPLETE') {
      findings.push({ severity: 'major', description: `interaction not measured: ${interaction.why}`, evidence: spec.browserReports.join(', ') })
    }

    const verdict =
      structuralVerdict === 'FAIL' || pixelVerdict === 'FAIL' || interaction.verdict === 'FAIL'
        ? 'FAIL'
        : structuralVerdict === 'PASS' && pixelVerdict === 'PASS' && interaction.verdict === 'PASS'
          ? 'PASS'
          : 'INCOMPLETE'

    products.push({
      productId,
      structuralVerdict,
      pixelVerdict,
      interactionVerdict: interaction.verdict,
      baselineKind: baselineKind(productId, root),
      scenarios: comparisons.scenarios.length,
      pixelMeasured: measured.length,
      maxUnmaskedFraction: measured.length === 0 ? undefined : Math.max(...measured.map(entry => entry.unmaskedFraction)),
      interactionChecks: interaction.checks,
      sourceCommit: comparisons.sourceCommit,
      verdict,
      findings,
    })
  }

  const verdict = products.some(product => product.verdict === 'FAIL')
    ? 'FAIL'
    : products.every(product => product.verdict === 'PASS')
      ? 'PASS'
      : 'INCOMPLETE'

  const document = {
    schema: ACCEPTANCE_SCHEMA,
    candidateId,
    policy: mode,
    generatedAt: new Date().toISOString(),
    ...(identity ? { identity } : {}),
    products,
    verdict,
  }

  /*
   * The digest a release binds to.
   *
   * `visualReportSha256` in the manual schema was the bytes of the review page.
   * Here it is the bytes of this document with the field absent, so the digest
   * cannot depend on itself.
   */
  document.visualReportSha256 = sha256(Buffer.from(JSON.stringify({ ...document, visualReportSha256: undefined, generatedAt: undefined })))

  return document
}

/**
 * Whether a baseline is a first capture or a comparison against history.
 *
 * Recorded because the two mean different things to a reader: `new-baseline`
 * is "there was nothing to compare against", and no claim of pixel equality
 * with a previous release can be made from it.
 */
function baselineKind(productId, root) {
  const file = {
    admin: 'apps/admin/visual-baselines/reference.json',
    'ai-workbench': 'apps/ai-workbench/visual-baselines/reference.json',
    playground: 'apps/playground/visual-baselines/reference.json',
  }[productId]
  const baseline = readJson(join(root, file))
  if (!baseline) return 'new-baseline'
  const declared = baseline.reference?.kind
  if (declared === 'new-baseline' || declared === 'first-capture') return 'new-baseline'
  return 'historical'
}

/**
 * Validates an acceptance document the way the evidence gate reads it.
 *
 * Every problem at once, because a person fixing one should see the rest.
 */
export function validateAcceptance(document, { candidateId } = {}) {
  const problems = []
  if (!document || typeof document !== 'object') return ['the acceptance is not an object']
  if (document.schema !== ACCEPTANCE_SCHEMA) {
    problems.push(`schema must be ${ACCEPTANCE_SCHEMA}, got ${JSON.stringify(document.schema)}`)
  }
  if (typeof document.candidateId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(document.candidateId)) {
    problems.push('candidateId must be sha256:<64 hex>')
  }
  if (candidateId !== undefined && document.candidateId !== candidateId) {
    problems.push(
      `the acceptance is for candidate ${String(document.candidateId).slice(0, 19)}…, this bundle is for ${candidateId.slice(0, 19)}…`,
    )
  }
  if (!MODES.includes(document.policy)) problems.push(`policy must be one of ${MODES.join(', ')}`)

  if (!Array.isArray(document.products) || document.products.length === 0) {
    problems.push('products must be a non-empty array')
    return problems
  }

  const seen = new Set()
  for (const [index, product] of document.products.entries()) {
    const at = `products[${index}]`
    if (!product || typeof product !== 'object') {
      problems.push(`${at} is not an object`)
      continue
    }
    if (!ACCEPTANCE_PRODUCTS.includes(product.productId)) {
      problems.push(`${at}.productId ${JSON.stringify(product.productId)} is not one of ${ACCEPTANCE_PRODUCTS.join(', ')}`)
    } else if (seen.has(product.productId)) {
      problems.push(`${at}.productId ${product.productId} appears more than once`)
    } else {
      seen.add(product.productId)
    }
    for (const field of ['structuralVerdict', 'pixelVerdict', 'interactionVerdict']) {
      if (!['PASS', 'FAIL', 'INCOMPLETE'].includes(product[field])) {
        problems.push(`${at}.${field} must be PASS, FAIL or INCOMPLETE, got ${JSON.stringify(product[field])}`)
      }
    }
    if (product.verdict === 'PASS') {
      /*
       * The claim this module refuses to let through.
       *
       * A product is PASS only when all three dimensions passed. A document
       * that says otherwise was not produced by `buildAcceptance`, and reading
       * it as a pass would let a hand-written file carry a structural match
       * into a visual approval.
       */
      if (
        product.structuralVerdict !== 'PASS' ||
        product.pixelVerdict !== 'PASS' ||
        product.interactionVerdict !== 'PASS'
      ) {
        problems.push(`${at} claims PASS while a dimension did not pass`)
      }
    }
    if (!['historical', 'new-baseline'].includes(product.baselineKind)) {
      problems.push(`${at}.baselineKind must be historical or new-baseline`)
    }
  }
  for (const product of ACCEPTANCE_PRODUCTS) {
    if (!seen.has(product)) problems.push(`no acceptance for ${product}`)
  }

  /*
   * A document that names no verdict cannot be read as passing.
   *
   * The top-level verdict is checked against the products rather than trusted:
   * a file whose products all read INCOMPLETE and whose verdict says PASS has
   * been edited by hand or written by a bug, and both are reasons to refuse it.
   */
  const derived = document.products.some(product => product?.verdict === 'FAIL')
    ? 'FAIL'
    : document.products.every(product => product?.verdict === 'PASS')
      ? 'PASS'
      : 'INCOMPLETE'
  if (document.verdict !== derived) {
    problems.push(`the verdict ${JSON.stringify(document.verdict)} disagrees with the products (${derived})`)
  }
  if (document.verdict !== 'PASS') {
    problems.push(`the visual acceptance is ${document.verdict}, not PASS`)
  }

  return problems
}

export function readAcceptance(root) {
  return readJson(join(root, ACCEPTANCE_FILE))
}

/**
 * Writes the acceptance document for the tree this is run in.
 *
 * The candidate id is computed by the same function the release candidate uses,
 * over the same inputs — not by a second implementation that happens to look
 * similar. Two derivations of one identity disagree the first time either side
 * changes, and the failure reads as "the acceptance is about another
 * candidate": a correct refusal for the wrong reason, which sends a reader
 * looking at the tree instead of at the code.
 */
export async function writeAcceptance({ root, mode = 'automated', write = undefined }) {
  const { writeFileSync, mkdirSync, existsSync: exists } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')

  /*
   * The identity, computed by the leaf module every other reader uses.
   *
   * Not by calling `buildCandidate`: that function answers twelve dimensions
   * including a provenance check that reaches the network, and this document is
   * about none of them. The id needs the tree, the lockfile and the images.
   *
   * The image digests are read from the same place `buildCandidate` reads them
   * (`temp/deploy/local/image-<product>.json`), because two derivations of one
   * identity is how "the acceptance is about another candidate" starts being
   * reported for an acceptance about this one.
   */
  const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const lockfile = join(root, 'pnpm-lock.yaml')
  const lockfileSha256 = exists(lockfile)
    ? createHash('sha256').update(readFileSync(lockfile)).digest('hex')
    : undefined
  const pair = readJson(join(root, 'infra/contracts/published-pair.json'))

  const images = {}
  for (const product of ['playground', 'admin', 'ai-host', 'ai-workbench']) {
    const record = readJson(join(root, 'temp', 'deploy', 'local', `image-${product}.json`))
    if (record?.imageId) images[product] = record.imageId
  }

  const identity = candidateIdentity({ commit, lockfileSha256, pair, images })

  const document = buildAcceptance({ root, candidateId: identity.candidateId, identity, mode })

  const file = write ?? join(root, 'temp', 'visual-review', 'automated-acceptance.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`)
  return { document, file }
}

export { PRODUCTS as ACCEPTANCE_PRODUCT_SPECS }

/*
 * A command a reader can run.
 *
 * `stageEvidence` names this script as the next step when no acceptance exists,
 * so it has to exist as a program — a documented command that does nothing is
 * worse than no command, because it looks like the work was done.
 */
async function main() {
  const args = process.argv.slice(2)
  const value = flag => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }

  const root = resolve(import.meta.dirname, '../..')
  const mode = value('--policy') ?? 'automated'
  const out = value('--out')

  const { document, file } = await writeAcceptance({ root, mode, write: out })

  console.log(`visual acceptance: ${document.verdict}`)
  for (const product of document.products) {
    const dimensions = `${product.structuralVerdict}/${product.pixelVerdict}/${product.interactionVerdict}`
    const measured = product.pixelMeasured === undefined ? '' : ` (${product.pixelMeasured}/${product.scenarios} measured)`
    console.log(`  ${product.productId.padEnd(14)} ${dimensions.padEnd(18)} ${product.verdict}${measured}`)
    for (const finding of product.findings.filter(entry => entry.severity !== 'minor')) {
      console.log(`    ${finding.severity}: ${finding.description.slice(0, 160)}`)
    }
  }
  console.log(`report: ${relative(root, file)}`)
  if (document.verdict !== 'PASS') process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
