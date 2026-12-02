/**
 * BYOK cross-version rehearsal: baseline → candidate → baseline.
 *
 * The browser owns the durable state (vault, provider profiles, conversations),
 * so a version upgrade is only lossless if the candidate can read what the
 * baseline wrote *and* the baseline can read what the candidate wrote. Running
 * one image twice cannot answer either question; this script refuses that.
 *
 * The containers are real, the browser is real and the gateway is the same
 * deterministic fixture used by the BYOK gate. The report is written in the
 * `zeus.ecosystem.ai-rehearsal/v1` shape consumed by `release-candidate.mjs`.
 *
 * Usage:
 *   pnpm --filter @zeus-ecosystem/ai-workbench check:byok-cross-version
 *
 * Optional:
 *   ZEUS_BYOK_BASELINE_IMAGE   old published image (default: 7d439e7)
 *   ZEUS_BYOK_CANDIDATE_IMAGE  candidate image (default: zeus-ai-workbench:local)
 *   ZEUS_BYOK_PRODUCTION_IMAGE current production image, for content comparison
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'

import { chromium, type BrowserContext, type Page } from '@playwright/test'

import { startMockGateway } from './support/mock-gateway'

const APP_ROOT = path.resolve(import.meta.dirname, '../..')
const REPO_ROOT = path.resolve(APP_ROOT, '../..')
/* The release reader scans the repository's `temp/rehearsal`, not the app's. */
const OUT_DIR = path.join(REPO_ROOT, 'temp/rehearsal')
const PROFILE_DIR = path.join(APP_ROOT, 'temp/byok-cross-version-profile')

const BASELINE_IMAGE =
  process.env.ZEUS_BYOK_BASELINE_IMAGE ??
  'ccr.ccs.tencentyun.com/zeus123/ai-workbench:7d439e7'
const CANDIDATE_IMAGE =
  process.env.ZEUS_BYOK_CANDIDATE_IMAGE ?? 'zeus-ai-workbench:local'
const PRODUCTION_IMAGE =
  process.env.ZEUS_BYOK_PRODUCTION_IMAGE ??
  'ccr.ccs.tencentyun.com/zeus123/ai-workbench:b7fd3a4'

const PASSPHRASE = 'restore rehearsal passphrase'
const GATEWAY_KEY = 'mock-key-0123456789'
const PROFILE_NAME = 'Persistence fixture'

const BASELINE_MARKER = 'r26 final baseline conversation'
const CANDIDATE_APPEND_MARKER = 'r26 final candidate appended message'
const CANDIDATE_CREATED_MARKER = 'r26 final candidate created conversation'

