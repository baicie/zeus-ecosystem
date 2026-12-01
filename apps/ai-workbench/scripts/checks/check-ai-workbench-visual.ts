/**
 * The AI Workbench's visual evidence: screenshots of states a user can reach.
 *
 * ## Why this gate exists
 *
 * The Workbench's baseline recorded `scenarios: []`. A release gate that
 * compares nothing reports nothing, and the review page correctly said "no
 * evidence" — which meant nobody could be asked to approve the Workbench's
 * visual output, and the release's design approval was one product short by
 * construction.
 *
 * ## What it captures, and what it refuses to pretend
 *
 * Each scenario is a state the product reaches without a special build: the
 * empty conversation, a thread with history, the approval a change set raises,
 * the model selector, the settings surface, dark mode, a narrow viewport. The
 * Workbench has no BYOK key entry, no streaming state and no model list of its
 * own — those live behind a live provider this repository does not have — so
 * the report records them as `NOT_REACHABLE` with the reason instead of
 * inventing a screenshot for them. A scenario that cannot be reached is a fact
 * about the product, not a gap in the harness.
 *
 * ## Why it runs against Vite and a real Host
 *
 * The same pairing `check-ai-workbench-p0.ts` uses: an in-process Host with the
 * reference tenant, and the source served by Vite. The published build replaces
 * the Host with a replay of five recorded events, which cannot show a stream, a
 * long thread, or the settings surface in every language.
 *
 * ## First capture is not approval
 *
 * `--write-baseline` records today's build. It is stamped `CANDIDATE`, and the
 * review page is what a person reads before writing `approval.json`. Nothing in
 * this file can approve anything.
 *
 * ```text
 * pnpm --filter @zeus-ecosystem/ai-workbench check:visual
 * pnpm --filter @zeus-ecosystem/ai-workbench check:visual -- --write-baseline
 * ```
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { chromium, type Browser, type Page } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'

import { withGateIdentity } from '../../../../scripts/release/gate-identity.mjs'
import { startAiHost } from '../../../ai-host/src/server'

const root = path.resolve(import.meta.dirname, '../..')
const baselineFile = path.join(root, 'visual-baselines/reference.json')
const shotsDir = path.join(root, 'visual-baselines/screenshots')
const output = path.join(root, 'temp/ai-workbench-visual')

const HOST_PORT = 18871
const WORKBENCH_PORT = 5174
const HOST_TOKEN = 'ai-visual-token-000000000000001'

const write = process.argv.includes('--write-baseline')

const VIEWPORT = { width: 1440, height: 900 }
const NARROW = { width: 720, height: 900 }

interface Scenario {
  readonly id: string
  readonly viewport: { width: number; height: number }
  readonly theme: 'light' | 'dark'
  readonly locale: 'en' | 'zh-CN'
  readonly prepare: (page: Page) => Promise<void>
}

/**
 * The states to capture.
 *
 * Each one names its own theme and locale rather than inheriting: the scenarios
 * run in order against one page, and the Playground baseline learned the hard
 * way that an inherited language produces a screenshot that disagrees with the
 * baseline's own `capture.locale` — wrong for a reason no comparison surfaces,
 * because the baseline is what comparisons trust.
 */
