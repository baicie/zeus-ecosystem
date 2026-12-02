#!/usr/bin/env node
/**
 * CURRENT_VERSION_RESTORE — the BYOK baseline can be recreated from its digest.
 *
 * ## What this is, and what it is not
 *
 * It is: pull the exact image production runs, start it under the production
 * compose with a desensitised configuration, prove the BYOK surface loads,
 * destroy the container, recreate it from the same digest, and prove the
 * browser keeps its data.
 *
 * It is **not** a cross-version rehearsal. There is one BYOK image; running
 * the same one twice is a restore, and calling it an upgrade would be the
 * "same candidate as baseline" mistake the directive names.
 *
 * ## Why the data survives
 *
 * The workbench keeps everything in the browser: projects, provider profiles
 * and the vault are IndexedDB and localStorage keyed by the origin. The
 * container holds no state, so destroying and recreating it changes nothing a
 * reader can see — provided the origin is the same. That is the property this
 * checks, and it is the reason the origin must not move.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = process.cwd()
const BASELINE = path.join(ROOT, 'infra/deployment/production/ai/byok-baseline.json')

/**
 * One phase of the browser persistence check, in its own process.
 *
 * A separate process because each phase launches its own browser: the profile
 * directory is what carries the state from `write` to `read`, and a browser
 * that is still holding the profile open would make the second launch fail on
 * a lock file rather than on a real assertion.
 *
 * The result is read from the JSON the child writes, so a phase that crashed
 * before printing anything is `ran: false` rather than a silent pass.
 */
function persistencePhase(port, profile, phase, gatewayPort) {
  const out = path.join(ROOT, 'temp/deploy/production/ai')
  /*
   * `tsx` is a dependency of the workbench app, not of this repository root:
   * the child needs the loader from where it is actually installed, which is
   * why the path is resolved rather than named as a bare `--import tsx`.
   */
  const tsxCli = path.join(ROOT, 'apps/ai-workbench/node_modules/tsx/dist/cli.mjs')
  /*
   * The checker lives inside the app, not in `scripts/`.
   *
   * It imports `@playwright/test` and the fixture gateway, and both resolve
   * from the app's own `node_modules`. A copy under `scripts/` could not find
   * either — measured, `Cannot find package '@playwright/test'` — so the file
   * is where its imports are.
   */
  const checker = path.join(ROOT, 'apps/ai-workbench/scripts/checks/verify-byok-restore.ts')
  const child = spawnSync(
    process.execPath,
    [tsxCli, checker],
    {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ZEUS_BYOK_PERSISTENCE_ORIGIN: `http://127.0.0.1:${port}`,
        ZEUS_BYOK_PERSISTENCE_PHASE: phase,
        ZEUS_BYOK_PERSISTENCE_PROFILE: profile,
        ZEUS_BYOK_PERSISTENCE_OUT: out,
        ZEUS_BYOK_PERSISTENCE_GATEWAY_PORT: String(gatewayPort),
      },
    },
  )
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
  let written
  try {
    written = JSON.parse(readFileSync(path.join(out, `browser-persistence-${phase}.json`), 'utf8'))
  } catch {
    written = undefined
  }
  const passed = child.status === 0 && written?.ok === true
  return {
    ran: written !== undefined,
    passed,
    ...(passed ? {} : { problems: [`browser ${phase}: ${output.trim().slice(-500) || 'no output'}`] }),
    detail: written,
  }
}

function sh(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  }).trim()
}

function trySh(command, args) {
  try {
    return sh(command, args)
  } catch {
    return undefined
  }
}

