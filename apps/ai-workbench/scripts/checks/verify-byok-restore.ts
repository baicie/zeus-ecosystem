/**
 * The browser keeps its data when the container is destroyed and recreated.
 *
 * ## Why this is its own step
 *
 * The BYOK workbench stores everything in the reader's browser: the vault, the
 * provider profiles and the conversations, in IndexedDB keyed by the origin.
 * The container is a static file server with no state at all. So the property
 * a restore has to preserve is not "the image serves the same bytes" — that
 * would be true of a broken restore too — it is "what the reader left in their
 * browser is still there afterwards".
 *
 * That can only be answered by a real browser with a persistent profile:
 *
 *     open the page, create a vault, save a provider, send a message
 *     §recreate§ — the container is destroyed and recreated from the digest
 *     reopen the same profile, unlock with the same passphrase
 *     the conversation is still on the page
 *
 * The second half runs after `restore-byok-baseline.mjs` has replaced the
 * container, which is what makes it a restore check rather than a reload check.
 *
 * ## What it does not do
 *
 * It does not talk to a provider. The message it sends is answered by a local
 * fixture gateway, and the point is that the *browser* kept the thread — not
 * that a model replied. A live provider check is a different question with a
 * different blocker (credentials), and conflating them is how "the page loaded"
 * becomes "the model answered".
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { chromium, type Page } from '@playwright/test'

/*
 * The app root, two levels up from `scripts/checks` — the same convention the
 * other gates in this directory use.
 */
const ROOT = path.resolve(import.meta.dirname, '../..')

const ORIGIN = process.env.ZEUS_BYOK_PERSISTENCE_ORIGIN
const PHASE = process.env.ZEUS_BYOK_PERSISTENCE_PHASE ?? 'write'
const PROFILE = process.env.ZEUS_BYOK_PERSISTENCE_PROFILE
const OUT =
  process.env.ZEUS_BYOK_PERSISTENCE_OUT ?? path.join(ROOT, 'temp', 'deploy', 'production', 'ai')

const PASSPHRASE = 'restore rehearsal passphrase'
/*
 * The fixture gateway's default key.
 *
 * `startMockGateway` accepts one key unless told otherwise, and this script has
 * no reason to configure a different one — naming the same value here is what
 * makes the write phase's request authenticated rather than a 401 the page
 * would render as an error the check might mistake for a slow model.
 */
const GATEWAY_KEY = 'mock-key-0123456789'
const THREAD_MARKER = 'persistence rehearsal message'
const PROFILE_NAME = 'Persistence fixture'

/**
 * The provider the page is pointed at.
 *
 * A `data:`-free, deterministic endpoint would be ideal; what is used instead
 * is the fixture gateway this repository already ships for the BYOK gate, whose
 * reply is `echo: <prompt>`. It is started by the caller of `write` and is not
 * needed by `read`, because the check after the restore is about IndexedDB
 * having the thread, not about the network.
 */
async function startGateway() {
  const { startMockGateway } = await import('./support/mock-gateway')
  /*
   * A fixed port, because the container's CSP has to name this origin before
   * the gateway exists.
   *
   * `ZEUS_BYOK_CONNECT_SRC` is baked into the nginx config when the container
   * starts, so a gateway on an ephemeral port would always be blocked —
   * correctly, and for a reason that has nothing to do with the restore. The
   * port is a parameter of the rehearsal, and the caller that starts the
   * container uses the same value.
   */
  return startMockGateway({ port: Number(process.env.ZEUS_BYOK_PERSISTENCE_GATEWAY_PORT ?? 19599) })
}

function fail(message: string, extra?: string): void {
  console.error(`FAIL: ${message}`)
  if (extra) console.error(extra)
  process.exitCode = 1
}

