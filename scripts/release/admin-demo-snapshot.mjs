/**
 * Records the Admin demo snapshot from a real server.
 *
 * ## What this is for
 *
 * The published demo is a static site on GitHub Pages. It cannot run the Admin
 * API, and it must not fake responses at request time — a demo whose data was
 * invented would show values the real product never returns, and every "the
 * demo works" claim would be about the invention.
 *
 * So the snapshot is produced by the thing it depicts: this boots the real
 * server against a throwaway SQLite database, seeds the rows, then reads each
 * endpoint over HTTP and records the exact JSON. The demo replays those
 * responses.
 *
 * ## Why it is recorded rather than written by hand
 *
 * A hand-written fixture drifts the first time a route's shape changes, and
 * the drift is invisible — the demo keeps rendering what it was given. This
 * fails at build time instead, because the response it records is whatever the
 * server actually produced.
 *
 * ## Read-only
 *
 * Only `GET` routes are recorded. The demo's write paths reject with a message
 * rather than pretending to succeed; a read-only surface that silently accepts
 * writes is the dishonest option.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { readCandidateContract, readContract } from './build-info.mjs'

const ROOT = process.cwd()

/** A port the kernel says is free, so a busy host does not break the build. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitFor(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.status < 500) return
      last = `status ${response.status}`
    } catch (error) {
      last = String(error?.message ?? error)
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`the Admin server did not become ready: ${last ?? 'timed out'}`)
}

async function getJson(url, headers) {
  const response = await fetch(url, { headers })
  if (!response.ok) throw new Error(`${url} returned ${response.status}`)
  return response.json()
}

async function main() {
  const argv = process.argv.slice(2)
  const out = argv[argv.indexOf('--out') + 1]
  if (!out) throw new Error('--out is required')

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-admin-demo-'))
  const database = path.join(directory, 'admin.sqlite')
  const port = await freePort()

  const email = 'demo@example.invalid'
  const password = 'demo-password-1234'

  /*
   * The server entry, preferring the built one.
   *
   * The image starts `server/index.mjs`; a checkout without a build has
   * `server/index.ts` and runs it through tsx. Both are the same routes, and a
   * snapshot recorded from the source is a snapshot of this tree — which is
   * what the demo is built from. The built form is preferred when it exists
   * because that is what ships.
   */
  const built = path.join(ROOT, 'apps/admin/server/index.mjs')
  const source = path.join(ROOT, 'apps/admin/server/index.ts')
  const entry = fs.existsSync(built) ? built : source
  if (!fs.existsSync(entry)) {
    throw new Error(`no Admin server entry: neither ${built} nor ${source} exists`)
  }
  /*
   * `tsx` is the Admin app's dependency, so its binary lives under that
   * workspace's `node_modules`, not the repository root. Looking only at the
   * root found nothing and the spawn failed with a module error that names
   * `tsx` rather than the missing binary.
   */
  const tsx = [
    path.join(ROOT, 'node_modules/.bin/tsx'),
    path.join(ROOT, 'apps/admin/node_modules/.bin/tsx'),
  ].find(candidate => fs.existsSync(candidate))
  /*
   * `node:sqlite` needs `--experimental-sqlite` on 22.x and early 24.x, and the
   * repository already decides that in one place. Importing the helper rather
   * than restating the version check means this script and the app's own test
   * launcher cannot disagree about when the flag is needed.
   */
  const { requiredNodeOptions } = await import('../../apps/admin/scripts/run-with-sqlite.mjs')
  const nodeFlags = requiredNodeOptions()
  const launcher = entry.endsWith('.ts')
    ? [tsx ?? 'tsx', ...nodeFlags, entry]
    : [process.execPath, ...nodeFlags, entry]

  const child = spawn(launcher[0], launcher.slice(1), {
    env: {
      ...process.env,
      ZEUS_ADMIN_DB: database,
      ZEUS_ADMIN_HOST: '127.0.0.1',
      PORT: String(port),
      ZEUS_ADMIN_EMAIL: email,
      ZEUS_ADMIN_PASSWORD: password,
      /* Demo users cannot be seeded without the viewer credential. */
      ZEUS_ADMIN_VIEWER_PASSWORD: 'demo-viewer-password-5678',
      ZEUS_ADMIN_BOOTSTRAP: 'true',
      ZEUS_ADMIN_SEED_DEMO: 'true',
      ZEUS_ADMIN_SECURE_COOKIES: 'false',
      ZEUS_ADMIN_TRUST_PROXY: 'false',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let written = false
  const logs = []
  child.stdout.on('data', chunk => logs.push(chunk.toString()))
  child.stderr.on('data', chunk => logs.push(chunk.toString()))

  const base = `http://127.0.0.1:${port}`

  try {
    await waitFor(`${base}/api/health`)

    /* Sign in, because every read route is authenticated. */
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    if (!login.ok) {
      throw new Error(`the demo sign-in failed with ${login.status}: ${(await login.text()).slice(0, 200)}`)
    }
    const cookies = login.headers.getSetCookie?.() ?? []
    const cookie = cookies.map(entry => entry.split(';')[0]).join('; ')
    const csrf = cookies.find(entry => entry.startsWith('zeus_csrf='))?.split(';')[0]?.split('=')[1] ?? ''
    const headers = { Cookie: cookie, 'X-CSRF-Token': decodeURIComponent(csrf) }

    /*
     * The page parameters are the server's own, and the rows are inside `rows`.
     *
     * Guessing `?limit=` and reading `.users` would have produced an empty
     * demo that rendered perfectly — the failure mode a snapshot exists to
     * avoid, arrived at by recording the wrong thing.
     */
    const pageSize = 'pageSize=50'
    const userPage = await getJson(`${base}/api/users?${pageSize}`, headers)
    const auditPage = await getJson(`${base}/api/audit?${pageSize}`, headers)

    const snapshot = {
      schema: 'zeus.admin-demo/v1',
      generatedAt: new Date().toISOString(),
      coreCommit: (readCandidateContract(ROOT) ?? readContract(ROOT))?.core?.commit ?? 'unknown',
      session: await getJson(`${base}/api/auth/session`, headers),
      summary: await getJson(`${base}/api/summary`, headers),
      users: userPage.rows ?? [],
      audit: auditPage.rows ?? [],
      settings: await getJson(`${base}/api/settings`, headers),
    }

    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
    fs.writeFileSync(path.resolve(out), `${JSON.stringify(snapshot, null, 2)}\n`)
    console.log(`wrote ${out}`)
    written = true
  } finally {
    /*
     * The child is stopped, not waited for.
     *
     * `await new Promise(resolve => child.once('close', resolve))` hangs when
     * the child has already exited: the event fired before the listener was
     * attached, and the promise never settles. The whole script then exits 0
     * having written nothing — a failure that reads like success.
     */
    child.kill('SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 200))
    if (child.exitCode === null) child.kill('SIGKILL')
    if (!written) {
      console.error(logs.join('').slice(-1500))
      throw new Error('the snapshot was not written; the server log is above')
    }
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(`FAILED: ${error?.message ?? error}`)
  process.exitCode = 1
})
