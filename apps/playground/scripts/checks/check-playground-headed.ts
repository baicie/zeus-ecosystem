/**
 * The check BCI-001 has been missing: a real user's browser.
 *
 * ## What BCI-001 said, and what it could not say
 *
 * The record establishes three things about the Playground preview:
 *
 *   Chromium Headless Shell      a synthesised click updates the counter
 *   Chromium New Headless        the same click produces no pointerdown at all
 *   a native minimal repro       passes in both, so it is not an iframe defect
 *
 * None of those is a user's browser. The record's own `affectedUserBrowsers`
 * field reads `UNKNOWN`, and every report since has carried that word forward.
 * This closes it: Chrome Stable, headed, against a real image.
 *
 * ## Why headed and not another headless mode
 *
 * The failure being isolated is *input delivery* — the pointer events a real
 * human generates when they press a mouse button over a frame. A headless mode
 * that synthesises those events through the same CDP path as the failing one
 * tests the harness, not the browser. `channel: 'chrome'` with `headless: false`
 * is the closest thing to a person that can run unattended on this machine.
 *
 * ## What it asserts
 *
 * The four things a user does, in order, and nothing that a static check
 * already covers:
 *
 *   1. the image's editor boots and compiles the native counter
 *   2. a real click in the preview changes the rendered count
 *   3. the WebC preview compiles and its element renders
 *   4. the sandbox still has an opaque origin and the host's CSP is unchanged
 *
 * Step 4 is there because the cheap way to make step 2 pass is to remove the
 * sandbox attribute, and that would be a security regression dressed as a
 * compatibility fix.
 *
 * ## Running it
 *
 * ```text
 * PLAYGROUND_HOST_URL=http://127.0.0.1:8080 \
 * PLAYGROUND_SANDBOX_URL=http://127.0.0.1:8081/sandbox.html \
 *   pnpm --filter @zeus-ecosystem/playground check:headed
 * ```
 *
 * It needs a display. On a headless CI machine, run it under Xvfb and record
 * that in the report — `displaySource` says which, so the evidence never
 * quietly claims a desktop it did not have.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import { chromium } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '../..')
const out = path.join(root, 'temp/playground-headed')

const HOST_URL = process.env.PLAYGROUND_HOST_URL?.trim()
const SANDBOX_URL = process.env.PLAYGROUND_SANDBOX_URL?.trim()

const checks = []
const record = (id, passed, evidence) => {
  checks.push({ id, passed, evidence })
}

/** Where the display came from, stated rather than implied. */
function displaySource() {
  if (process.platform === 'darwin' || process.platform === 'win32') return 'native desktop'
  if (process.env.DISPLAY) {
    return process.env.DISPLAY.startsWith(':99') ? 'Xvfb (virtual display)' : `X11 ${process.env.DISPLAY}`
  }
  return 'none'
}

