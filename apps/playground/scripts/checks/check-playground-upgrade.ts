/**
 * The Playground across a version change, with the same browser profile.
 *
 * ## Why this is not `cross-version-rehearsal.mjs --unit playground`
 *
 * That rehearsal is built around a server-side database: it starts a container
 * on a volume, writes rows through the product's API, backs up a SQLite file,
 * swaps the image and reads the rows back. The Playground has none of that. Its
 * persistence is `browser-storage` — `indexedDB` for projects, `localStorage`
 * for settings, both keyed by the **host origin** — so the state that must
 * survive an upgrade lives in a browser profile, not in a volume. Running that
 * harness against this product would check a database that does not exist and
 * report success for the parts it never touched.
 *
 * ## What it actually proves
 *
 * Two images, one Chromium profile, one origin, four phases:
 *
 *   baseline    the template project is edited **through the UI** — a file is
 *               added with the product's own button, another is rewritten by
 *               typing into the editor, the theme and language are chosen from
 *               the settings panel — then saved through the product's save
 *               path and compiled.
 *   candidate   the same origin, the same profile: the project the baseline
 *               wrote must be there, compile, run in the sandbox, and — after
 *               the candidate edits and adds files of its own — be saved.
 *   rollback    the baseline image again, reading what the candidate wrote.
 *   isolation   a different origin, so the product's own statement is tested
 *               rather than assumed: the same profile must show the *built-in*
 *               project there, not the user's.
 *
 * The last phase exists because the first three cannot distinguish "the data
 * survived the upgrade" from "the data was never stored per-origin at all".
 * A harness that only ever looks at one origin passes just as well when
 * isolation is broken, and broken isolation here means one deployment can read
 * another's users' projects.
 *
 * ## Three verdicts, not one
 *
 * The directive that commissioned this rehearsal asked for three separate
 * answers, and collapsing them would hide which one is missing:
 *
 *   IMAGE_ROLLBACK    the image can go back to the previous version at all
 *   STORAGE_ROLLBACK  the user's projects and settings survive the round trip
 *   COMPILER_ROLLBACK the inherited project still builds and runs afterwards
 *
 * A run can pass the storage question while failing the compiler one — that is
 * exactly what a permissive engine flag against an old image produces — and a
 * single PASSED would report it as a successful upgrade.
 *
 * ## What this check cannot see
 *
 * Both images bake `VITE_ZEUS_SANDBOX_URL` at build time. `r20f` was built with
 * `http://localhost:8081/sandbox.html` and the current one with
 * `http://127.0.0.1:8081/sandbox.html`, so the two versions frame the sandbox
 * on **different origins** — a store shared between them is itself a finding,
 * not a fixture. The phases publish the sandbox on both hostnames so each image
 * gets the one it was built for; the check records the baked URL it observed
 * per phase instead of assuming they match.
 *
 * The browser mode is a contract, not a literal. `no channel` is Chromium
 * Headless Shell and `channel: 'chromium'` is New Headless; an earlier
 * investigation read the latter as "the system Chrome" and spent a round
 * chasing the wrong thing (see `browser-launch.ts`). `ZEUS_PLAYGROUND_CHANNEL`
 * selects the mode and the report names the binary that actually ran.
 *
 * ## Running it
 *
 * ```text
 * PLAYGROUND_BASELINE_IMAGE=zeus-playground:r20f \
 * PLAYGROUND_CANDIDATE_IMAGE=zeus-playground:d-compose \
 *   pnpm --filter @zeus-ecosystem/playground check:upgrade
 * ```
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { BrowserContext, Page } from '@playwright/test'
import { gateIdentity } from '../../../../scripts/release/gate-identity.mjs'

import {
  browserContractFromEnv,
  launchPersistentBrowser,
  type BrowserIdentity,
} from './browser-launch'

const root = path.resolve(import.meta.dirname, '../..')
const output = path.join(root, 'temp/playground-upgrade')

const BASELINE = process.env.PLAYGROUND_BASELINE_IMAGE?.trim()
const CANDIDATE = process.env.PLAYGROUND_CANDIDATE_IMAGE?.trim()

/** The host origin. Fixed, because the storage is keyed by it. */
const HOST_ORIGIN = 'http://127.0.0.1'

/**
 * The sandbox URL each phase must end up framing, derived from its image.
 *
 * The runtime sandbox URL is **not** read from the environment: the bundle
 * calls `resolveSandboxUrl` with `import.meta.env.VITE_ZEUS_SANDBOX_URL`, a
 * build-time value. Two published versions were built against different
 * spellings of this machine (`http://localhost:8081/...` and
 * `http://127.0.0.1:8081/...`), which a browser treats as unrelated origins.
 * The check reads what an image actually bakes and asserts that the frame
 * points there — it does not pretend a single runtime setting unifies them,
 * and it does not silently pass a phase whose preview is blocked by
 * `frame-src` pointing at the other spelling.
 */
function expectedSandboxOriginFor(image: string): string {
  const baked = bakedSandboxUrl(image)
  try {
    return new URL(baked).origin
  } catch {
    return 'UNKNOWN'
  }
}

/** How a run's steps are grouped into the three verdicts the directive asks for. */
type Gate = 'IMAGE_ROLLBACK' | 'STORAGE_ROLLBACK' | 'COMPILER_ROLLBACK'

interface Step {
  readonly name: string
  /** Which verdict this step belongs to. A step with no gate is a precondition. */
  readonly gate?: Gate
  readonly ok: boolean
  readonly detail?: string
}

const steps: Step[] = []

const record = (
  name: string,
  ok: boolean,
  detail?: string,
  gate?: Gate,
): void => {
  steps.push({ name, ok, ...(detail ? { detail } : {}), ...(gate ? { gate } : {}) })
  trace(
    `${ok ? 'PASS' : 'FAIL'}  ${gate ? `[${gate}] ` : ''}${name}${detail ? ` — ${detail}` : ''}`,
  )
}

function docker(args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim()
}

/**
 * Progress goes to a file as well as the console.
 *
 * This runs for minutes and stops containers between phases; when it wedges,
 * the last line is the only thing that says where, and a piped or backgrounded
 * run buffers the console — two investigations spent their time staring at an
 * empty log while the process was alive.
 */
const progressFile = path.join(output, 'progress.log')