const RUN_ID = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`
const REPORT_PATH = path.join(OUT_DIR, `byok-cross-version-${RUN_ID}.json`)
const CONTAINER_NAME = `zeus-byok-cross-${RUN_ID}`

interface Step {
  name: string
  ok: boolean
  detail?: string
}

interface StorageSummary {
  bytes: number
  databases: string[]
  conversations: number
  messages: number
}

const steps: Step[] = [
  { name: 'the baseline image and the candidate image are different builds', ok: false },
  { name: 'the baseline persists a vault, a provider and a conversation', ok: false },
  { name: 'the candidate reads the conversation the baseline wrote', ok: false },
  { name: 'the candidate appends to the conversation the baseline wrote', ok: false },
  { name: 'the candidate creates a new conversation', ok: false },
  { name: 'the baseline reads the conversation the candidate appended to', ok: false },
  { name: 'the baseline reads the conversation the candidate created', ok: false },
]

function step(name: string, ok: boolean, detail?: string): void {
  const entry = steps.find(item => item.name === name)
  if (!entry) throw new Error(`unknown step: ${name}`)
  entry.ok = ok
  if (detail) entry.detail = detail
}

function docker(args: readonly string[], options: { allowFailure?: boolean } = {}): string {
  try {
    return execFileSync('docker', [...args], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    if (options.allowFailure) return ''
    const stderr =
      error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : ''
    throw new Error(stderr.trim() || (error instanceof Error ? error.message : String(error)))
  }
}

function imageId(image: string): string {
  return docker(['image', 'inspect', image, '--format', '{{.Id}}'])
}

function imagePlatform(image: string): string {
  return docker(['image', 'inspect', image, '--format', '{{.Os}}/{{.Architecture}}'])
}

function productContentHash(image: string): string {
  return docker([
    'run',
    '--rm',
    '--entrypoint',
    'sh',
    image,
    '-c',
    'cd /usr/share/nginx/html && find . -type f ! -name build-info.json -print0 | sort -z | xargs -0 sha256sum | sha256sum',
  ]).split(/\s+/)[0]
}

function removeContainer(): void {
  docker(['rm', '-f', CONTAINER_NAME], { allowFailure: true })
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3_000) })
      if (response.ok) return
    } catch {
      /* not listening yet */
    }
    await new Promise(done => setTimeout(done, 1_000))
  }
  const logs = docker(['logs', '--tail', '40', CONTAINER_NAME], { allowFailure: true })
  throw new Error(`timed out waiting for ${url}\n${logs}`)
}

async function start(image: string, originPort: number, gatewayOrigin: string): Promise<void> {
  removeContainer()
  docker([
    'run',
    '-d',
    '--name',
    CONTAINER_NAME,
    '-p',
    `127.0.0.1:${originPort}:80`,
    '-e',
    `ZEUS_BYOK_CONNECT_SRC=${gatewayOrigin}`,
    image,
  ])
  await waitForHttp(`http://127.0.0.1:${originPort}/`)
}

async function openByok(page: Page, origin: string): Promise<void> {
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('model-picker').click()
  await page.getByTestId('mode-byok').click()
  await page.getByTestId('byok-chat').waitFor({ timeout: 30_000 })
}

async function unlockVault(page: Page): Promise<void> {
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-page').waitFor({ timeout: 20_000 })
  const state = await page
    .waitForFunction(
      () => {
        const status = document
          .querySelector('[data-testid="vault-state"]')
          ?.getAttribute('data-status')
        return status === 'locked' || status === 'unlocked' ? status : null
      },
      null,
      { timeout: 20_000 },
    )
    .then(handle => handle.jsonValue() as Promise<string>)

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
      { timeout: 20_000 },
    )
  } else if (state !== 'unlocked') {
    throw new Error(`the vault is ${String(state)} instead of locked or unlocked`)
  }

  await page.getByTestId('provider-list').waitFor({ timeout: 20_000 })
  const providers = (await page.getByTestId('provider-list').textContent()) ?? ''
  if (!providers.includes(PROFILE_NAME)) {
    throw new Error(`the provider profile is missing from the list: ${providers}`)
  }
  await page.getByTestId('settings-back').click()
}

async function setupVaultAndProvider(page: Page, gatewayOrigin: string): Promise<void> {
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-page').waitFor({ timeout: 20_000 })
  await page.getByTestId('vault-setup').click()
  await page.getByTestId('vault-field-passphrase').fill(PASSPHRASE)
  await page.getByTestId('vault-field-confirm').fill(PASSPHRASE)
  await page.getByTestId('vault-form').getByRole('button').first().click()
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="vault-state"]')?.getAttribute('data-status') ===
      'unlocked',
    null,
    { timeout: 20_000 },
  )

  await page.getByTestId('provider-add').click()
  await page.getByTestId('provider-form').waitFor({ timeout: 10_000 })
  await page.getByTestId('provider-field-name').fill(PROFILE_NAME)
  await page.getByTestId('provider-field-baseUrl').fill(gatewayOrigin)
  await page.getByTestId('provider-field-apiKey').fill(GATEWAY_KEY)
  await page.getByTestId('provider-field-model').fill('mock-echo')
  await page.getByTestId('provider-save').click()
  await page.waitForTimeout(1_200)
  await page.getByTestId('settings-back').click()
}