async function write(page: Page) {
  /*
   * The gateway has to outlive this phase: the `read` half does not contact it,
   * but the write half sends one message through it.
   */
  const gateway = await startGateway()
  try {
    await page.goto(ORIGIN!)
    await page.getByTestId('model-picker').click()
    await page.getByTestId('mode-byok').click()
    await page.getByTestId('byok-chat').waitFor()

    await page.getByTestId('open-settings').click()
    await page.getByTestId('settings-page').waitFor()
    await page.getByTestId('vault-setup').click()
    await page.getByTestId('vault-field-passphrase').fill(PASSPHRASE)
    await page.getByTestId('vault-field-confirm').fill(PASSPHRASE)
    await page.getByTestId('vault-form').getByRole('button').first().click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="vault-state"]')?.getAttribute('data-status') ===
        'unlocked',
      null,
      { timeout: 15_000 },
    )

    await page.getByTestId('provider-add').click()
    await page.getByTestId('provider-form').waitFor({ timeout: 10_000 })
    await page.getByTestId('provider-field-name').fill(PROFILE_NAME)
    await page.getByTestId('provider-field-baseUrl').fill(gateway.origin)
    await page.getByTestId('provider-field-apiKey').fill(GATEWAY_KEY)
    await page.getByTestId('provider-field-model').fill('mock-echo')
    await page.getByTestId('provider-save').click()
    await page.waitForTimeout(1200)
    await page.getByTestId('settings-back').click()

    await page.getByTestId('byok-input').fill(THREAD_MARKER)
    await page.getByTestId('byok-send').click()
    await page.waitForFunction(
      (marker: string) => {
        const view = document.querySelector('[data-testid="byok-thread"]')
        return view?.textContent?.includes(`echo: ${marker}`) === true
      },
      THREAD_MARKER,
      { timeout: 20_000 },
    )
    return { ok: true, gateway: gateway.origin }
  } finally {
    await gateway.close()
  }
}

/**
 * Reads the state a restore must preserve.
 *
 * `vault`, `thread` and `providerProfile` are the three independent facts.
 * They are returned as booleans under `checked` so the caller can assert that
 * the *read* found all three and the *fresh* profile found none. Returning a
 * status string alone made a missing provider profile look like a pass in the
 * previous version.
 */
async function read(page: Page) {
  await page.goto(ORIGIN!)
  await page.getByTestId('model-picker').click()
  await page.getByTestId('mode-byok').click()
  await page.getByTestId('byok-chat').waitFor()

  /*
   * The vault is locked on a fresh page load by design, so the reader has to
   * unlock it — and the passphrase they typed before the restore has to be the
   * one that opens it. That is a stronger statement than "the bytes are still
   * there": it is the same secret, against the same vault, after a new
   * container.
   *
   * `vault-unlock` opens a form whose single field is `vault-field-passphrase`
   * — the same testid the setup form uses, because both go through
   * `promptForm`. The unlock call is the `vault-actions` submit button.
   */
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-page').waitFor()
  /*
   * `vault.refresh()` is asynchronous: the panel paints `empty` first and
   * replaces it when IndexedDB answers. Reading the attribute once, right
   * after the page appears, can therefore see `empty` for a vault that is
   * about to report `locked` — which made a real, persisted vault look lost.
   * Wait for the settled state this check is about.
   */
  const state = await page
    .waitForFunction(
      () => {
        const status = document
          .querySelector('[data-testid="vault-state"]')
          ?.getAttribute('data-status')
        return status === 'locked' || status === 'unlocked' ? status : null
      },
      null,
      { timeout: 15_000 },
    )
    .then(handle => handle.jsonValue() as Promise<string>)
    .catch(() => null)
  let vault = state === 'unlocked'
  if (state === 'locked') {
    await page.getByTestId('vault-unlock').click()
    await page.getByTestId('vault-field-passphrase').waitFor({ timeout: 10_000 })
    await page.getByTestId('vault-field-passphrase').fill(PASSPHRASE)
    await page.getByTestId('vault-form').getByRole('button').first().click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="vault-state"]')?.getAttribute('data-status') ===
        'unlocked',
      null,
      { timeout: 15_000 },
    )
    vault = true
  }

  /*
   * The provider list is rendered from IndexedDB and is independent of the
   * vault being unlocked. Wait for the asynchronous load, then assert the
   * profile saved before the restart is really there.
   */
  const providerProfile = await page
    .waitForFunction(
      (name: string) =>
        document
          .querySelector('[data-testid="provider-list"]')
          ?.textContent?.includes(name) === true,
      PROFILE_NAME,
      { timeout: 15_000 },
    )
    .then(() => true)
    .catch(() => false)
  const providerList = await page
    .getByTestId('provider-list')
    .textContent()
    .catch(() => null)
  await page.getByTestId('settings-back').click()

  const thread = await page
    .waitForFunction(
      (marker: string) => {
        const view = document.querySelector('[data-testid="byok-thread"]')
        return view?.textContent?.includes(marker) === true
      },
      THREAD_MARKER,
      { timeout: 15_000 },
    )
    .then(() => true)
    .catch(() => false)

  const checked = { vault, thread, providerProfile }
  return {
    ok: checked.vault && checked.thread && checked.providerProfile,
    checked,
    expected: 'preserved',
    vaultStateAtLoad: state,
    providerList,
    profileName: PROFILE_NAME,
  }
}

