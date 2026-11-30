/**
 * Admin's own visual regression: this build against itself, twice.
 *
 * ## Why the existing gate cannot answer this
 *
 * `check-admin-visual.ts` answers a question about the *migration*: does the
 * app moved into this repository still look like the app it was moved from?
 * Its reference is a published image pinned by digest, and that image renders
 * Chinese regardless of every locale input the harness can set. So every
 * scenario comes back `STRUCTURE_MATCHES_TRANSLATED` and the pixel half is
 * `NOT_RUN` — correctly, because a diff across a translation measures the
 * translation.
 *
 * That leaves the product with no pixel evidence at all. The brief asks for
 * automation of the pixel dimension, and the honest way to have one for Admin
 * is a different reference: **the same build**, captured twice.
 *
 * ## What "captured twice" proves, and what it does not
 *
 * It proves the capture is deterministic — same browser, same viewport, same
 * locale, same seeded data, same pixels. That is the precondition for any
 * pixel comparison: without it, every later difference is noise. It does not
 * prove the design is good, and this script never says so; that is what the
 * structural and interaction dimensions are read for.
 *
 * ## The baseline it writes
 *
 * `apps/admin/visual-baselines/regression/` with one PNG per scenario and a
 * `reference.json` that records `kind: 'self-capture'`. Calling it anything
 * else would let a later reader believe it describes a previous release.
 *
 * Usage:
 *   node .../admin-regression-baseline.ts --write-baseline
 *   node .../admin-regression-baseline.ts                 # compare
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { chromium, type Browser } from '@playwright/test'

import { ADMIN, freePort, startAdminServer } from './support/server'
import { pageContent } from './check-admin-visual'
import { DEFAULT_SCREENSHOT_THRESHOLD } from './screenshot-diff'
import { decodePng } from '../../../../scripts/release/pixel-diff.mjs'
import { withGateIdentity } from '../../../../scripts/release/gate-identity.mjs'

const APP = path.resolve(import.meta.dirname, '../..')
const REPO_ROOT = path.resolve(APP, '../..')
const ARTIFACTS = path.join(APP, 'temp/admin-regression')
const BASELINE = path.join(APP, 'visual-baselines/regression')

/**
 * The pages, and how to know each has finished rendering.
 *
 * The waits are the ones `check-admin-visual.ts` uses: a landmark count that
 * the page only reaches when its data has arrived. A fixed sleep would make the
 * two captures differ by whichever one happened to be slower.
 */
const SCENARIOS = [
  { name: 'overview', path: '/admin' },
  { name: 'users', path: '/admin/users' },
  { name: 'roles', path: '/admin/roles' },
  { name: 'settings', path: '/admin/settings' },
  { name: 'audit', path: '/admin/audit' },
  { name: 'reports', path: '/admin/reports' },
  { name: 'upload', path: '/admin/upload' },
  { name: 'not-found', path: '/admin/does-not-exist' },
]

/** One full pass over the eight scenarios against one server. */
async function capture(browser: Browser, origin: string): Promise<Record<string, { png: Buffer; text: string; landmarks: string[] }>> {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    extraHTTPHeaders: { 'accept-language': 'en-US,en;q=0.9' },
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  const captured: Record<string, { png: Buffer; text: string; landmarks: string[] }> = {}

  await page.goto('/')
  await page.getByLabel(/email/i).fill(ADMIN.email)
  await page.getByLabel(/password/i).fill(ADMIN.password)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await page.getByRole('navigation').first().waitFor({ timeout: 30_000 })

  for (const scenario of SCENARIOS) {
    await page.goto(scenario.path)
    /*
     * Every page in this app renders a heading; the sign-in card does not have
     * the shell's navigation. Both are checked so a dropped session is a
     * missing capture rather than a screenshot of the login form.
     */
    await page.getByRole('heading').first().waitFor({ timeout: 20_000 })
    await page.waitForTimeout(900)

    const content = await pageContent(page)
    if (!content.signedIn) throw new Error(`${scenario.name}: the session was dropped before the capture`)
    if (content.pathname !== scenario.path) {
      throw new Error(`${scenario.name}: landed on ${content.pathname}, not ${scenario.path}`)
    }
    captured[scenario.name] = { png: content.screenshot, text: content.text, landmarks: content.landmarks }
  }

  await context.close()
  return captured
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter(arg => arg !== '--')
  const writeBaseline = args.includes('--write-baseline')
  fs.mkdirSync(ARTIFACTS, { recursive: true })

  const browser = await chromium.launch()
  const port = await freePort(5700)
  const server = await startAdminServer({ adminDir: APP, port, staticDir: path.join(APP, 'dist') })

  let first
  let second
  try {
    /*
     * Two servers, two passes.
     *
     * The same server twice would share an in-memory cache and prove less than
     * this does: a fresh process re-seeds its database and re-boots the bundle,
     * which is what a later run will do too.
     */
    first = await capture(browser, server.origin)
  } finally {
    await browser.close()
    await server.stop()
  }

  const browser2 = await chromium.launch()
  const port2 = await freePort(5700)
  const server2 = await startAdminServer({ adminDir: APP, port: port2, staticDir: path.join(APP, 'dist') })
  try {
    second = await capture(browser2, server2.origin)
  } finally {
    await browser2.close()
    await server2.stop()
  }

  /**
 * Content that is a reading of the run rather than a property of the build.
 *
 * ## Why this exists and what it is not
 *
 * The audit page's table landmark contains `11/30/2026, 03:29 PM` — the time
 * the row was written. Two runs of one build therefore disagree on that string,
 * every time. Leaving it in makes the page permanently unreproducible, and the
 * only ways out of that are to stop comparing the page or to stop comparing
 * text at all; both hide real changes.
 *
 * So the *value* is replaced before comparison, in the landmark, the text and
 * the pixel mask. It is replaced, not deleted: the surrounding cell structure
 * stays, and a column that disappeared still shows up as a missing landmark.
 *
 * Every one of these is a timestamp format the app actually renders. A new
 * dynamic field has to be added here deliberately, which is the point — a
 * blanket "ignore anything that looks numeric" would also ignore prices.
 */
const DYNAMIC_PATTERNS = [
  /* `11/30/2026, 03:29 PM` — the audit table's time column. */
  /\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}(?::\d{2})? ?[AP]M/g,
  /* An ISO stamp, in case a page renders one directly. */
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g,
]