async function send(page: Page, marker: string): Promise<void> {
  await page.getByTestId('byok-input').fill(marker)
  await page.getByTestId('byok-send').click()
  await page.waitForFunction(
    text => {
      const thread = document.querySelector('[data-testid="byok-thread"]')
      return thread?.textContent?.includes(`echo: ${text}`) === true
    },
    marker,
    { timeout: 30_000 },
  )
}

async function activeConversationId(page: Page): Promise<string | null> {
  return page.evaluate<string | null>(`(() => {
    const hook = window.__aiWorkbench?.byokActiveConversationId
    if (typeof hook === 'string' && hook.length > 0) return hook
    return document.querySelector('[data-testid="conversation-list"] .wb-conversation-row.is-active')
      ?.getAttribute('data-conversation-id') ?? null
  })()`)
}

async function waitForActiveConversation(page: Page, previous?: string | null): Promise<string> {
  const handle = await page.waitForFunction(
    before => {
      const active = document.querySelector(
        '[data-testid="conversation-list"] .wb-conversation-row.is-active',
      )
      const id = active?.getAttribute('data-conversation-id') ?? null
      return id && id !== before ? id : null
    },
    previous ?? null,
    { timeout: 20_000 },
  )
  return handle.jsonValue() as Promise<string>
}

async function openConversation(page: Page, id: string): Promise<void> {
  const row = page.locator(
    `[data-testid="conversation-list"] .wb-conversation-row[data-conversation-id="${id}"]`,
  )
  await row.waitFor({ timeout: 20_000 })
  await row.locator('.wb-conversation-button').click()
  await page.waitForFunction(
    expected => {
      const active = document.querySelector(
        '[data-testid="conversation-list"] .wb-conversation-row.is-active',
      )
      return active?.getAttribute('data-conversation-id') === expected
    },
    id,
    { timeout: 20_000 },
  )
}

async function threadContains(page: Page, marker: string): Promise<boolean> {
  return page
    .waitForFunction(
      text => {
        const thread = document.querySelector('[data-testid="byok-thread"]')
        return thread?.textContent?.includes(text) === true
      },
      marker,
      { timeout: 20_000 },
    )
    .then(() => true)
    .catch(() => false)
}

async function storageSummary(page: Page): Promise<StorageSummary> {
  /*
   * A string, not a function: `tsx` rewrites function expressions and injects
   * an `__name` helper that exists in Node but not in the page.
   */
  return page.evaluate<StorageSummary>(`(async () => {
    const encoder = new TextEncoder()
    const known = ['zeus-byok-vault', 'zeus-byok-profiles', 'zeus-byok-chat']
    const enumerated =
      typeof indexedDB.databases === 'function'
        ? (await indexedDB.databases())
            .map(database => database.name)
            .filter(name => typeof name === 'string')
        : []
    const databases = [...new Set([...known, ...enumerated])].sort()
    let bytes = 0
    let conversations = 0
    let messages = 0

    for (const name of databases) {
      let database
      try {
        database = await new Promise((resolve, reject) => {
          const request = indexedDB.open(name)
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      } catch {
        continue
      }
      try {
        for (const store of Array.from(database.objectStoreNames)) {
          const records = await new Promise((resolve, reject) => {
            const request = database.transaction(store, 'readonly').objectStore(store).getAll()
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
          for (const record of records) {
            bytes += encoder.encode(JSON.stringify(record)).length
            if (record && typeof record === 'object' && Array.isArray(record.turns)) {
              conversations += 1
              messages += record.turns.length
            }
          }
        }
      } finally {
        database.close()
      }
    }

    for (const storage of [localStorage, sessionStorage]) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (key !== null) bytes += encoder.encode(key + (storage.getItem(key) ?? '')).length
      }
    }

    return { bytes, databases, conversations, messages }
  })()`)
}