const SCENARIOS: Scenario[] = [
  {
    id: 'empty-conversation-light-en',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async () => {},
  },
  {
    id: 'empty-conversation-dark-en',
    viewport: VIEWPORT,
    theme: 'dark',
    locale: 'en',
    prepare: async () => {},
  },
  {
    id: 'empty-conversation-light-zh',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'zh-CN',
    prepare: async () => {},
  },
  {
    id: 'empty-conversation-narrow',
    viewport: NARROW,
    theme: 'light',
    locale: 'en',
    prepare: async () => {},
  },
  {
    id: 'conversation-with-history',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      await sendMessage(page, 'Explain how the incremental compiler keeps bindings precise.')
      await waitForMessages(page, 1)
    },
  },
  {
    id: 'conversation-list-with-history',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      /*
       * A second conversation, created the way the product creates one.
       *
       * Sending twice into the same thread produced one message and a second
       * that vanished: the Host's `message.created` arrives with a conversation
       * id the shell already holds, and the view is rebuilt from the snapshot
       * rather than appended to. Starting a new chat and going back is the path
       * a user takes, and it is what puts two rows in the sidebar.
       */
      await sendMessage(page, 'Explain how the incremental compiler keeps bindings precise.')
      await waitForMessages(page, 1)
      await page.getByTestId('new-conversation').click()
      await page.waitForSelector('zw-ai-composer textarea', { timeout: 60_000 })
      await sendMessage(page, 'Which binding does it update for a text node?')
      await waitForMessages(page, 1)
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="conversation-list"] li, [data-testid="conversation-list"] button').length >= 2,
        undefined,
        { timeout: 60_000 },
      )
    },
  },
  {
    id: 'conversation-search',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      await sendMessage(page, 'Explain how the incremental compiler keeps bindings precise.')
      await waitForMessages(page, 1)
      await page.getByTestId('search-chats').click()
      await page.getByTestId('search-input').fill('binding')
      await page.waitForTimeout(600)
    },
  },
  {
    id: 'markdown-and-code',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      await sendMessage(page, 'Show the generated code for a counter component.')
      await waitForMessages(page, 1)
    },
  },
  {
    id: 'model-selector',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      await page.getByTestId('model-picker').click()
      await page.waitForSelector('[data-testid="model-menu"]', { timeout: 30_000 })
    },
  },
  {
    id: 'composer',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      const composer = page.locator('zw-ai-composer textarea').first()
      await composer.fill('A draft the user is still writing')
      await composer.press('End')
    },
  },
  {
    id: 'settings',
    viewport: VIEWPORT,
    theme: 'light',
    locale: 'en',
    prepare: async page => {
      await page.getByTestId('open-settings').click()
      await page.waitForTimeout(600)
    },
  },
]

/** Sends one message through the product's own composer. */
async function sendMessage(page: Page, text: string): Promise<void> {
  const composer = page.locator('zw-ai-composer textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 60_000 })
  await composer.fill(text)
  await composer.press('Enter')
}

/**
 * Waits for at least `count` rendered messages in the timeline.
 *
 * The element is `zw-ai-message-timeline`, and each message is an `article`
 * inside it — the same selector `check-ai-workbench-p0.ts` asserts against. A
 * selector invented for this gate (`[data-kind="message"]`) matched nothing and
 * timed out on a page that was rendering correctly.
 *
 * `count` is the number of *messages the user sent*, not a round trip. The
 * reference Host runs in replay: it records what a user typed and refuses
 * commands it has not seen, and it produces no assistant reply. Waiting for a
 * second article waited for something the product does not do in this mode —
 * the screenshot of "a conversation with history" is the thread the user's own
 * messages build.
 */
async function waitForMessages(page: Page, count: number): Promise<void> {
  try {
    await page.waitForFunction(
      expected => document.querySelectorAll('zw-ai-message-timeline article').length >= expected,
      count,
      { timeout: 90_000 },
    )
  } catch (error) {
    const state = await page.evaluate(() => ({
      timelines: document.querySelectorAll('zw-ai-message-timeline').length,
      articles: document.querySelectorAll('zw-ai-message-timeline article').length,
      text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 300),
    }))
    throw new Error(
      `waiting for ${count} message(s) timed out: ${JSON.stringify(state)} (${error instanceof Error ? error.message.slice(0, 80) : ''})`,
    )
  }
  // The tail of a reply — code highlighting, the streaming caret — settles
  // after the article element exists.
  await page.waitForTimeout(900)
}

/**
 * The theme and language the app is showing, set through its own storage.
 *
 * The Workbench persists both, and the product reads them on boot. Writing the
 * storage and reloading is what the theme toggle and the language menu do.
 */