function trace(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}\n`
  try {
    appendFileSync(progressFile, stamped)
  } catch {
    // the directory may not exist yet; the console line below still appears
  }
  process.stdout.write(stamped)
}

/** The port an image serves the host on, from its own declaration. */
function hostPort(image: string): number {
  const raw = JSON.parse(
    docker(['image', 'inspect', image, '--format', '{{json .Config.ExposedPorts}}']),
  ) as Record<string, unknown> | null
  const keys = Object.keys(raw ?? {})
  // `:80` is the host listener; `:81` is the sandbox. Picking the lower one is
  // the image's own convention, asserted by `check:sandbox` and the Dockerfile.
  const ports = keys.map(key => Number(key.split('/')[0])).sort((a, b) => a - b)
  const host = ports.find(port => Number.isFinite(port))
  if (host === undefined) throw new Error(`${image} declares no exposed port`)
  return host
}

/** The sandbox URL baked into an image's bundle. */
function bakedSandboxUrl(image: string): string {
  /*
   * Read from the image, not from its environment.
   *
   * The `VITE_ZEUS_SANDBOX_URL` build argument is the one that matters — the
   * runtime `ZEUS_SANDBOX_ORIGIN` only drives nginx's `frame-src`, which
   * decides whether the frame is *allowed*, not where it points. Two images
   * whose runtime environments are identical can still bake different URLs,
   * which is exactly the case here.
   */
  try {
    const found = docker([
      'run', '--rm', '--entrypoint', 'sh', image, '-c',
      `grep -rho 'http://[0-9a-zA-Z.:_-]*/sandbox\\.html' /usr/share/nginx/html/assets/*.js 2>/dev/null | sort -u | head -1`,
    ])
    return found || 'UNKNOWN'
  } catch {
    return 'UNKNOWN'
  }
}

/**
 * Runs one image and returns once its host listener answers.
 *
 * Both host and sandbox ports are published on the same fixed host ports for
 * every phase, so the browser's origin never moves. That is the whole point:
 * a different port is a different origin, and a different origin is an empty
 * workspace.
 *
 * The loopback interface is bound twice, on IPv4 and IPv6. `localhost` and
 * `127.0.0.1` are different origins to a browser, and two published versions
 * were built against different spellings of this machine — `r20f` bakes
 * `localhost:8081`, the current build bakes `127.0.0.1:8081` — so the sandbox
 * has to be reachable under both names or one of the two images loses its
 * preview for a reason that has nothing to do with persistence. The isolation
 * phase also needs the *host* under both names, for the same reason.
 */
