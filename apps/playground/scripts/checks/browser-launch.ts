/**
 * One place that decides which browser a Playground gate drives, and one
 * place that records which browser it actually got.
 *
 * ## Why this exists
 *
 * Five checks launched Chromium independently, each with
 * `{ headless: true, channel: 'chromium' }`. That is a real Playwright
 * channel — Chromium's *new* headless mode — but it was read, in an earlier
 * investigation, as "the system Google Chrome", which it is not:
 *
 *   no channel          Chromium Headless Shell
 *   channel: 'chromium' Chromium New Headless
 *   channel: 'chrome'   Google Chrome (a separate install)
 *   channel: 'msedge'   Microsoft Edge (a separate install)
 *
 * That misreading sent one round of diagnosis after the wrong thing. The
 * correction is not a comment: it is a contract that names the modes, refuses
 * an impossible combination, and reports the identity of whatever it actually
 * launched, so a future reader compares binaries instead of believing a flag.
 *
 * ## Why no fallback
 *
 * If a caller asks for a channel this machine does not have, the answer is an
 * error naming the missing browser. Silently launching a different engine and
 * reporting the run as the requested one is how a gate ends up covering a
 * browser nobody chose.
 */
import { readFileSync } from 'node:fs'

import { chromium, firefox, webkit } from '@playwright/test'
import type { Browser, BrowserType, LaunchOptions } from '@playwright/test'

export type BrowserEngine = 'chromium' | 'firefox' | 'webkit'

/** Chromium-only modes. Firefox and WebKit have no equivalent. */
export type ChromiumMode = 'headless-shell' | 'new-headless' | 'chrome' | 'msedge'

export interface BrowserLaunchContract {
  readonly engine: BrowserEngine
  /** Ignored — and refused — for engines other than Chromium. */
  readonly mode?: ChromiumMode
  readonly headless: boolean
}

/** What a run actually got, as opposed to what it asked for. */
export interface BrowserIdentity {
  readonly engine: BrowserEngine
  readonly mode: ChromiumMode | 'n/a'
  readonly headless: boolean
  readonly version: string
  readonly userAgent: string
  readonly playwrightVersion: string
  readonly platform: string
  /** The binary that ran, or `UNKNOWN` when the platform will not tell us. */
  readonly executable: string
}

/** Maps the contract onto Playwright's launch options. */
export function launchOptionsFor(contract: BrowserLaunchContract): LaunchOptions {
  if (contract.engine !== 'chromium' && contract.mode !== undefined) {
    /*
     * `channel` is Chromium-only. Passing it to Firefox or WebKit makes
     * Playwright look for an executable that cannot exist, and the error it
     * produces reads like a missing install rather than a wrong request.
     */
    throw new Error(
      `browser mode '${contract.mode}' is Chromium-only; ${contract.engine} has no channel`,
    )
  }

  const base: LaunchOptions = { headless: contract.headless }
  if (contract.engine !== 'chromium') return base

  switch (contract.mode ?? 'headless-shell') {
    case 'headless-shell':
      /* The default binary. Playwright refuses `headless: false` with it. */
      return { ...base, headless: contract.headless }
    case 'new-headless':
      return { ...base, channel: 'chromium' }
    case 'chrome':
      return { ...base, channel: 'chrome' }
    case 'msedge':
      return { ...base, channel: 'msedge' }
  }
}

/**
 * `/proc/<pid>/exe` for the browser process, when this platform has procfs.
 *
 * Playwright does not expose the spawned pid, so this takes the newest process
 * whose executable lives under the Playwright browser cache. It is a best
 * effort: on macOS and Windows it returns UNKNOWN, and the caller records that
 * rather than pretending.
 */
async function readExecutableFromProcfs(): Promise<{ path: string }> {
  try {
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync('sh', ['-c', 'ls -t /proc/[0-9]*/exe 2>/dev/null | head -40'], { encoding: 'utf8' })
    for (const link of out.trim().split('\n')) {
      try {
        const target = execFileSync('readlink', ['-f', link], { encoding: 'utf8' }).trim()
        if (/[\\/]ms-playwright[\\/]/.test(target)) return { path: target }
      } catch { /* the process exited between ls and readlink */ }
    }
    return { path: 'UNKNOWN' }
  } catch {
    return { path: 'UNKNOWN' }
  }
}