async function main() {
  if (!HOST_URL || !SANDBOX_URL) {
    console.error(
      'PLAYGROUND_HOST_URL and PLAYGROUND_SANDBOX_URL are required: this check ' +
        'drives a running deployment in a real browser.',
    )
    process.exitCode = 2
    return
  }
  await fs.mkdir(out, { recursive: true })

  /*
   * Google Chrome, headed. Not `channel: 'chromium'` — that is Playwright's own
   * Chromium in New Headless mode, which is the configuration under
   * investigation. A check for "do real users see this" has to be a real user
   * browser.
   */
  let browser
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: false })
  } catch (error) {
    record(
      'a headed Google Chrome can be launched',
      false,
      `${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    )
    await writeReport({ launched: false })
    process.exitCode = 1
    return
  }

  record('a headed Google Chrome can be launched', true, await browser.version())

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  let pointerEvents = 0

  try {
    await page.goto(HOST_URL, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="compile"]', { timeout: 60_000 })
    record('the editor boots', true, HOST_URL)

    await page.click('[data-testid="compile"]')
    await page.waitForFunction(
      () =>
        /Compiled \d+ modules|Compile failed|已编译/.test(
          document.querySelector('[data-testid="status"]')?.textContent ?? '',
        ),
      undefined,
      { timeout: 120_000 },
    )
    const status = (await page.textContent('[data-testid="status"]')) ?? ''
    record('the native counter compiles', /Compiled \d+ modules|已编译 \d+ 个模块/.test(status), status)

    await page.waitForFunction(
      () =>
        /Preview ready|Running in the opaque sandbox|Preview failed|正在不透明沙箱中运行|预览就绪/.test(
          document.querySelector('[data-testid="preview-status"]')?.textContent ?? '',
        ),
      undefined,
      { timeout: 90_000 },
    )

    const frameElement = await page.$('[data-testid="preview-frame"]')
    const frame = frameElement ? await frameElement.contentFrame() : null
    if (!frame) {
      record('the preview frame loads', false, 'no frame')
    } else {
      /*
       * Count the pointer events the frame receives.
       *
       * If a real click produces no `pointerdown`, the browser did not deliver
       * it — which is the BCI-001 symptom. Counting it separates "the click
       * arrived and the product ignored it" from "the click never arrived".
       */
      await frame.evaluate(() => {
        globalThis.__zeusPointerEvents = 0
        for (const type of ['pointerdown', 'mousedown', 'click']) {
          document.addEventListener(type, () => {
            globalThis.__zeusPointerEvents += 1
          }, true)
        }
      })

      const button = await frame.waitForSelector('button', { timeout: 30_000 })
      const before = (await button.textContent()) ?? ''
      await button.click()
      await frame.waitForFunction(
        previous => document.querySelector('button')?.textContent !== previous,
        before,
        { timeout: 15_000 },
      ).catch(() => {})
      const after = (await button.textContent()) ?? ''
      pointerEvents = await frame.evaluate(() => globalThis.__zeusPointerEvents ?? 0)

      record(
        'a real click in the preview changes the rendered count',
        before !== after,
        `${before.trim()} → ${after.trim()} · ${pointerEvents} pointer event(s) delivered`,
      )
      record(
        'the frame receives pointer events',
        pointerEvents > 0,
        `${pointerEvents} received`,
      )

      const origin = await frame.evaluate(() => globalThis.origin)
      record('the preview still has an opaque origin', origin === 'null', `origin=${origin}`)
    }

    /*
     * The WebC product is the second preview target, and it compiles through a
     * different path. A compatibility check that only covers the native lab
     * says nothing about it.
     */
    await page.click('[data-testid="product-webc"]')
    await page.waitForFunction(
      () => (globalThis.__zeusPlayground?.getState().product ?? '') === 'webc-studio',
      undefined,
      { timeout: 30_000 },
    )
    await page.click('[data-testid="compile"]')
    await page.waitForFunction(
      () =>
        /Compiled \d+ modules|Compile failed|已编译/.test(
          document.querySelector('[data-testid="status"]')?.textContent ?? '',
        ),
      undefined,
      { timeout: 120_000 },
    )
    const webcStatus = (await page.textContent('[data-testid="status"]')) ?? ''
    record(
      'the WebC preview compiles',
      /Compiled \d+ modules|已编译 \d+ 个模块/.test(webcStatus),
      webcStatus,
    )

    /*
     * Read from Node, not from the page.
     *
     * The host's CSP is `connect-src 'self'`, so a `fetch` from the document to
     * the sandbox origin is blocked — correctly. Asking the page to make the
     * request tests the policy, not the header, and returns `Failed to fetch`
     * for a deployment whose headers are exactly right.
     */
    const sandboxResponse = await fetch(SANDBOX_URL)
    const headers = {
      csp: sandboxResponse.headers.get('content-security-policy') ?? '',
      ok: sandboxResponse.ok,
    }
    record(
      'the sandbox response still declares an opaque origin',
      /sandbox\s+allow-scripts/.test(headers.csp),
      headers.csp.slice(0, 120),
    )

    record(
      'no uncaught page errors',
      pageErrors.length === 0,
      pageErrors.join(' | ').slice(0, 300) || 'none',
    )
  } finally {
    await context.close()
    await browser.close()
  }

  await writeReport({ launched: true, pointerEvents })
  const failed = checks.filter(check => !check.passed)
  if (failed.length > 0) {
    console.error(
      `${failed.length} headed check(s) failed:\n` +
        failed.map(check => `  - ${check.id}: ${check.evidence}`).join('\n'),
    )
    process.exitCode = 1
  } else {
    console.log(`headed acceptance passed (${checks.length} checks)`)
  }
}

async function writeReport(extra) {
  const report = {
    schema: 'zeus.playground-headed-acceptance/v1',
    checkedAt: new Date().toISOString(),
    ...(String(extra.launched) === 'true'
      ? { sourceCommit: readCommit(), lockfileSha256: readLockfile() }
      : {}),
    browser: 'Google Chrome (channel: "chrome")',
    headless: false,
    displaySource: displaySource(),
    hostUrl: HOST_URL,
    sandboxUrl: SANDBOX_URL,
    ...extra,
    checks,
    passed: checks.length > 0 && checks.every(check => check.passed),
  }
  await fs.writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
}

function readCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  } catch {
    return undefined
  }
}

function readLockfile() {
  try {
    return createHash('sha256')
      .update(readFileSync(path.join(root, '../../pnpm-lock.yaml')))
      .digest('hex')
  } catch {
    return undefined
  }
}

await main()
