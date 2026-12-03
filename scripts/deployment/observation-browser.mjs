import { randomBytes } from 'node:crypto'

function sources(header, directive) {
  const entry = (header ?? '').split(';').map(value => value.trim().split(/\s+/)).find(tokens => tokens[0] === directive)
  return entry?.slice(1) ?? []
}

async function playground(page, layout) {
  const sandbox = new URL(layout.sandboxUrl)
  const response = await page.goto(layout.products['native-lab'])
  const sandboxResponse = await page.request.get(sandbox.href, { maxRedirects: 0 })
  await page.getByTestId('compile').click()
  await page.waitForFunction(() => window.__zeusPlayground?.getState().previewReady, null, { timeout: 60_000 })
  const state = await page.evaluate(() => {
    const state = window.__zeusPlayground.getState()
    return { errors: state.diagnostics.filter(item => item.severity === 'error').length, ready: state.previewReady }
  })
  const frame = page.getByTestId('preview-frame')
  const actual = new URL(await frame.getAttribute('src'), page.url())
  const preview = page.frameLocator('[data-testid="preview-frame"]').locator('button').first()
  await preview.waitFor({ state: 'visible' })
  const hostCsp = sources(response.headers()['content-security-policy'], 'frame-src')
  const sandboxCsp = sandboxResponse.headers()['content-security-policy']
  return {
    http: response.status(), sandboxHttp: sandboxResponse.status(), compileErrors: state.errors,
    previewReady: state.ready && actual.origin === sandbox.origin && actual.pathname === sandbox.pathname,
    csp: hostCsp.includes(sandbox.origin) && sources(sandboxCsp, 'sandbox').includes('allow-scripts') &&
      sources(sandboxCsp, 'frame-ancestors').includes(new URL(page.url()).origin) &&
      await frame.getAttribute('sandbox') === 'allow-scripts',
  }
}

async function admin(page, layout) {
  const origin = layout.products.admin
  const response = await page.goto(origin)
  await page.getByTestId('login-card').waitFor({ state: 'visible' })
  const health = await page.request.get(new URL('/api/health', origin).href, { maxRedirects: 0 })
  const session = await page.request.get(new URL('/api/auth/session', origin).href, { maxRedirects: 0 })
  const protectedRoute = await page.request.get(new URL('/api/settings', origin).href, { maxRedirects: 0 })
  return {
    http: response.status(), loginForm: true, apiHealthy: health.status() === 200 && (await health.json()).ok === true,
    anonymousSessionStatus: session.status(), anonymousSettingsStatus: protectedRoute.status(),
  }
}

async function ai(page, layout) {
  let hostRequests = 0
  page.on('request', request => { if (/^\/ai-host(?:\/|$)/.test(new URL(request.url()).pathname)) hostRequests++ })
  const response = await page.goto(layout.products['ai-workbench'])
  await page.getByTestId('byok-input').waitFor({ state: 'visible' })
  await page.getByTestId('open-settings').click()
  const passphrase = randomBytes(24).toString('base64url')
  await page.getByTestId('vault-setup').click()
  await page.getByTestId('vault-field-passphrase').fill(passphrase)
  await page.getByTestId('vault-field-confirm').fill(passphrase)
  const submit = page.getByTestId('vault-form').getByRole('button').first()
  const vault = status => page.locator(`[data-testid="vault-state"][data-status="${status}"]`).waitFor()
  await submit.click()
  await vault('unlocked')
  await page.getByTestId('settings-back').click()
  const active = page.locator('[data-testid="conversation-list"] .wb-conversation-row.is-active')
  const previous = await active.count() ? await active.getAttribute('data-conversation-id') : null
  await page.getByTestId('new-conversation').click()
  const next = await page.waitForFunction(last => {
    const id = document.querySelector('[data-testid="conversation-list"] .wb-conversation-row.is-active')?.getAttribute('data-conversation-id')
    return id && id !== last ? id : null
  }, previous)
  const conversationId = await next.jsonValue()
  await page.reload()
  await page.getByTestId('byok-input').waitFor({ state: 'visible' })
  await page.waitForFunction(id => Array.from(document.querySelectorAll('[data-conversation-id]'))
    .some(row => row.getAttribute('data-conversation-id') === id), conversationId)
  await page.getByTestId('open-settings').click()
  await vault('locked')
  await page.getByTestId('vault-unlock').click()
  await page.getByTestId('vault-field-passphrase').fill(passphrase)
  await submit.click()
  await vault('unlocked')
  return {
    http: response.status(), byokComposer: true, vaultRoundTrip: true, conversationRoundTrip: true,
    unexpectedHostRequests: hostRequests, connectSrc: sources(response.headers()['content-security-policy'], 'connect-src'),
    liveProvider: 'NOT_PROBED',
  }
}

export async function observeBrowser(layout, address) {
  const { chromium } = await import('@playwright/test')
  const rules = layout.allowedHosts.map(host => `MAP ${host} ${address}`).join(', ')
  const origins = new Set([...Object.values(layout.products), layout.sandboxUrl].map(url => new URL(url).origin))
  const browser = await chromium.launch({ args: [`--host-resolver-rules=${rules}`] })
  try {
    const results = {}
    for (const [unit, measure] of Object.entries({ playground, admin, ai })) {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      try {
        await context.route('**/*', route => {
          const request = route.request()
          const url = new URL(request.url())
          if (url.protocol === 'blob:' || url.protocol === 'data:') return route.continue()
          return origins.has(url.origin) && ['GET', 'HEAD'].includes(request.method())
            ? route.continue()
            : route.abort()
        })
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        let pageErrors = 0
        let failedResponses = 0
        let failedRequests = 0
        page.on('pageerror', () => { pageErrors++ })
        page.on('requestfailed', request => {
          if (request.failure()?.errorText !== 'net::ERR_ABORTED') failedRequests++
        })
        page.on('response', response => {
          const expected = unit === 'admin' && response.status() === 401 &&
            new URL(response.url()).pathname === '/api/auth/session'
          if (response.status() >= 400 && !expected) failedResponses++
        })
        results[unit] = { ...await measure(page, layout), pageErrors, failedResponses, failedRequests }
      } catch (error) {
        results[unit] = { error: error.name === 'TimeoutError' ? 'browser check timed out' : 'browser check failed' }
      } finally {
        await context.close()
      }
    }
    return results
  } finally {
    await browser.close()
  }
}