async function baselineWrite(page: Page, origin: string, gatewayOrigin: string) {
  await openByok(page, origin)
  await setupVaultAndProvider(page, gatewayOrigin)
  await send(page, BASELINE_MARKER)
  const conversationId = await activeConversationId(page)
  if (!conversationId) throw new Error('the baseline did not expose its conversation id')
  const storage = await storageSummary(page)
  const detail = `${storage.conversations} conversation(s), ${storage.messages} message(s), ${storage.bytes} persisted byte(s)`
  step('the baseline persists a vault, a provider and a conversation', storage.bytes > 0, detail)
  return { conversationId, storage }
}

async function candidateUpgrade(
  page: Page,
  origin: string,
  baselineConversationId: string,
) {
  await openByok(page, origin)
  await unlockVault(page)

  const active = await activeConversationId(page)
  if (active !== baselineConversationId) {
    await openConversation(page, baselineConversationId)
  }
  const forward = await threadContains(page, BASELINE_MARKER)
  step(
    'the candidate reads the conversation the baseline wrote',
    forward,
    forward ? `${baselineConversationId} was readable` : `${baselineConversationId} was not readable`,
  )
  if (!forward) throw new Error('the candidate could not read the baseline conversation')

  await send(page, CANDIDATE_APPEND_MARKER)
  step(
    'the candidate appends to the conversation the baseline wrote',
    await threadContains(page, CANDIDATE_APPEND_MARKER),
    baselineConversationId,
  )

  await page.getByTestId('new-conversation').click()
  const createdId = await waitForActiveConversation(page, baselineConversationId)
  await send(page, CANDIDATE_CREATED_MARKER)
  const created = await threadContains(page, CANDIDATE_CREATED_MARKER)
  step('the candidate creates a new conversation', created, createdId)
  if (!created) throw new Error('the candidate could not create and use a new conversation')

  const storage = await storageSummary(page)
  return { baselineConversationId, createdConversationId: createdId, storage }
}

async function baselineRead(
  page: Page,
  origin: string,
  baselineConversationId: string,
  createdConversationId: string,
) {
  await openByok(page, origin)
  await unlockVault(page)

  await openConversation(page, baselineConversationId)
  const appendVisible = await threadContains(page, CANDIDATE_APPEND_MARKER)
  step(
    'the baseline reads the conversation the candidate appended to',
    appendVisible,
    appendVisible
      ? `${baselineConversationId} contained the candidate marker`
      : `${baselineConversationId} did not contain the candidate marker`,
  )

  await openConversation(page, createdConversationId)
  const createdVisible = await threadContains(page, CANDIDATE_CREATED_MARKER)
  step(
    'the baseline reads the conversation the candidate created',
    createdVisible,
    createdVisible
      ? `${createdConversationId} contained its marker`
      : `${createdConversationId} did not contain its marker`,
  )

  const storage = await storageSummary(page)
  return { appendVisible, createdVisible, storage }
}