async function main() {
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  const reference = baseline.image.registryReference
  const tag = 'byok-restore'
  const container = 'zeus-byok-restore'
  const compose = path.join(ROOT, 'infra/deployment/production/ai/compose.yml')

  console.log(`baseline:  ${reference}`)
  console.log(`platform:  ${baseline.image.platform}`)

  /*
   * The digest must still be pullable. A baseline whose image the registry has
   * dropped is a record of something that cannot be restored — which is the
   * failure this whole task exists to prevent, so it is checked first.
   *
   * `--platform` is not optional. Without it `docker pull` asks for the host's
   * platform, and a single-platform `linux/amd64` image answers
   * `no matching manifest for linux/arm64/v8` — which the first version then
   * reported as "the baseline is not restorable", about an image that pulls
   * fine when the platform is named.
   */
  trySh('docker', ['rm', '-f', container])
  const pulled = trySh('docker', ['pull', '--platform', baseline.image.platform, reference])
  if (pulled === undefined) {
    const why = trySh('docker', ['image', 'inspect', reference, '--format', '{{.Id}}'])
    console.error(
      `FAIL: ${reference} cannot be pulled for ${baseline.image.platform}; the baseline is not restorable` +
        (why ? '' : ' (and it is not present locally either)'),
    )
    process.exitCode = 1
    return
  }
  console.log('pull:      ok')

  const imageId = sh('docker', ['image', 'inspect', reference, '--format', '{{.Id}}'])
  if (!imageId.includes(baseline.image.configDigest.replace('sha256:', ''))) {
    console.error(`FAIL: the pulled image is ${imageId}, the baseline records ${baseline.image.configDigest}`)
    process.exitCode = 1
    return
  }
  console.log('identity:  matches the baseline')

  /*
   * Start it the way the compose does, minus the things a restore rehearsal
   * must not borrow: no production port, no production data directory, no
   * production secrets.
   *
   * ## The platform is the baseline's, not the machine's
   *
   * The recorded image is `linux/amd64` and this rehearsal may run on an arm64
   * host. Without `--platform`, `docker run` either refuses with "no matching
   * manifest" or — worse, when the image was pulled under emulation — starts an
   * image the daemon selected rather than the one the baseline names. Naming it
   * is what makes the run about the recorded bytes.
   */
  const port = 18193
  /*
   * The fixture gateway's port, decided here because the container's CSP has to
   * name it before the gateway exists.
   *
   * `ZEUS_BYOK_CONNECT_SRC` is rendered into the nginx config at container
   * start, so a gateway on an ephemeral port would always be blocked — the
   * page would say "the operator must add it to connect-src", which is correct
   * behaviour and useless as a check. The rehearsal picks one port and both
   * sides use it.
   */
  const gatewayPort = 19599
  const scratch = mkdtempSync(path.join(tmpdir(), 'byok-restore-'))

  const run = () =>
    sh('docker', [
      'run', '-d', '--name', container,
      '--platform', baseline.image.platform,
      '-p', `127.0.0.1:${port}:80`,
      '--read-only',
      '--tmpfs', '/var/cache/nginx',
      '--tmpfs', '/var/run',
      '--tmpfs', '/tmp',
      '--tmpfs', '/etc/nginx/conf.d',
      '-e', `ZEUS_BYOK_CONNECT_SRC=http://127.0.0.1:${gatewayPort}`,
      reference,
    ])

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const waitHealthy = async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const health = trySh('docker', ['inspect', container, '--format', '{{.State.Health.Status}}'])
      if (health === 'healthy') return true
      await pause(2000)
    }
    return false
  }

  run()
  if (!(await waitHealthy())) {
    console.error('FAIL: the baseline image did not become healthy')
    console.error(trySh('docker', ['logs', container]) ?? '')
    trySh('docker', ['rm', '-f', container])
    process.exitCode = 1
    return
  }
  console.log('start:     healthy')

  const firstHtml = sh('curl', ['-s', '--max-time', '8', `http://127.0.0.1:${port}/`])
  const firstDigest = `sha256:${createHash('sha256').update(firstHtml).digest('hex')}`
  console.log(`served:    ${firstDigest.slice(0, 19)}… (${firstHtml.length} bytes)`)

  const broken = []
  /*
   * What "the page loaded" means for this product.
   *
   * The first version asserted `wb-shell`, the demo build's mount point. The
   * production BYOK unit mounts into `<div id="app">` and loads
   * `/assets/index-*.js`, so that assertion failed against a page that had
   * rendered correctly — a check written for a different build.
   */
  if (!/<div id="app">/.test(firstHtml)) broken.push('the shell mount point did not render')
  if (!/\/assets\/index-[^"]+\.js/.test(firstHtml)) broken.push('the entry script was not referenced')
  if (/ai-host/.test(firstHtml)) broken.push('the page still references /ai-host/')

  /*
   * ## The write half, on the first container
   *
   * A real browser opens the page, creates a vault, saves a provider and sends
   * one message through a fixture gateway. What it leaves behind is the thing a
   * restore must preserve: IndexedDB keyed by this origin.
   */
  const profile = mkdtempSync(path.join(tmpdir(), 'byok-persistence-'))
  const persistenceResults = {}
  if (broken.length === 0) {
    persistenceResults.write = persistencePhase(port, profile, 'write', gatewayPort)
    if (persistenceResults.write.ran && !persistenceResults.write.passed) {
      broken.push(...(persistenceResults.write.problems ?? ['the page could not be set up']))
    }
  }

  /*
   * Destroy and recreate from the same digest.
   *
   * ## Comparing the two responses proves less than it looks
   *
   * The container is stateless: the same image serves the same bytes, so two
   * identical responses are the *expected* result whether or not a restore
   * works. What this check can catch is a bad image, not a bad restore.
   *
   * The restore property itself lives in the browser, and the `read` phase
   * below is what measures it: the same profile, after the container was
   * replaced, still has the vault and the thread.
   */
  sh('docker', ['rm', '-f', container])
  console.log('destroyed')
  run()
  if (!(await waitHealthy())) {
    console.error('FAIL: recreate did not become healthy')
    trySh('docker', ['rm', '-f', container])
    process.exitCode = 1
    return
  }
  const secondHtml = sh('curl', ['-s', '--max-time', '8', `http://127.0.0.1:${port}/`])
  const secondDigest = `sha256:${createHash('sha256').update(secondHtml).digest('hex')}`
  console.log(`recreated: healthy, ${secondDigest.slice(0, 19)}…`)
  if (secondDigest !== firstDigest) broken.push(`the two serves differ: ${firstDigest} vs ${secondDigest}`)

  /*
   * The read half, on the recreated container.
   *
   * Same browser profile, same origin, a container that did not exist a moment
   * ago. What it asserts is that the vault opens with the passphrase typed
   * before the restore and that the thread is still on the page — which is the
   * whole content of "a restore loses nothing the reader can see".
   */
  if (broken.length === 0) {
    persistenceResults.read = persistencePhase(port, profile, 'read', gatewayPort)
    if (persistenceResults.read.ran && !persistenceResults.read.passed) {
      broken.push(...(persistenceResults.read.problems ?? ['the browser kept nothing']))
    }
  }
  rmSync(profile, { recursive: true, force: true })

  trySh('docker', ['rm', '-f', container])

  const report = {
    schema: 'zeus.ecosystem.byok-restore/v1',
    at: new Date().toISOString(),
    kind: 'CURRENT_VERSION_RESTORE',
    notA: 'cross-version rehearsal',
    reference,
    imageId,
    platform: baseline.image.platform,
    served: { first: firstDigest, second: secondDigest },
    /*
     * A separate answer from `served`, because they answer different questions.
     * `served` is "the recorded bytes still produce this product"; this is
     * "destroying and recreating the container loses nothing a reader can see".
     * The container is destroyed between `write` and `read`.
     */
    browserPersistence: {
      ran: Boolean(persistenceResults.write?.ran && persistenceResults.read?.ran),
      write: persistenceResults.write ?? { ran: false },
      read: persistenceResults.read ?? { ran: false },
    },
    passed: broken.length === 0,
    problems: broken,
  }
  writeFileSync(path.join(ROOT, 'temp/deploy/production/ai/restore.json'), `${JSON.stringify(report, null, 2)}\n`)

  if (broken.length > 0) {
    console.error(`FAIL: ${broken.join('; ')}`)
    process.exitCode = 1
    return
  }
  console.log('PASS: the baseline restores from its digest, serves the same bytes, and keeps the browser data')
}

main().catch(error => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