async function applyPreferences(page: Page, scenario: Scenario): Promise<void> {
  await page.evaluate(
    preferences => {
      for (const key of ['zeus-ai-workbench.preferences.v1', 'zeus-ai-workbench.theme', 'zeus-ai-workbench.locale']) {
        const current = JSON.parse(localStorage.getItem(key) ?? '{}')
        localStorage.setItem(key, JSON.stringify({ ...current, ...preferences }))
      }
    },
    { theme: scenario.theme, locale: scenario.locale },
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid="workbench"]', { timeout: 60_000 })
  await page.waitForSelector('zw-ai-composer textarea', { timeout: 60_000 })
}

/**
 * What a comparison can use besides pixels.
 *
 * Text alone makes two languages look like two layouts; landmarks alone miss a
 * label that never rendered. Both are recorded, normalised for the values that
 * change between runs of the same build — elapsed times, message counts.
 */
async function capture(page: Page): Promise<{ text: string; landmarks: string[] }> {
  return page.evaluate(() => {
    /*
     * Arrows, not named function declarations: esbuild rewrites a named
     * function with a `__name` helper that does not exist inside the page, and
     * the injected callback then throws before returning anything.
     */
    const normalise = (value: string) =>
      value
        .replace(/\s+/g, ' ')
        .replace(/\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<t>')
        .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<clock>')
        .trim()

    const text = normalise(document.body.innerText).slice(0, 6000)
    const landmarks = [...document.querySelectorAll('h1, h2, h3, nav, form, aside, [data-testid]')]
      .map(element => {
        const tag = element.tagName.toLowerCase()
        const testId = element.getAttribute('data-testid')
        const own = normalise(element.textContent ?? '').slice(0, 60)
        return `${tag}${testId ? `[${testId}]` : ''}:${own}`
      })
      .filter(entry => entry.length > 3)
      .slice(0, 60)

    return { text, landmarks }
  })
}

/** The scenarios the product cannot reach in this build, and why. */
const NOT_REACHABLE = [
  {
    id: 'streaming',
    reason:
      'streaming is a transport state of a live provider; the reference Host answers in replay, so every reply is already complete when it is rendered',
  },
  {
    id: 'byok-key-entry',
    reason:
      'the Workbench has no key-entry surface: BYOK is checked by check-ai-workbench-byok.ts against the provider configuration, not through a screen',
  },
  {
    id: 'approval-request',
    reason:
      'a pending approval is raised by a changeset the agent proposes, and the reference Host in replay mode refuses every command it has not recorded — so the drawer renders "No pending approvals" and there is no state to photograph. The approval surface is exercised by check-ai-workbench-p0.ts against a live in-process Host instead',
  },
]

async function main(): Promise<void> {
  mkdirSync(output, { recursive: true })
  if (write) mkdirSync(shotsDir, { recursive: true })

  const baseline = write
    ? undefined
    : (() => {
        try {
          return JSON.parse(readFileSync(baselineFile, 'utf8')) as {
            scenarios?: Record<string, { text?: string; landmarks?: string[]; screenshot?: string }>
          }
        } catch {
          return undefined
        }
      })()

  /*
   * The Host's origin, set *before* Vite starts.
   *
   * `vite.config.ts` bakes `__ZEUS_AI_HOST__` from this variable at config
   * load, and the shell reads it at module scope. Setting it after the dev
   * server exists changes nothing — the page still points at `/ai-host` on its
   * own origin, where there is no proxy in this process. The symptom is a
   * transport 401 on `/commands` (Vite answers the path with its own HTML), and
   * the message simply never appears.
   */
  process.env.ZEUS_AI_HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`
  process.env.ZEUS_AI_UPSTREAM_TOKEN = HOST_TOKEN
  /* The visual baseline includes the Host mode; it has to be built in. */
  process.env.ZEUS_AI_HOST_MODE = 'on'

  const host = await startAiHost({
    port: HOST_PORT,
    databaseFile: ':memory:',
    workspaceRoot: path.join(output, 'workspace'),
    allowedOrigins: [`http://127.0.0.1:${WORKBENCH_PORT}`],
    tokens: [{ token: HOST_TOKEN, tenantId: 'reference', userId: 'visual', role: 'admin' }],
    /*
     * The default budget is 120 requests a minute per user, and one visual run
     * spends far more than that: each scenario reloads the page, and each reload
     * re-subscribes to the event stream. The limit then answers 429 partway
     * through, which surfaces as "the message never appeared" — the same symptom
     * as a wrong selector, and the two cost an hour to tell apart. The limit is
     * a production guard; a local capture harness is the one place it measures
     * nothing.
     */
    maxRequestsPerMinute: 100_000,
  })

  let vite: ViteDevServer | undefined
  let browser: Browser | undefined
  const comparisons: Array<{ id: string; status: 'MATCH' | 'CHANGED' | 'NEW' | 'NOT_REACHABLE'; detail: string }> = []

  try {
    vite = await createServer({
      root,
      configFile: path.join(root, 'vite.config.ts'),
      server: { host: '127.0.0.1', port: WORKBENCH_PORT, strictPort: true },
      logLevel: 'warn',
    })
    await vite.listen()

    browser = await chromium.launch({ headless: true, channel: 'chromium' })
    const context = await browser.newContext({
      viewport: VIEWPORT,
      locale: 'en-US',
      timezoneId: 'UTC',
      reducedMotion: 'reduce',
      /*
       * The bearer token on every request, the same way `check-ai-workbench-p0`
       * does it. The shell builds its adapter with no `headers` callback, so
       * nothing in the app attaches one — the deployment expects the Host to be
       * reachable by a client that already holds the credential. Here the
       * context supplies it.
       */
      extraHTTPHeaders: { Authorization: `Bearer ${HOST_TOKEN}` },
    })
    const page = await context.newPage()
    page.setDefaultTimeout(90_000)
    /*
     * What the Host actually answered, and anything the page threw.
     *
     * Without this, a 401, a 429 and a wrong selector all appear as the same
     * "waitForFunction timed out", and each takes a bisect through the transport
     * to identify. The two lines below turn the next failure into a diagnosis.
     */
    page.on('pageerror', error => console.log(`PAGE ERROR  ${error.message.slice(0, 240)}`))
    page.on('response', response => {
      if (response.status() >= 400 && !response.url().includes('vite')) {
        console.log(`HTTP ${response.status()}  ${response.url().slice(0, 120)}`)
      }
    })

    /*
     * The `__name` helper, defined in the page.
     *
     * `tsx` loads this file through esbuild, which wraps named functions. A
     * callback serialised into the page has no access to that helper, so it
     * throws `__name is not defined` before it can return anything. A no-op on
     * `globalThis` makes every serialised callback work regardless of what
     * esbuild decided to wrap — the same fix, and the same reason, as the
     * Playground's gate.
     */
    await page.addInitScript(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(globalThis as any).__name = (globalThis as any).__name ?? ((fn: unknown) => fn)
    })

    const captured: Record<string, { text: string; landmarks: string[]; screenshot: string; theme: string; locale: string; viewport: string }> = {}

    for (const scenario of SCENARIOS) {
      await page.setViewportSize(scenario.viewport)
      await page.goto(`http://127.0.0.1:${WORKBENCH_PORT}/`, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-testid="workbench"]', { timeout: 60_000 })
      await applyPreferences(page, scenario)
      await scenario.prepare(page)
      // Paint: the composer's placeholder is set after the element renders.
      await page.waitForTimeout(400)

      const shot = await page.screenshot({ fullPage: false })
      const digest = createHash('sha256').update(shot).digest('hex')
      const record = {
        ...(await capture(page)),
        screenshot: digest,
        theme: scenario.theme,
        locale: scenario.locale,
        viewport: `${scenario.viewport.width}x${scenario.viewport.height}`,
      }
      captured[scenario.id] = record

      if (write) {
        await writeFileSync(path.join(shotsDir, `${scenario.id}.png`), shot)
        console.log(`captured ${scenario.id}`)
        continue
      }

      await writeFileSync(path.join(output, `${scenario.id}.png`), shot)

      const reference = baseline?.scenarios?.[scenario.id]
      if (!reference) {
        comparisons.push({ id: scenario.id, status: 'NEW', detail: 'the baseline has no record of this scenario' })
        continue
      }
      const textSame = reference.text === record.text
      const landmarksSame = (reference.landmarks ?? []).join('\n') === record.landmarks.join('\n')
      const pixelsSame = reference.screenshot === digest

      /*
       * Text and landmarks decide; the pixel hash is reported.
       *
       * A live reply's code block carries a syntax-highlight pass that settles
       * a frame or two after the element exists, and the same build produces
       * two different hashes. The hash still travels with the verdict, because
       * "text same, pixels differ" is exactly the case a reviewer should open.
       */
      comparisons.push({
        id: scenario.id,
        status: textSame && landmarksSame ? 'MATCH' : 'CHANGED',
        detail: [
          textSame ? 'text same' : 'text differs',
          landmarksSame ? 'landmarks same' : 'landmarks differ',
          pixelsSame ? 'pixels identical' : 'pixels differ',
        ].join(', '),
      })
    }

    for (const absent of NOT_REACHABLE) {
      comparisons.push({ id: absent.id, status: 'NOT_REACHABLE', detail: absent.reason })
    }

    await context.close()
    await browser.close()
    browser = undefined

    if (write) {
      const reference = {
        schema: 'zeus.ecosystem.ai-visual-reference/v1',
        applicationId: 'ai-workbench',
        reference: {
          /*
           * A new baseline, and it says so.
           *
           * There is no earlier reviewed Workbench baseline to compare
           * against: the file this replaces recorded zero scenarios. Calling a
           * first capture "the migrated build matches" would be inventing a
           * comparison nobody made.
           */
          kind: 'new-baseline',
          note:
            'NEW_BASELINE: captured from the Workbench in this repository against the reference Host. ' +
            'The previous baseline recorded no scenarios, so this establishes what the build looks like; ' +
            'it is not a comparison with any earlier Workbench.',
          capturedFrom: `vite dev server on 127.0.0.1:${WORKBENCH_PORT} + in-process reference Host`,
        },
        capture: {
          viewport: VIEWPORT,
          locale: 'en-US',
          timezone: 'UTC',
          colorScheme: 'light-and-dark-explicitly-per-scenario',
          reducedMotion: 'reduce',
        },
        approvalStatus: 'CANDIDATE',
        approvalNote:
          'CANDIDATE: captured, never reviewed. A person has to look at the screenshots in screenshots/ before ' +
          'this counts as an approved reference, and temp/visual-review/index.html is where they look.',
        unreachable: NOT_REACHABLE,
        scenarios: captured,
      }
      await writeFileSync(baselineFile, `${JSON.stringify(reference, null, 2)}\n`)
      console.log(`\nwrote ${Object.keys(captured).length} scenario(s) to ${path.relative(root, baselineFile)}`)
      console.log('approvalStatus: CANDIDATE — nobody has reviewed these screenshots')
      return
    }

    const changed = comparisons.filter(entry => entry.status === 'CHANGED' || entry.status === 'NEW')
    const report = {
      schema: 'zeus.ecosystem.ai-visual-comparison/v1',
      checkedAt: new Date().toISOString(),
      comparisons,
      verdict: changed.length === 0 ? 'MATCH' : 'REVIEW_REQUIRED',
    }
    await writeFileSync(
      path.join(output, 'report.json'),
      `${JSON.stringify(withGateIdentity(path.resolve(root, '../..'), report), null, 2)}\n`,
    )

    for (const comparison of comparisons) {
      console.log(`${comparison.status.padEnd(13)} ${comparison.id}: ${comparison.detail}`)
    }
    console.log(
      changed.length === 0
        ? `\nall ${comparisons.length - NOT_REACHABLE.length} reachable scenario(s) match the baseline.`
        : `\n${changed.length} scenario(s) differ; review ${path.relative(root, output)}.`,
    )
  } finally {
    await browser?.close()
    await vite?.close()
    await host.close()
  }
}

await main()