const BROWSER_TYPES: Record<BrowserEngine, BrowserType> = {
  chromium,
  firefox,
  webkit,
}

/**
 * Reads the contract from the environment.
 *
 * `ZEUS_PLAYGROUND_BROWSER` picks the engine (default chromium);
 * `ZEUS_PLAYGROUND_CHANNEL` picks the Chromium mode (`shell`, `chromium`,
 * `chrome`, `msedge`; default shell). An unknown value is an error rather than
 * a fallback — a typo must not quietly run a different browser than the one
 * the operator asked for.
 */
export function browserContractFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BrowserLaunchContract {
  const engine = (env.ZEUS_PLAYGROUND_BROWSER ?? 'chromium').trim()
  if (engine !== 'chromium' && engine !== 'firefox' && engine !== 'webkit') {
    throw new Error(
      `ZEUS_PLAYGROUND_BROWSER must be chromium, firefox or webkit, not ${JSON.stringify(engine)}`,
    )
  }

  const raw = env.ZEUS_PLAYGROUND_CHANNEL?.trim()
  let mode: ChromiumMode | undefined
  if (raw !== undefined && raw !== '') {
    const byName: Record<string, ChromiumMode> = {
      shell: 'headless-shell',
      'headless-shell': 'headless-shell',
      chromium: 'new-headless',
      'new-headless': 'new-headless',
      chrome: 'chrome',
      msedge: 'msedge',
    }
    mode = byName[raw]
    if (mode === undefined) {
      throw new Error(
        `ZEUS_PLAYGROUND_CHANNEL must be shell, chromium, chrome or msedge, not ${JSON.stringify(raw)}`,
      )
    }
    if (engine !== 'chromium') {
      throw new Error(
        `ZEUS_PLAYGROUND_CHANNEL names a Chromium mode, but ZEUS_PLAYGROUND_BROWSER is ${engine}`,
      )
    }
  }

  const headless = (env.ZEUS_PLAYGROUND_HEADED ?? '') !== '1'
  return { engine, ...(mode ? { mode } : {}), headless }
}

/** Launches, then reports what was actually launched. */
export async function launchBrowser(
  contract: BrowserLaunchContract,
): Promise<{ browser: Browser; identity: BrowserIdentity }> {
  const browser = await BROWSER_TYPES[contract.engine].launch(
    launchOptionsFor(contract),
  )

  /*
   * The user agent is read from a page, not from the launch options: it is
   * the browser's own statement about itself. `headless-shell` and
   * `new-headless` report the same version string for this Playwright, so the
   * mode has to be recorded separately — believing the version alone would
   * have hidden the difference that mattered.
   */
  const page = await browser.newPage()
  const userAgent = await page.evaluate(() => navigator.userAgent)
  await page.close()

  const playwrightVersion = (
    JSON.parse(
      readFileSync(
        new URL('../../../../node_modules/@playwright/test/package.json', import.meta.url),
        'utf8',
      ),
    ) as { version: string }
  ).version

  return {
    browser,
    identity: {
      engine: contract.engine,
      mode: contract.engine === 'chromium' ? (contract.mode ?? 'headless-shell') : 'n/a',
      headless: contract.headless,
      version: browser.version(),
      userAgent,
      playwrightVersion,
      platform: process.platform,
      /*
       * The path of the binary that actually ran, read from the process — not
       * from `chromium.executablePath()`, which answers "which binary would
       * this Playwright use by default" and keeps answering after a channel
       * has selected something else. When it cannot be read, it says UNKNOWN
       * rather than substituting the default and claiming it launched.
       */
      executable: process.platform === 'linux'
        ? (await readExecutableFromProcfs()).path
        : 'UNKNOWN',
    },
  }
}