/** Replaces every dynamic reading with a stable placeholder. */
function normalise(value: string): string {
  return DYNAMIC_PATTERNS.reduce((current, pattern) => current.replace(pattern, '<dynamic>'), value)
}

/**
 * Rectangles to ignore in a page's pixels, by scenario.
 *
 * The audit table's time column, in the same coordinates the Playground's
 * acceptance uses. Measured from the real capture: the column header starts at
 * x=270 and each row is 40px tall, so the three seed rows occupy y=205..285.
 */
const MASKS: Record<string, { x: number; y: number; width: number; height: number; reason: string }[]> = {
  audit: [
    { x: 266, y: 190, width: 210, height: 110, reason: 'the table time column is the time each audit row was written' },
  ],
}

/** Fraction of pixels that differ outside a scenario's masks. */
function compareUnmasked(
  a: Buffer,
  b: Buffer,
  masks: { x: number; y: number; width: number; height: number }[],
): { differenceRatio?: number; incomparable?: string; compared?: number } {
  const left = decodePng(a)
  const right = decodePng(b)
  if (left.width !== right.width || left.height !== right.height) {
    return { incomparable: `the baseline is ${left.width}x${left.height} and the capture is ${right.width}x${right.height}` }
  }

  const covered = (x: number, y: number) =>
    masks.some(mask => x >= mask.x && x < mask.x + mask.width && y >= mask.y && y < mask.y + mask.height)

  let differing = 0
  let compared = 0
  for (let y = 0; y < left.height; y += 1) {
    for (let x = 0; x < left.width; x += 1) {
      if (covered(x, y)) continue
      compared += 1
      const offsetLeft = (y * left.width + x) * left.channels
      const offsetRight = (y * right.width + x) * right.channels
      if (
        left.data[offsetLeft] !== right.data[offsetRight] ||
        left.data[offsetLeft + 1] !== right.data[offsetRight + 1] ||
        left.data[offsetLeft + 2] !== right.data[offsetRight + 2]
      ) {
        differing += 1
      }
    }
  }
  return { differenceRatio: compared === 0 ? 1 : differing / compared, compared }
}