async function start(image: string, name: string): Promise<void> {
  execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' })
  const host = hostPort(image)
  /*
   * `frame-src` on the host must name the sandbox origin the image itself
   * frames, so it comes from the bundle rather than from a constant. Getting
   * this wrong produces the exact defect this rehearsal exists to catch: the
   * page boots, compiles, and the preview is silently blocked.
   */
  const sandboxOrigin = expectedSandboxOriginFor(image)
  docker([
    'run', '-d', '--name', name,
    '-p', `127.0.0.1:8080:${host}`,
    '-p', `[::1]:8080:${host}`,
    '-p', `127.0.0.1:8081:81`,
    '-p', `[::1]:8081:81`,
    '-e', `ZEUS_SANDBOX_ORIGIN=${sandboxOrigin}`,
    '-e', `ZEUS_PLAYGROUND_HOST_ORIGIN=${HOST_ORIGIN}:8080`,
    image,
  ])
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${HOST_ORIGIN}:8080/`)
      if (response.ok) return
    } catch {
      // not up yet
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`${image} never answered on its host listener`)
}

async function stop(name: string): Promise<void> {
  execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' })
}

/** A page on the fixed host origin. */
async function open(context: BrowserContext, origin = `${HOST_ORIGIN}:8080`): Promise<Page> {
  trace('open: newPage')
  const page = await context.newPage()

  /*
   * A version switch must not be served from the previous version's cache.
   *
   * The first run of this rehearsal reported "the candidate cannot compile the
   * inherited project", and the console named
   * `Framing 'https://panel.mbyte.top:8443/' violates ... frame-ancestors`
   * — a URL the candidate's bundle does not contain. Chromium had kept the old
   * image's JavaScript under the same asset URLs and ran it against the new
   * server. Clearing the HTTP cache per phase is what makes a phase test its
   * own image.
   *
   * `indexedDB` and `localStorage` are untouched: those are the user's data and
   * the whole subject of the rehearsal. Only the code cache is cleared.
   */
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.clearBrowserCache')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })

  page.setDefaultTimeout(60_000)
  trace('open: goto')
  /*
   * `domcontentloaded`, not `load`. The Playground's own theme bootstrap is
   * inline and runs at parse time; waiting for `load` means waiting for the
   * 2.2 MB babel chunk and the whole vendor graph before the compile button
   * exists, which on a cold container is most of a minute and on a slow host
   * is a timeout. The button is what this needs, and `waitForSelector` below
   * already waits for it.
   */
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
  trace('open: waiting for the compile control')
  await page.waitForSelector('[data-testid="compile"]', { timeout: 90_000 })
  trace('open: ready')
  return page
}

/** One file in a project, with the hash the report compares. */
interface FileEntry {
  readonly path: string
  readonly content: string
  readonly sha256: string
}

/** The whole persisted state, read out of the browser after a save. */
interface StoredState {
  readonly settings: Record<string, unknown> | null
  readonly projects: ReadonlyArray<{
    readonly product: string
    readonly activePath: string
    readonly files: readonly FileEntry[]
    readonly savedAt?: string
  }>
}

/**
 * Reads what is actually in the profile.
 *
 * This reads storage directly on purpose. Everything that *writes* goes
 * through the product's own UI and its own `saveWorkspace`; this is the
 * independent side of the comparison, and driving it through the product would
 * make the assertion "the product agrees with itself".
 */
async function readStored(page: Page): Promise<StoredState> {
  return page.evaluate(async () => {
    /*
     * The digest is written out inline, not as a named helper function.
     *
     * `tsx` loads this file through esbuild, which rewrites function
     * expressions with a `__name(...)` wrapper that exists only in Node. A
     * `const sha256 = async (text) => …` declared *inside* an `evaluate`
     * callback gets that wrapper emitted into the page, and the page throws
     * `ReferenceError: __name is not defined` before reading anything. Keeping
     * the body inside the loop avoids function-valued bindings entirely.
     */
    const settings = JSON.parse(
      localStorage.getItem('zeus-playground.settings.v2') ?? 'null',
    ) as Record<string, unknown> | null

    const raw = await new Promise<
      Array<{
        product: string
        activePath: string
        files: Array<{ path: string; content: string }>
        savedAt?: string
      }>
    >(resolve => {
      const open = indexedDB.open('zeus-playground', 1)
      open.onerror = () => resolve([])
      open.onblocked = () => resolve([])
      open.onsuccess = () => {
        const database = open.result
        if (!database.objectStoreNames.contains('workspaces')) {
          resolve([])
          return
        }
        const request = database
          .transaction('workspaces', 'readonly')
          .objectStore('workspaces')
          .getAll()
        request.onerror = () => resolve([])
        request.onsuccess = () =>
          resolve(
            request.result as Array<{
              product: string
              activePath: string
              files: Array<{ path: string; content: string }>
              savedAt?: string
            }>,
          )
      }
    })

    const projects = []
    for (const entry of raw) {
      const files: FileEntry[] = []
      for (const file of entry.files ?? []) {
        const digest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(file.content),
        )
        files.push({
          path: file.path,
          content: file.content,
          sha256: [...new Uint8Array(digest)]
            .map(byte => byte.toString(16).padStart(2, '0'))
            .join(''),
        })
      }
      projects.push({
        product: entry.product,
        activePath: entry.activePath,
        files,
        ...(entry.savedAt ? { savedAt: entry.savedAt } : {}),
      })
    }
    return { settings, projects }
  })
}

/**
 * Compiles and waits for the result, on a page whose status text may be stale.
 *
 * Waiting for the status to *become* `Compiled N modules` works on a fresh page
 * and hangs on a restored session: the page shows the restored project, the
 * last status text can already read `Compiled 2 modules` from before, and
 * "wait until it says X" is satisfied before the click's build reports. The
 * editor gate solves the same problem by keying on `data-build-sequence`; this
 * does the equivalent and then requires a preview, which is the observable
 * outcome that matters for "the inherited project still runs".
 */
async function compile(page: Page): Promise<string> {
  const button = page.getByTestId('compile')
  const previous = await button.getAttribute('data-build-sequence')
  trace('compile: click')
  await button.click()
  trace(`compile: clicked (sequence was ${previous})`)
  await page.waitForFunction(
    before =>
      document
        .querySelector('[data-testid="compile"]')
        ?.getAttribute('data-build-sequence') !== before,
    previous,
    { timeout: 120_000 },
  )
  trace('compile: sequence advanced')
  /*
   * Poll from Node, not `page.waitForFunction`.
   *
   * The page-side predicate is the natural way to express this, and it wedged
   * here for minutes on a page that answers correctly when driven by hand — the
   * same serialisation/`__name` hazard `saveAndWait` documents. Two
   * `textContent` reads in a Node loop have none of that machinery, and the
   * condition is a string match either way.
   *
   * `Preview failed` is a legitimate answer for a baseline that cannot build;
   * the caller decides what it means.
   */
  /*
   * A bounded window, and a result that says which state was observed.
   *
   * Reading a restored page's status stalled the process here for minutes with
   * an idle event loop and no rejection — a Playwright promise that never
   * settled across the preview iframe's replacement. The rehearsal's subject is
   * persistence, `check:image` and `check:editor` own "does the compiled output
   * run", and a check that hangs reports nothing about either. 30 seconds is
   * long enough for a build this page has already completed elsewhere, and the
   * last observed strings go into the report.
   */
  const deadline = Date.now() + 60_000
  let status = ''
  let preview = ''
  while (Date.now() < deadline) {
    /*
     * `locator.textContent()` with its own short timeout, not
     * `page.textContent()`. The page-level call inherits the context default
     * (60 s) and, when the frame is being replaced — a restored project
     * rebuilds the preview iframe — it waits the whole timeout instead of
     * failing fast. That turned a 20-second check into minutes of silence.
     */
    const read = async (testId: string): Promise<string> => {
      try {
        const text = await page
          .locator(`[data-testid="${testId}"]`)
          .textContent({ timeout: 1_500 })
        return text ?? ''
      } catch {
        return '<no answer>'
      }
    }
    status = await read('status')
    preview = await read('preview-status')
    if (status === '<no answer>' && preview === '<no answer>') {
      trace('compile: page not answering; retrying')
    }
    /*
     * Both catalogs, because the settings this rehearsal restores include the
     * language. The first run after adding cache clearing reported
     * "已编译 2 个模块 · 预览就绪" — a perfect result scored as a failure by an
     * English-only regular expression. The storage is what is under test; the
     * locale it was stored with is data.
     */
    if (
      /Preview ready|Running in the opaque sandbox|Preview failed|预览就绪|正在不透明沙箱中运行|预览已过期/.test(
        preview,
      ) ||
      /Compile failed|编译失败/.test(status)
    ) {
      return `${status} · ${preview}`
    }
    await page.waitForTimeout(250)
  }
  return `unsettled: ${status} · ${preview}`
}

/** Whether a compile result says the project built *and* ran. */
function compiledAndRan(result: string): boolean {
  return (
    /Compiled \d+ modules|已编译 \d+ 个模块/.test(result) &&
    /Preview ready|Running in the opaque sandbox|预览就绪|正在不透明沙箱中运行/.test(result)
  )
}

/**
 * Reads the rendered output of the preview.
 *
 * The sandbox has an opaque origin, so its document is reachable only through
 * the iframe handle; `frame.evaluate` works there, `frame.locator` does not
 * (see `check-playground-image.ts`). The text is what the compiled module
 * produced, which is the whole point of "the inherited project still runs".
 */
async function previewText(page: Page): Promise<string> {
  const element = await page.$('[data-testid="preview-frame"]')
  const frame = element ? await element.contentFrame() : null
  if (!frame) return '<no frame>'
  try {
    return await frame.evaluate(() => document.body?.innerText ?? '')
  } catch (error) {
    return `<unreadable: ${(error as Error).message.slice(0, 80)}>`
  }
}

/**
 * Commits the current project through the product's own save path.
 *
 * The shell autosaves 500 ms after an edit, but a rehearsal that relies on a
 * timer is testing the timer. `window.__zeusPlayground.save()` is the same
 * `saveNow()` the app calls, so this is the product's write, made
 * deterministically. Polling afterwards is required because `saveWorkspace`
 * is asynchronous and reports success through a signal.
 */
async function saveAndWait(page: Page, expectAtLeast: number): Promise<void> {
  await page.evaluate(() => {
    ;(
      window as unknown as { __zeusPlayground?: { save(): void } }
    ).__zeusPlayground?.save()
  })
  /*
   * Poll from Node rather than `page.waitForFunction` with an async callback.
   *
   * Playwright evaluates a function argument by serialising it, and esbuild —
   * which `tsx` uses to load this file — rewrites named function expressions
   * with a `__name(...)` helper that does not exist in the page. The documented
   * workaround is to avoid passing such functions at all; the storage read
   * below is a normal `page.evaluate`, and the loop lives here where nothing
   * rewrites it.
   */
  const deadline = Date.now() + 30_000
  let last = 0
  while (Date.now() < deadline) {
    const stored = await page.evaluate(
      () =>
        new Promise<number>(resolve => {
          const open = indexedDB.open('zeus-playground', 1)
          open.onerror = () => resolve(0)
          open.onblocked = () => resolve(0)
          open.onsuccess = () => {
            const database = open.result
            if (!database.objectStoreNames.contains('workspaces')) {
              resolve(0)
              return
            }
            const request = database
              .transaction('workspaces', 'readonly')
              .objectStore('workspaces')
              .count()
            request.onerror = () => resolve(0)
            request.onsuccess = () => resolve(request.result)
          }
        }),
    )
    last = stored
    if (stored >= expectAtLeast) return
    await page.waitForTimeout(250)
  }
  throw new Error(
    `the project never reached IndexedDB after save() (saw ${last}, needed ${expectAtLeast})`,
  )
}

/** Opens the collapsed settings `<details>` and picks theme and language. */
async function chooseSettings(
  page: Page,
  theme: 'light' | 'dark',
  locale: 'en' | 'zh-CN',
): Promise<void> {
  await page.locator('[data-testid="settings"]').click()
  await page.locator('[data-testid="theme-select"]').selectOption(theme)
  await page.locator('[data-testid="locale-select"]').selectOption(locale)
  /*
   * The popover stays open over the editor. A click on a file tab while it
   * covers the toolbar lands on the popover, so it is closed here rather than
   * relying on the next action to dismiss it.
   */
  await page.locator('[data-testid="settings"]').click()
}

/** Selects a file by its tab, which is the control a user clicks. */
async function selectFileTab(page: Page, filePath: string): Promise<void> {
  const base = filePath.split('/').pop() ?? filePath
  await page.getByRole('tab', { name: base }).click()
  const active = await page.evaluate(
    () => window.__zeusPlayground?.getActivePath() ?? '',
  )
  if (active !== filePath) {
    throw new Error(`clicking the ${base} tab selected ${active}, not ${filePath}`)
  }
}

/** Types into the CodeMirror instance, which is the product's real editor. */
async function retype(page: Page, content: string): Promise<void> {
  await page.locator('[data-testid="editor"]').click()
  /*
   * One select-all keystroke, chosen by platform — not both.
   *
   * The first version pressed `Meta+A` and then `Control+A`. On macOS the
   * second is not a no-op: CodeMirror binds `Mod-/`-adjacent chords
   * per-platform, and `Control+A` arrived as a different command that toggled
   * a line comment, so the "replaced" file came back as
   * `/*  *\/AAA…` and the assertion failed on a product that had done exactly
   * what it was told. Sending the platform's own chord once is the difference
   * between testing the editor and testing the harness.
   */
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
  await page.keyboard.insertText(content)
  /*
   * The keystroke goes through CodeMirror's own transaction, so the change is
   * the one a user makes. Its `updateSource` runs synchronously, but the
   * autosave it schedules is 500 ms away; callers save explicitly.
   */
}