/**
 * A profile that never visited this origin before is the negative control.
 *
 * If the read assertions pass on a fresh profile too, they are not measuring
 * restoration at all. This probe must see an empty vault, no saved provider
 * and no rehearsal thread.
 */
async function fresh(page: Page) {
  await page.goto(ORIGIN!)
  await page.getByTestId('model-picker').click()
  await page.getByTestId('mode-byok').click()
  await page.getByTestId('byok-chat').waitFor()

  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-page').waitFor()
  /*
   * The same asynchronous first paint as `read`. A fresh profile must settle
   * on `empty`; `null` means the state never rendered and is not a conclusion
   * about the vault's absence.
   */
  const state = await page
    .waitForFunction(
      () => {
        const status = document
          .querySelector('[data-testid="vault-state"]')
          ?.getAttribute('data-status')
        return status === 'locked' || status === 'unlocked' || status === 'empty'
          ? status
          : null
      },
      null,
      { timeout: 15_000 },
    )
    .then(handle => handle.jsonValue() as Promise<string>)
    .catch(() => null)
  /*
   * `provider-list` is rendered after IndexedDB finishes loading. Reading it
   * immediately after the settings page paints would make an empty list mean
   * "not loaded yet" rather than "no provider", which is exactly the weak
   * negative this probe exists to rule out.
   */
  await page
    .getByTestId('provider-list')
    .waitFor({ timeout: 15_000 })
    .catch(() => null)
  const providerList = await page
    .getByTestId('provider-list')
    .textContent()
    .catch(() => null)
  await page.getByTestId('settings-back').click()
  await page
    .getByTestId('byok-thread')
    .waitFor({ timeout: 15_000 })
    .catch(() => null)
  const threadText = await page
    .getByTestId('byok-thread')
    .textContent()
    .catch(() => null)

  const checked = {
    /*
     * Only `locked` and `unlocked` mean a vault exists. A missing attribute
     * (`null`) means the state never loaded; treating that as "vault present"
     * would turn a page that failed to render into a passed negative control.
     */
    vault: state === 'locked' || state === 'unlocked',
    thread: threadText?.includes(THREAD_MARKER) === true,
    providerProfile: providerList?.includes(PROFILE_NAME) === true,
  }
  const conclusive = state !== null && providerList !== null && threadText !== null
  return {
    ok: conclusive && !checked.vault && !checked.thread && !checked.providerProfile,
    checked,
    conclusive,
    expected: 'absent',
    vaultStateAtLoad: state,
    providerList,
    profileName: PROFILE_NAME,
  }
}

async function main() {
  if (!ORIGIN) return fail('ZEUS_BYOK_PERSISTENCE_ORIGIN is not set')
  if (!PROFILE) return fail('ZEUS_BYOK_PERSISTENCE_PROFILE is not set')
  if (!['write', 'read', 'fresh'].includes(PHASE)) {
    return fail(`ZEUS_BYOK_PERSISTENCE_PHASE is ${PHASE}; expected write, read or fresh`)
  }
  mkdirSync(path.dirname(path.join(OUT, 'x')), { recursive: true })
  if (PHASE === 'write') rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(PROFILE, { recursive: true })

  const context = await chromium.launchPersistentContext(PROFILE, { headless: true })
  const page = await context.newPage()
  try {
    const outcome =
      PHASE === 'write'
        ? await write(page)
        : PHASE === 'read'
          ? await read(page)
          : await fresh(page)
    writeFileSync(
      path.join(OUT, `browser-persistence-${PHASE}.json`),
      `${JSON.stringify({ at: new Date().toISOString(), origin: ORIGIN, phase: PHASE, ...outcome }, null, 2)}\n`,
    )
    if (!outcome.ok) {
      return fail(`the ${PHASE} phase did not meet its expectation`, JSON.stringify(outcome))
    }
    console.log(`${PHASE.toUpperCase()}_PASS ${ORIGIN}`)
  } finally {
    await context.close()
  }
}

main().catch(error => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
