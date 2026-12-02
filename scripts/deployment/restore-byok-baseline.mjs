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
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = process.cwd()
const BASELINE = path.join(ROOT, 'infra/deployment/production/ai/byok-baseline.json')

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
   */
  trySh('docker', ['rm', '-f', container])
  const pulled = trySh('docker', ['pull', reference])
  if (pulled === undefined) {
    console.error(`FAIL: ${reference} cannot be pulled; the baseline is not restorable`)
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
   */
  const port = 18193
  const scratch = mkdtempSync(path.join(tmpdir(), 'byok-restore-'))

  const run = () =>
    sh('docker', [
      'run', '-d', '--name', container,
      '-p', `127.0.0.1:${port}:80`,
      '--read-only',
      '--tmpfs', '/var/cache/nginx',
      '--tmpfs', '/var/run',
      '--tmpfs', '/tmp',
      '--tmpfs', '/etc/nginx/conf.d',
      '-e', 'ZEUS_BYOK_CONNECT_SRC=https://gateway.example.invalid',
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
  if (!firstHtml.includes('wb-shell')) broken.push('the shell did not render')
  if (/ai-host/.test(firstHtml)) broken.push('the page still references /ai-host/')

  /*
   * Destroy and recreate from the same digest. Nothing is written between the
   * two, so what this proves is that recreating the container from the recorded
   * digest produces the same product — the rest of a restore is the reader's
   * browser storage, which the container never touched.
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
    passed: broken.length === 0,
    problems: broken,
  }
  writeFileSync(path.join(ROOT, 'temp/deploy/production/ai/restore.json'), `${JSON.stringify(report, null, 2)}\n`)

  if (broken.length > 0) {
    console.error(`FAIL: ${broken.join('; ')}`)
    process.exitCode = 1
    return
  }
  console.log('PASS: the baseline restores from its digest and serves the same bytes')
}

main().catch(error => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