function platformSummary(): { host: string; docker: string } {
  return {
    host: `${process.platform}/${process.arch}`,
    docker: docker(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'], {
      allowFailure: true,
    }),
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true })
  mkdirSync(PROFILE_DIR, { recursive: true })
  removeContainer()

  const startedAt = new Date().toISOString()
  const baselineImageId = imageId(BASELINE_IMAGE)
  const candidateImageId = imageId(CANDIDATE_IMAGE)
  const different = baselineImageId !== candidateImageId
  step(
    'the baseline image and the candidate image are different builds',
    different,
    `${baselineImageId} vs ${candidateImageId}`,
  )
  if (!different) throw new Error('the baseline and candidate are the same image')

  const baselineContent = productContentHash(BASELINE_IMAGE)
  const candidateContent = productContentHash(CANDIDATE_IMAGE)
  if (baselineContent === candidateContent) {
    throw new Error('the baseline and candidate serve the same product files')
  }

  let productionContent: string | undefined
  try {
    productionContent = productContentHash(PRODUCTION_IMAGE)
  } catch {
    productionContent = undefined
  }

  const gateway = await startMockGateway({ port: 0 })
  const originPort = await freePort()
  const origin = `http://127.0.0.1:${originPort}`
  let browser: BrowserContext | undefined
  let baseline: { conversationId: string; storage: StorageSummary } | undefined
  let candidate:
    | { baselineConversationId: string; createdConversationId: string; storage: StorageSummary }
    | undefined
  let backward:
    | { appendVisible: boolean; createdVisible: boolean; storage: StorageSummary }
    | undefined
  let failure: string | undefined

  try {
    await start(BASELINE_IMAGE, originPort, gateway.origin)
    browser = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: true,
      viewport: { width: 1280, height: 900 },
    })
    const page = browser.pages()[0] ?? (await browser.newPage())

    baseline = await baselineWrite(page, origin, gateway.origin)

    removeContainer()
    await start(CANDIDATE_IMAGE, originPort, gateway.origin)
    await page.reload({ waitUntil: 'domcontentloaded' })
    candidate = await candidateUpgrade(page, origin, baseline.conversationId)

    removeContainer()
    await start(BASELINE_IMAGE, originPort, gateway.origin)
    await page.reload({ waitUntil: 'domcontentloaded' })
    backward = await baselineRead(
      page,
      origin,
      candidate.baselineConversationId,
      candidate.createdConversationId,
    )
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    if (browser) await browser.close().catch(() => undefined)
    await gateway.close().catch(() => undefined)
    removeContainer()
  }

  const passed = failure === undefined && steps.every(item => item.ok)
  const report = {
    schema: 'zeus.ecosystem.ai-rehearsal/v1',
    startedAt,
    finishedAt: new Date().toISOString(),
    passed,
    unit: 'ai',
    mode: 'byok',
    purpose: 'CURRENT_VERSION_CROSS_VERSION',
    ...(failure ? { error: failure } : {}),
    environment: platformSummary(),
    baseline: {
      image: BASELINE_IMAGE,
      imageIds: [baselineImageId],
      platform: imagePlatform(BASELINE_IMAGE),
      productFilesSha256: baselineContent,
      ...(baseline
        ? {
            conversationId: baseline.conversationId,
            written: baseline.storage,
          }
        : {}),
    },
    candidate: {
      image: CANDIDATE_IMAGE,
      imageIds: [candidateImageId],
      platform: imagePlatform(CANDIDATE_IMAGE),
      productFilesSha256: candidateContent,
      ...(productionContent
        ? {
            productionReference: PRODUCTION_IMAGE,
            productionProductFilesSha256: productionContent,
            productFilesMatchProduction: productionContent === candidateContent,
          }
        : {}),
      ...(candidate
        ? {
            baselineConversationId: candidate.baselineConversationId,
            createdConversationId: candidate.createdConversationId,
            written: candidate.storage,
          }
        : {}),
    },
    backward: backward
      ? {
          conversationAppendedByCandidateVisible: backward.appendVisible,
          conversationCreatedByCandidateVisible: backward.createdVisible,
          storage: backward.storage,
        }
      : undefined,
    steps,
    note:
      'Browser storage persisted across real container replacement; the fixture gateway proves the BYOK request path, not a commercial provider.',
  }

  writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`${passed ? 'BYOK_CROSS_VERSION=PASS' : 'BYOK_CROSS_VERSION=FAIL'} ${REPORT_PATH}`)
  for (const item of steps) {
    console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.detail ? ` — ${item.detail}` : ''}`)
  }
  if (failure) console.error(`FAILED: ${failure}`)
  if (!passed) process.exitCode = 1
}

main().catch(error => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