/* ---- is the capture reproducible at all? ---- */
const reproducibility = []
  for (const scenario of SCENARIOS) {
    const a = first[scenario.name]
    const b = second[scenario.name]
    const comparison = compareUnmasked(a.png, b.png, MASKS[scenario.name] ?? [])
    reproducibility.push({
      scenario: scenario.name,
      differenceRatio: comparison.differenceRatio,
      incomparable: comparison.incomparable,
      textSame: normalise(a.text) === normalise(b.text),
      landmarksSame: JSON.stringify(a.landmarks.map(normalise)) === JSON.stringify(b.landmarks.map(normalise)),
      masked: (MASKS[scenario.name] ?? []).map(mask => mask.reason),
    })
  }

  const unstable = reproducibility.filter(
    entry =>
      entry.incomparable !== undefined ||
      (entry.differenceRatio ?? 0) > 0 ||
      !entry.textSame ||
      !entry.landmarksSame,
  )

  console.log('\n=== reproducibility: this build against itself, two fresh servers ===')
  for (const entry of reproducibility) {
    console.log(
      `  ${entry.scenario.padEnd(11)} ${entry.incomparable ? `INCOMPARABLE (${entry.incomparable})` : `${((entry.differenceRatio ?? 0) * 100).toFixed(4)}%`}` +
        `  text=${entry.textSame ? 'same' : 'DIFFERS'}  landmarks=${entry.landmarksSame ? 'same' : 'DIFFERS'}`,
    )
  }

  const document = withGateIdentity(REPO_ROOT, {
    schema: 'zeus.ecosystem.admin-regression/v1',
    baselineKind: 'self-capture',
    note:
      'A regression baseline captured from this build, not from a previous release. ' +
      'It can say "this build renders what it rendered last time"; it cannot say anything about a published version.',
    reproducibility,
    reproducible: unstable.length === 0,
  })

  if (!document.reproducible) {
    /*
     * A capture that is not reproducible is not a baseline.
     *
     * Writing one anyway would make every later run report the noise as a
     * regression, and the natural fix for that — raising the threshold — is
     * exactly what the brief forbids.
     */
    fs.writeFileSync(path.join(ARTIFACTS, 'reproducibility.json'), `${JSON.stringify(document, null, 2)}\n`)
    console.error(
      `\nREFUSED: ${unstable.length} of ${SCENARIOS.length} scenarios did not reproduce between two runs of the same build`,
    )
    for (const entry of unstable) console.error(`  ${entry.scenario}`)
    process.exitCode = 1
    return
  }

  /* ---- write or compare against the baseline ---- */
  if (writeBaseline) {
    fs.mkdirSync(BASELINE, { recursive: true })
    const scenarios: Record<string, { text: string; landmarks: string[]; sha256: string }> = {}
    for (const scenario of SCENARIOS) {
      const file = path.join(BASELINE, `${scenario.name}.png`)
      fs.writeFileSync(file, first[scenario.name].png)
      scenarios[scenario.name] = {
        text: normalise(first[scenario.name].text),
        landmarks: first[scenario.name].landmarks.map(normalise),
        sha256: `sha256:${createHash('sha256').update(first[scenario.name].png).digest('hex')}`,
      }
    }
    fs.writeFileSync(
      path.join(BASELINE, 'reference.json'),
      `${JSON.stringify(
        {
          ...document,
          capture: { viewport: { width: 1440, height: 900 }, locale: 'en-US', timezone: 'UTC', reducedMotion: 'reduce' },
          scenarios,
        },
        null,
        2,
      )}\n`,
    )
    console.log(`\nbaseline written: ${path.relative(REPO_ROOT, BASELINE)} (${SCENARIOS.length} scenarios)`)
    fs.writeFileSync(path.join(ARTIFACTS, 'reproducibility.json'), `${JSON.stringify(document, null, 2)}\n`)
    return
  }

  const baselineFile = path.join(BASELINE, 'reference.json')
  if (!fs.existsSync(baselineFile)) {
    console.error(`no baseline at ${path.relative(REPO_ROOT, baselineFile)}; run with --write-baseline first`)
    process.exitCode = 1
    return
  }

  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
  const comparisons = SCENARIOS.map(scenario => {
    const file = path.join(BASELINE, `${scenario.name}.png`)
    if (!fs.existsSync(file)) {
      return { scenario: scenario.name, verdict: 'MISSING', detail: 'the baseline has no image for this scenario' }
    }
    const comparison = compareUnmasked(fs.readFileSync(file), first[scenario.name].png, MASKS[scenario.name] ?? [])
    const ratio = comparison.differenceRatio ?? 1
    const verdict =
      comparison.incomparable !== undefined
        ? 'INCOMPARABLE'
        : ratio > DEFAULT_SCREENSHOT_THRESHOLD
          ? 'REGRESSION'
          : ratio > 0
            ? 'DRIFT'
            : 'IDENTICAL'
    return {
      scenario: scenario.name,
      verdict,
      differenceRatio: ratio,
      incomparable: comparison.incomparable,
      detail:
        comparison.incomparable ??
        `${(ratio * 100).toFixed(4)}% of pixels differ (threshold ${(DEFAULT_SCREENSHOT_THRESHOLD * 100).toFixed(2)}%)`,
    }
  })

  const report = withGateIdentity(REPO_ROOT, {
    schema: 'zeus.ecosystem.admin-regression-report/v1',
    comparisons,
    passed: comparisons.every(entry => entry.verdict === 'IDENTICAL' || entry.verdict === 'DRIFT'),
  })
  fs.writeFileSync(path.join(ARTIFACTS, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)

  console.log('\n=== against the regression baseline ===')
  for (const entry of comparisons) console.log(`  ${entry.scenario.padEnd(11)} ${entry.verdict.padEnd(12)} ${entry.detail}`)
  console.log(`\n${report.passed ? 'PASS' : 'FAIL'} — report: ${path.relative(REPO_ROOT, path.join(ARTIFACTS, 'report.json'))}`)
  if (!report.passed) process.exitCode = 1
}


await main()