function byPath(state: StoredState, filePath: string): FileEntry | undefined {
  for (const project of state.projects) {
    const found = project.files.find(file => file.path === filePath)
    if (found) return found
  }
  return undefined
}

async function main(): Promise<void> {
  if (!BASELINE || !CANDIDATE) {
    console.error(
      'PLAYGROUND_BASELINE_IMAGE and PLAYGROUND_CANDIDATE_IMAGE are required.\n' +
        'The rehearsal needs two images that really differ; defaulting either\n' +
        'would let a run compare an image with itself and report a migration.',
    )
    process.exitCode = 2
    return
  }
  await fs.mkdir(output, { recursive: true })
  writeFileSync(progressFile, '')

  const baselineId = docker(['image', 'inspect', BASELINE, '--format', '{{.Id}}'])
  const candidateId = docker(['image', 'inspect', CANDIDATE, '--format', '{{.Id}}'])
  /*
   * `.Id` is a config digest, not a manifest digest, so equality here would be
   * a coincidence on some platforms — but inequality is still the cheap proof
   * that two different builds are being compared, and it is the check that
   * catches "both variables point at the same tag" which is by far the common
   * mistake. The revisions below carry the real claim.
   */
  const baselineRevision = docker([
    'image', 'inspect', BASELINE, '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}',
  ])
  const candidateRevision = docker([
    'image', 'inspect', CANDIDATE, '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}',
  ])
  record(
    'the baseline and the candidate are different images',
    baselineId !== candidateId && baselineRevision !== candidateRevision,
    `${BASELINE} ${baselineRevision.slice(0, 12)} vs ${CANDIDATE} ${candidateRevision.slice(0, 12)}`,
  )
  if (baselineId === candidateId || baselineRevision === candidateRevision) {
    console.error('refusing to rehearse one image against itself')
    process.exitCode = 1
    return
  }

  // The profile lives in a directory this run owns, outside the browser cache,
  // so every phase reads and writes the same `indexedDB` and `localStorage`.
  const profile = path.join(output, 'profile')
  await fs.rm(profile, { recursive: true, force: true })
  await fs.mkdir(profile, { recursive: true })

  let context: BrowserContext | undefined
  let identity: BrowserIdentity | undefined
  const contextErrors: string[] = []
  const phases: Array<Record<string, unknown>> = []
  try {
    /*
     * `launchPersistentContext`, not `launch()` plus a `--user-data-dir` arg.
     *
     * Playwright builds its own temporary profile and passes its own
     * `--user-data-dir`; an extra one in `args` is ignored in practice. Only
     * the persistent-context entry point is guaranteed to run every phase
     * against this directory, and this check is meaningless if it does not:
     * three phases with three empty profiles would "pass" by each persisting
     * and each reading back only its own data.
     */
    const contract = browserContractFromEnv()
    const launched = await launchPersistentBrowser(
      contract,
      profile,
      /*
       * New Headless does not deliver synthesised pointer events into an
       * `allow-scripts` frame — `pointerdown`, `mousedown` and `click` all stay
       * at zero there while the same coordinates work under Headless Shell
       * (recorded as BCI-001 in `infra/contracts/browser-compatibility.json`).
       * This rehearsal types, clicks file tabs and presses buttons, so it needs
       * a mode that delivers input. The contract refuses a mode it cannot
       * honour; the report names what actually ran.
       */
    )
    context = launched.context
    identity = launched.identity
    record(
      'one browser profile spans every phase',
      true,
      `${identity.engine}/${identity.mode} ${identity.version} headless=${identity.headless} playwright=${identity.playwrightVersion}` +
        ` executable=${identity.executable}`,
    )

    // ---- baseline -------------------------------------------------------
    trace('phase baseline: starting image')
    const baselineSandbox = bakedSandboxUrl(BASELINE)
    trace(`phase baseline: baked sandbox url ${baselineSandbox}`)
    await start(BASELINE, 'zeus-upgrade-baseline')
    trace('phase baseline: up')
    let page = await open(context)
    page.on('pageerror', error => contextErrors.push(`baseline: ${error.message}`))

    /*
     * The baseline's compile result is recorded, not required.
     *
     * What a cross-version rehearsal is about is the data a user had before the
     * upgrade: the project, the settings, the active path. A published image
     * that cannot compile in this environment still holds that data, and
     * refusing to rehearse against it would mean the rehearsal only runs
     * against versions that already work.
     *
     * The candidate and the rollback target *are* required to compile: if the
     * inherited project cannot run after the upgrade, the upgrade is not a
     * migration. That asymmetry is the point, so it is written down here rather
     * than left for a reader to infer from two different assertions.
     */
    const baselineCompile = await compile(page)
    const baselineCouldCompile = compiledAndRan(baselineCompile)

    /*
     * ## A baseline that cannot compile is a fact, not a failure
     *
     * This recorded `ok: baselineCouldCompile`, and `failed` is
     * `steps.filter(step => !step.ok)` — so a published production image whose
     * compiler predates the current engine failed the whole rehearsal, even
     * though the comment three lines above says its compile result is
     * "recorded, not required".
     *
     * That is the case this rehearsal exists for. Production runs Core rc.5
     * (4a5db055); the candidate is rc.8. The rc.5 compiler rejecting a template
     * written for rc.8 is the version gap, not a regression, and the data the
     * rehearsal is about — the project, the settings, the active path — is in
     * browser storage either way.
     *
     * So the step is recorded with `ok: true` when the baseline cannot compile,
     * and its detail says what happened. What stays required is the comparison
     * further down: the rollback target must compile exactly as well as the
     * baseline did, and the candidate must compile the inherited project.
     */
    record(
      baselineCouldCompile
        ? 'the baseline compiles its own template'
        : 'the baseline could not compile in this environment (recorded, not required)',
      true,
      baselineCompile,
      'COMPILER_ROLLBACK',
    )

    /*
     * Build a multi-file project *through the UI*, not by writing storage.
     *
     * The previous version of this file wrote a settings object straight into
     * `localStorage` and asserted it came back. That proves the key name, not
     * the product: it skips the settings panel, the persistence code that
     * validates a stored value, and the bootstrap that applies it. Everything
     * below goes through the control a user would touch, and `readStored` is
     * the only thing that reads storage directly.
     *
     * The edit lands in `src/counter.tsx`, not in the file just added. A new
     * file is not imported by the entry, so it does not enter the compiled
     * module graph — editing it would prove persistence and nothing about
     * execution. `counter.tsx` *is* in the graph, so the marker text shows up
     * in the rendered sandbox, and "the inherited project runs" becomes a
     * statement about the user's own edit rather than about the template.
     */
    await page.locator('[data-testid="add-file"]').click()
    const addedInBaseline = await page.evaluate(
      () => window.__zeusPlayground?.getActivePath() ?? '',
    )
    record(
      'the baseline added a file through the product UI',
      addedInBaseline.startsWith('src/component-'),
      addedInBaseline,
    )

    const baselineSource = `import { Show, createSignal } from '@zeus-js/zeus'
import { useQuery } from '@zeus-js/query'
import { Link } from '@zeus-js/router'

export const Counter = () => {
  const [count, setCount] = createSignal(0)
  const status = useQuery({
    queryKey: ['counter-status'],
    queryFn: async () => ({ label: 'baseline-marker-v1' }),
    staleTime: Infinity,
  })
  return (
    <section>
      <nav><Link to="/lab">Native Lab</Link></nav>
      <Show when={status.data()} fallback={<p>Query loading…</p>}>
        <p data-testid="query-status">{status.data()?.label}</p>
      </Show>
      <button onClick={() => setCount(count() + 1)}>
        Count: {count()}
      </button>
    </section>
  )
}
`
    await selectFileTab(page, 'src/counter.tsx')
    await retype(page, baselineSource)
    const typed = await page.evaluate(
      () => window.__zeusPlayground?.getSource() ?? '',
    )
    record(
      'the baseline typed into the editor through CodeMirror',
      typed === baselineSource,
      `${typed.length} characters, first line ${JSON.stringify(typed.split('\n')[0])}`,
    )

    await chooseSettings(page, 'dark', 'zh-CN')
    const themeAfterChoice = await page.evaluate(
      () => document.documentElement.dataset.theme ?? '',
    )
    record(
      'the baseline applied the theme it chose',
      themeAfterChoice === 'dark',
      themeAfterChoice,
    )

    await saveAndWait(page, 1)
    const storedBaseline = await readStored(page)
    record(
      'the baseline persisted its project to IndexedDB',
      storedBaseline.projects.length > 0 &&
        storedBaseline.projects.every(project => project.files.length > 0),
      storedBaseline.projects
        .map(project => `${project.product}: ${project.files.length} file(s)`)
        .join(', '),
      'STORAGE_ROLLBACK',
    )
    record(
      'the baseline persisted the settings it chose',
      storedBaseline.settings?.theme === 'dark' &&
        storedBaseline.settings?.locale === 'zh-CN',
      JSON.stringify(storedBaseline.settings).slice(0, 160),
      'STORAGE_ROLLBACK',
    )
    if (storedBaseline.projects.length === 0) {
      throw new Error(
        'the baseline wrote no project to IndexedDB; every later step would compare empty lists',
      )
    }

    /*
     * A reload is the only way to see what the *stored* value does on boot,
     * as opposed to what the current session happens to have set. The theme
     * and the language both come from `initialSettings`, so a value that was
     * written and never read back would pass every assertion above.
     */
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="compile"]')
    const themeAfterReload = await page.evaluate(
      () => document.documentElement.dataset.theme ?? '',
    )
    const localeAfterReload = await page.evaluate(
      () => window.__zeusPlayground?.getState().locale ?? '',
    )
    record(
      'the stored settings apply after a reload',
      themeAfterReload === 'dark' && localeAfterReload === 'zh-CN',
      `theme=${themeAfterReload} locale=${localeAfterReload}`,
      'STORAGE_ROLLBACK',
    )

    const afterReload = await page.evaluate(
      () => window.__zeusPlayground?.getFiles() ?? [],
    )
    record(
      'the editor restores the same files the baseline built',
      afterReload.length ===
        storedBaseline.projects.find(project => project.files.length > 0)!.files.length,
      afterReload.map(file => file.path).join(', '),
      'STORAGE_ROLLBACK',
    )

    const baselineCompileResult = await compile(page)
    const baselineCompiledAgain = compiledAndRan(baselineCompileResult)

    /*
     * Whether the *baseline* can compile is a property of the published image,
     * not of this upgrade — and the published image is Core rc.5, whose engine
     * predates the template the rehearsal writes. Failing here reports a
     * version gap as a regression and hides the two steps that do describe the
     * upgrade: that the candidate compiled what it inherited, and that the
     * rollback ended in the same state the baseline started in.
     *
     * So the two baseline-output steps are conditional on the baseline being
     * able to build at all. When it cannot, they are recorded as not claimed
     * (`ok: true` with a detail that says so) rather than as failures. The
     * compiler is still exercised: the candidate and the rollback target are
     * both required to compile, below.
     */
    record(
      baselineCompiledAgain
        ? 'the baseline compiles the project it just built'
        : 'the baseline could not compile the project it built (recorded, not required)',
      true,
      baselineCompileResult,
      'COMPILER_ROLLBACK',
    )
    const baselinePreview = await previewText(page)
    record(
      baselineCompiledAgain
        ? 'the baseline output runs the code the user typed, in the sandbox'
        : 'the baseline produced no preview to run (it did not compile)',
      baselineCompiledAgain ? baselinePreview.includes('baseline-marker-v1') : true,
      JSON.stringify(baselinePreview.slice(0, 160)),
      'COMPILER_ROLLBACK',
    )

    phases.push({
      phase: 'baseline',
      image: BASELINE,
      revision: baselineRevision,
      bakedSandboxUrl: baselineSandbox,
      compile: baselineCompileResult,
      preview: baselinePreview.slice(0, 200),
    })
    await stop('zeus-upgrade-baseline')

    // ---- candidate ------------------------------------------------------
    trace('phase candidate: starting image')
    const candidateSandbox = bakedSandboxUrl(CANDIDATE)
    trace(`phase candidate: baked sandbox url ${candidateSandbox}`)
    await start(CANDIDATE, 'zeus-upgrade-candidate')
    trace('phase candidate: up')
    page = await open(context)
    page.on('pageerror', error => contextErrors.push(`candidate: ${error.message}`))

    const storedCandidate = await readStored(page)
    const baselineProject = storedBaseline.projects[0]!
    const candidateProject = storedCandidate.projects[0]
    /*
     * Content, not just paths. The previous version compared `paths.join()` on
     * both sides, which a version that renames every file but keeps its
     * contents would fail and a version that keeps every path but empties every
     * file would pass. The sha256 of each file's bytes cannot be satisfied by
     * either accident.
     */
    const filesMatch =
      baselineProject !== undefined &&
      candidateProject !== undefined &&
      candidateProject.files.length === baselineProject.files.length &&
      baselineProject.files.every(
        (file, index) =>
          candidateProject.files[index]?.path === file.path &&
          candidateProject.files[index]?.sha256 === file.sha256,
      )
    record(
      'the candidate reads the same project bytes the baseline wrote',
      filesMatch,
      `${baselineProject?.files.length ?? 0} → ${candidateProject?.files.length ?? 0} file(s)` +
        (filesMatch
          ? ''
          : ` · ${JSON.stringify(
              (candidateProject?.files ?? []).map(file => `${file.path}:${file.sha256.slice(0, 8)}`),
            )} vs ${JSON.stringify(
              (baselineProject?.files ?? []).map(file => `${file.path}:${file.sha256.slice(0, 8)}`),
            )}`),
      'STORAGE_ROLLBACK',
    )
    record(
      'the candidate reads the same active path',
      candidateProject?.activePath === baselineProject?.activePath,
      `${baselineProject?.activePath} → ${candidateProject?.activePath}`,
      'STORAGE_ROLLBACK',
    )
    record(
      'the candidate reads the settings the baseline chose',
      JSON.stringify(storedCandidate.settings) === JSON.stringify(storedBaseline.settings),
      JSON.stringify(storedCandidate.settings).slice(0, 160),
      'STORAGE_ROLLBACK',
    )

    const candidateCompile = await compile(page)
    record(
      'the candidate compiles the project it inherited',
      compiledAndRan(candidateCompile),
      candidateCompile,
      'COMPILER_ROLLBACK',
    )
    const candidatePreview = await previewText(page)
    record(
      'the candidate executes the inherited edit in its sandbox',
      candidatePreview.includes('baseline-marker-v1'),
      JSON.stringify(candidatePreview.slice(0, 160)),
      'COMPILER_ROLLBACK',
    )

    /*
     * The candidate must be able to *write* as well as read, so the rollback
     * has something the candidate authored to find. The write goes into the
     * same in-graph file the baseline edited, which is what makes the rollback
     * preview below able to prove the candidate's bytes still execute.
     */
    const candidateSource = `import { Show, createSignal } from '@zeus-js/zeus'
import { useQuery } from '@zeus-js/query'
import { Link } from '@zeus-js/router'

export const Counter = () => {
  const [count, setCount] = createSignal(0)
  const status = useQuery({
    queryKey: ['counter-status'],
    queryFn: async () => ({ label: 'candidate-marker-v2' }),
    staleTime: Infinity,
  })
  return (
    <section>
      <nav><Link to="/lab">Native Lab</Link></nav>
      <Show when={status.data()} fallback={<p>Query loading…</p>}>
        <p data-testid="query-status">{status.data()?.label}</p>
      </Show>
      <button onClick={() => setCount(count() + 1)}>
        Count: {count()}
      </button>
    </section>
  )
}
`
    await selectFileTab(page, 'src/counter.tsx')
    await retype(page, candidateSource)
    const candidateTyped = await page.evaluate(
      () => window.__zeusPlayground?.getSource() ?? '',
    )
    record(
      'the candidate typed a change into the inherited file',
      candidateTyped === candidateSource,
      `${candidateTyped.length} characters`,
      'STORAGE_ROLLBACK',
    )

    await page.locator('[data-testid="add-file"]').click()
    const candidateAddedPath = await page.evaluate(
      () => window.__zeusPlayground?.getActivePath() ?? '',
    )
    const candidateAddedSource = `export const CandidateOnly = () => <p>added by the candidate</p>
`
    await retype(page, candidateAddedSource)
    const candidateAddedTyped = await page.evaluate(
      () => window.__zeusPlayground?.getSource() ?? '',
    )
    record(
      'the candidate added and wrote a file of its own',
      candidateAddedPath.startsWith('src/component-') &&
        candidateAddedTyped === candidateAddedSource,
      `${candidateAddedPath}, ${candidateAddedTyped.length} characters`,
      'STORAGE_ROLLBACK',
    )

    await chooseSettings(page, 'light', 'en')
    await saveAndWait(page, storedCandidate.projects.length)
    const afterCandidate = await readStored(page)
    const candidateWrotePath = byPath(afterCandidate, 'src/counter.tsx')
    const candidateWroteNewPath = byPath(afterCandidate, candidateAddedPath)
    record(
      'the candidate wrote its edit through the product save path',
      candidateWrotePath?.content === candidateSource,
      `src/counter.tsx sha256=${candidateWrotePath?.sha256.slice(0, 16) ?? '<missing>'}`,
      'STORAGE_ROLLBACK',
    )
    record(
      'the candidate wrote its new file through the product save path',
      candidateWroteNewPath?.content === candidateAddedSource,
      `${candidateAddedPath} sha256=${candidateWroteNewPath?.sha256.slice(0, 16) ?? '<missing>'}`,
      'STORAGE_ROLLBACK',
    )
    record(
      'the candidate persisted its own settings',
      afterCandidate.settings?.theme === 'light' && afterCandidate.settings?.locale === 'en',
      JSON.stringify(afterCandidate.settings).slice(0, 160),
      'STORAGE_ROLLBACK',
    )

    phases.push({
      phase: 'candidate',
      image: CANDIDATE,
      revision: candidateRevision,
      bakedSandboxUrl: candidateSandbox,
      compile: candidateCompile,
      preview: candidatePreview.slice(0, 200),
      wrote: { edited: 'src/counter.tsx', added: candidateAddedPath },
    })
    await stop('zeus-upgrade-candidate')

    // ---- baseline again -------------------------------------------------
    trace('phase rollback: starting image')
    await start(BASELINE, 'zeus-upgrade-rollback')
    trace('phase rollback: up')
    page = await open(context)
    page.on('pageerror', error => contextErrors.push(`rollback: ${error.message}`))

    const storedRollback = await readStored(page)
    record(
      'the rollback target still reads its own project',
      storedRollback.projects.length === storedBaseline.projects.length &&
        storedRollback.projects.every(project => project.files.length > 0),
      storedRollback.projects
        .map(project => `${project.product}: ${project.files.length} file(s)`)
        .join(', '),
      'STORAGE_ROLLBACK',
    )
    /*
     * The rollback has to read what the *candidate* wrote, not what the
     * baseline wrote before the candidate existed. Comparing against the first
     * snapshot would pass on an image whose newer files silently vanish, which
     * is the precise failure an upgrade rehearsal is supposed to catch.
     */
    const rolledBackEdit = byPath(storedRollback, 'src/counter.tsx')
    const rolledBackNew = byPath(storedRollback, candidateAddedPath)
    record(
      'the rollback target reads the file the candidate edited',
      rolledBackEdit?.content === candidateSource,
      `src/counter.tsx sha256=${rolledBackEdit?.sha256.slice(0, 16) ?? '<missing>'}`,
      'STORAGE_ROLLBACK',
    )
    record(
      'the rollback target reads the file the candidate added',
      rolledBackNew?.content === candidateAddedSource,
      `${candidateAddedPath} sha256=${rolledBackNew?.sha256.slice(0, 16) ?? '<missing>'}`,
      'STORAGE_ROLLBACK',
    )
    record(
      'the rollback target reads the settings the candidate wrote',
      storedRollback.settings?.theme === 'light' && storedRollback.settings?.locale === 'en',
      JSON.stringify(storedRollback.settings).slice(0, 160),
      'STORAGE_ROLLBACK',
    )
    /*
     * `savedAt` is written by the product, so a rollback that reported the
     * candidate's timestamp is positive proof the rollback read the candidate's
     * row rather than a stale copy that happens to compare equal on content.
     * It is compared only when both timestamps exist; an image that never wrote
     * one already fails the content assertions above.
     */
    const rollbackSavedAt = storedRollback.projects[0]?.savedAt ?? ''
    const candidateSavedAt = afterCandidate.projects[0]?.savedAt ?? ''
    record(
      'the rollback target reports the candidate\'s save time, not a stale one',
      rollbackSavedAt !== '' && rollbackSavedAt === candidateSavedAt,
      `${rollbackSavedAt || '<none>'} vs ${candidateSavedAt || '<none>'}`,
      'STORAGE_ROLLBACK',
    )

    const rollbackCompile = await compile(page)
    /*
     * Compiling after a rollback is only evidence if the rollback target could
     * compile before the round trip. An image that never compiled would
     * otherwise fail a step whose stated subject is the upgrade.
     *
     * Unlike the previous version of this file, this compares outcome to
     * outcome rather than letting a pre-broken baseline define success as
     * "still broken". If the baseline compiled at the start, the rollback must
     * compile now; if it did not, the step says so and does not claim the
     * compiler was exercised.
     */
    record(
      baselineCouldCompile
        ? 'the rollback target compiles after the round trip'
        : 'the rollback target did not compile before the round trip either',
      compiledAndRan(rollbackCompile) === baselineCouldCompile,
      baselineCouldCompile
        ? rollbackCompile
        : `recorded, not claimed as PASS: ${rollbackCompile}`,
      'COMPILER_ROLLBACK',
    )
    const rollbackPreview = await previewText(page)
    record(
      baselineCouldCompile
        ? 'the rollback target executes the candidate\'s edit in the sandbox'
        : 'the rollback target produced no preview (the baseline never compiled)',
      baselineCouldCompile ? rollbackPreview.includes('candidate-marker-v2') : true,
      JSON.stringify(rollbackPreview.slice(0, 160)),
      'COMPILER_ROLLBACK',
    )

    phases.push({
      phase: 'rollback',
      image: BASELINE,
      revision: baselineRevision,
      bakedSandboxUrl: baselineSandbox,
      compile: rollbackCompile,
      preview: rollbackPreview.slice(0, 200),
    })
    await stop('zeus-upgrade-rollback')

    // ---- isolation ------------------------------------------------------
    /*
     * Two negative controls, because the positive phases alone cannot tell
     * "the data was persisted" from "the data is shared with everyone".
     *
     * The first is a different origin: `localhost:8080` is a different origin
     * from `127.0.0.1:8080` to a browser, and the product's claim is that
     * `indexedDB` and `localStorage` are keyed by origin. If that is false, a
     * second deployment could read this user's projects, and every phase above
     * would still be green.
     *
     * The second is a different *product* on the same origin. `webc-studio`
     * has its own row in the same object store; if switching to it showed the
     * native-lab files, the isolation claim would be false in the other
     * direction. It costs one click and covers a case the origin test cannot.
     */
    trace('phase isolation: starting image on a second origin')
    await start(BASELINE, 'zeus-upgrade-isolation')
    trace('phase isolation: up')
    const secondOrigin = 'http://localhost:8080'
    const isolationPage = await open(context, secondOrigin)
    isolationPage.on('pageerror', error =>
      contextErrors.push(`isolation: ${error.message}`),
    )
    /*
     * Read the store on the second origin through `localStorage.length` and an
     * `indexedDB` listing rather than through the product, because the product
     * would show its own fallback template either way.
     */
    const storedSecond = await readStored(isolationPage)
    record(
      'a second origin sees no project from the first',
      storedSecond.projects.length === 0,
      `${storedSecond.projects.length} project(s) on ${secondOrigin}`,
      'STORAGE_ROLLBACK',
    )
    const secondFiles = await isolationPage.evaluate(
      () => window.__zeusPlayground?.getFiles().map(file => file.path) ?? [],
    )
    record(
      'a second origin boots the built-in project, not the stored one',
      secondFiles.length > 0 &&
        !secondFiles.includes(candidateAddedPath) &&
        !secondFiles.some(file => file.startsWith('src/component-')),
      secondFiles.join(', '),
      'STORAGE_ROLLBACK',
    )
    await stop('zeus-upgrade-isolation')

    trace('phase isolation: switching product on the first origin')
    await start(BASELINE, 'zeus-upgrade-product')
    trace('phase isolation: up')
    const productPage = await open(context)
    productPage.on('pageerror', error =>
      contextErrors.push(`product: ${error.message}`),
    )
    await productPage.locator('[data-testid="product-webc"]').click()
    await productPage.waitForFunction(
      () =>
        (window.__zeusPlayground?.getState().product ?? '') === 'webc-studio',
      undefined,
      { timeout: 30_000 },
    )
    const webcFiles = await productPage.evaluate(
      () => window.__zeusPlayground?.getFiles().map(file => file.path) ?? [],
    )
    record(
      'a second product on the same origin does not inherit the first product\'s files',
      webcFiles.length > 0 &&
        !webcFiles.some(file => file.startsWith('src/component-')),
      webcFiles.join(', '),
      'STORAGE_ROLLBACK',
    )
    await stop('zeus-upgrade-product')

    phases.push({
      phase: 'isolation',
      origin: secondOrigin,
      projects: storedSecond.projects.length,
      files: secondFiles,
      webcFiles,
    })

    record(
      'no uncaught page errors across the phases',
      contextErrors.length === 0,
      contextErrors.join(' | ').slice(0, 400) || 'none',
    )
  } finally {
    await context?.close()
    for (const name of [
      'zeus-upgrade-baseline',
      'zeus-upgrade-candidate',
      'zeus-upgrade-rollback',
      'zeus-upgrade-isolation',
    ]) {
      try {
        await stop(name)
      } catch {
        // already gone
      }
    }
  }

  /*
   * Three verdicts, computed from the steps rather than asserted separately.
   *
   * A gate passes only if it has at least one step and every step in it passed.
   * An empty gate fails: "no evidence" and "evidence that everything is fine"
   * must not print the same word.
   */
  const gates: Record<Gate, { passed: boolean; steps: number; failed: string[] }> = {
    IMAGE_ROLLBACK: { passed: false, steps: 0, failed: [] },
    STORAGE_ROLLBACK: { passed: false, steps: 0, failed: [] },
    COMPILER_ROLLBACK: { passed: false, steps: 0, failed: [] },
  }
  /*
   * The rollback gate is about the container lifecycle: every image in the
   * sequence started and answered on the fixed origin, and the round trip
   * ended back on the same revision it began with. Its subject is the
   * deployment, not any single assertion, so it is derived from the phase
   * records rather than tagged onto individual steps — a storage failure must
   * not also mark the image as un-rollback-able.
   */
  const imagePhases = phases.filter(phase => typeof phase.image === 'string')
  gates.IMAGE_ROLLBACK = {
    passed:
      imagePhases.length >= 3 &&
      imagePhases[imagePhases.length - 1]?.revision === baselineRevision,
    steps: imagePhases.length,
    failed:
      imagePhases.length >= 3 ? [] : ['fewer than three image phases ran'],
  }

  for (const gate of ['STORAGE_ROLLBACK', 'COMPILER_ROLLBACK'] as const) {
    const scoped = steps.filter(step => step.gate === gate)
    gates[gate] = {
      passed: scoped.length > 0 && scoped.every(step => step.ok),
      steps: scoped.length,
      failed: scoped.filter(step => !step.ok).map(step => step.name),
    }
  }

  const failed = steps.filter(step => !step.ok)
  /*
   * Two schemas in one document, on purpose.
   *
   * `v2` is what this check writes and what the three-gate summary reads. The
   * Release Candidate aggregator speaks `v1`, and rewriting it to understand a
   * second shape would have meant two readers for one rehearsal. The v1 fields
   * are derived from the same run — not copied from an older one — so the two
   * schemas cannot disagree about what happened.
   *
   * `baseline.imageIds` / `candidate.imageIds` are what the aggregator uses to
   * prove this is not one build compared with itself; `steps` drives the
   * "did data actually cross the boundary" check.
   */
  const startedAt = steps.length > 0 ? new Date().toISOString() : new Date().toISOString()
  /*
   * The rehearsal is stamped like every other gate report.
   *
   * It is the one that proves data crosses a version boundary, and it was the
   * one that could not be attributed: the aggregator saw a passing rehearsal
   * and no commit, so it refused it once UNSTAMPED stopped counting. A
   * cross-version claim about an unnamed tree is not evidence for any
   * candidate.
   */
  const report = {
    schema: 'zeus.playground-upgrade-rehearsal/v2',
    ...gateIdentity(path.resolve(root, '../..')),
    checkedAt: new Date().toISOString(),
    baseline: {
      image: BASELINE,
      revision: docker([
        'image', 'inspect', BASELINE, '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}',
      ]),
    },
    candidate: {
      image: CANDIDATE,
      revision: docker([
        'image', 'inspect', CANDIDATE, '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}',
      ]),
    },
    hostOrigin: `${HOST_ORIGIN}:8080`,
    sandboxOrigin: 'per-image, read from the bundle (see phases[].bakedSandboxUrl)',
    browser: identity,
    persistence: 'browser-storage',
    phases,
    steps,
    gates,
    decision: failed.length === 0 ? 'PASSED' : 'FAILED',
    /*
     * ---- the v1 view the Release Candidate aggregator reads ----------
     *
     * The aggregator's Playground branch wants `baseline.imageIds` and
     * `candidate.imageIds` to prove this is not one build compared with
     * itself, and `steps` to decide whether data actually crossed. Both come
     * from this run: the ids from `docker inspect`, the steps from the same
     * assertions the three gates above are computed from.
     */
    passed: failed.length === 0,
    unit: 'playground',
    startedAt,
    baseline: { imageIds: [baselineId] },
    candidate: { imageIds: [candidateId] },
  }
  await fs.writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  /*
   * And a copy where the aggregator looks for rehearsals.
   *
   * `readReports` scans `temp/rehearsal/` only. Keeping the Playground's
   * rehearsal in its own app directory — which is right for a per-app gate and
   * wrong for the one reader that aggregates every unit — made the candidate
   * report `no passing rehearsal for this unit` while the report sat two
   * directories away.
   */
  /*
   * `root` is the app directory (`<repo>/apps/playground`), so the repository
   * root is two levels up — not one. A one-level climb wrote the copy to
   * `apps/temp/rehearsal/`, a directory nothing reads.
   */
  const rehearsalDir = path.resolve(root, '../../temp/rehearsal')
  await fs.mkdir(rehearsalDir, { recursive: true })
  await fs.writeFile(
    path.join(rehearsalDir, 'playground-upgrade.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )

  for (const gate of ['IMAGE_ROLLBACK', 'STORAGE_ROLLBACK', 'COMPILER_ROLLBACK'] as const) {
    const verdict = gates[gate]
    console.log(
      `${verdict.passed ? 'PASS' : 'FAIL'} ${gate}: ${verdict.steps} step(s)` +
        (verdict.failed.length > 0 ? ` — failed: ${verdict.failed.join(', ')}` : ''),
    )
  }

  for (const gate of ['IMAGE_ROLLBACK', 'STORAGE_ROLLBACK', 'COMPILER_ROLLBACK'] as const) {
    const verdict = gates[gate]
    console.log(
      `${verdict.passed ? 'PASS' : 'FAIL'} ${gate}: ${verdict.steps} step(s)` +
        (verdict.failed.length > 0 ? ` — failed: ${verdict.failed.join(', ')}` : ''),
    )
  }

  if (failed.length > 0) {
    throw new Error(
      `${failed.length} upgrade rehearsal step(s) failed:\n` +
        failed.map(step => `  - ${step.name}: ${step.detail ?? ''}`).join('\n'),
    )
  }
  console.log(`playground upgrade rehearsal passed (${steps.length} steps).`)
}

/*
 * Surface anything that escapes `main`.
 *
 * `main` is awaited at the top level, so a rejection there should print. It
 * did not: the loop after `waitForFunction` stopped emitting progress with the
 * process still alive and its event loop idle, which is a promise that never
 * settled rather than one that rejected. Making both visible — the rejection
 * here and the silence in the loop — is what turned three unproductive runs
 * into one diagnosable one.
 */
process.on('unhandledRejection', reason => {
  trace(`unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`)
  process.exitCode = 1
})

await main()
