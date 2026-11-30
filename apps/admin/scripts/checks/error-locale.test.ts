/**
 * The sentence under an error heading, in the reader's language.
 *
 * ## The defect these lock down
 *
 * The screenshot gate rendered `/admin/does-not-exist` in English and produced
 * "Page not found" above "该页面不存在。". The heading was translated and the
 * sentence under it was not, because `errorMessage` printed the `Response` body
 * the loader threw — and the loader throws a Chinese literal.
 *
 * No gate failed. Every assertion in `check-admin-browser.ts` looks at
 * structure: does the error page render, does the status read 404. Nothing
 * looked at whether the page was in one language.
 */
import { describe, expect, test } from 'vitest'

import { errorHeading, errorMessage, errorStatus } from '../../src/pages/shared'
import { i18n } from '../../src/i18n'

/**
 * A `Response` as the router throws it.
 *
 * The router's `errorElement` receives the thrown value; for a `Response` the
 * properties it reads are `status` and `data`, both of which a real `Response`
 * already has. The plain object is enough and does not need a body stream.
 */
function thrown(body: string, status: number) {
  return { data: body, status }
}

describe('error pages', () => {
  test('a 404 renders the locale sentence, not the thrown body', async () => {
    await i18n.setLocale('en')
    const error = thrown('该页面不存在。', 404)

    expect(errorStatus(error)).toBe('404')
    expect(errorHeading('404')).toBe('Page not found')
    expect(errorMessage(error)).toBe('There is no page at this address.')
  })

  test('the same 404 reads Chinese when the interface does', async () => {
    await i18n.setLocale('zh-CN')
    const error = thrown('该页面不存在。', 404)

    expect(errorMessage(error)).toBe('该页面不存在。')
    await i18n.setLocale('en')
  })

  test('a 403 explains what is missing, in the interface language', async () => {
    await i18n.setLocale('en')
    expect(errorMessage(thrown('此页面需要管理员权限。', 403))).toBe(
      'This page needs an administrator session.',
    )
  })

  test('a message this app did not write is shown as it arrived', async () => {
    /*
     * A gateway's 502 has no translation here, and inventing one would hide
     * what the server said.
     */
    await i18n.setLocale('en')
    expect(errorMessage(thrown('upstream connect error', 502))).toBe('upstream connect error')
  })

  test('an Error keeps its own message', async () => {
    await i18n.setLocale('en')
    expect(errorMessage(new Error('boom'))).toBe('boom')
  })
})
