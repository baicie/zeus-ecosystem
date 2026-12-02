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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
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
  const outFile = path.join(out, `browser-persistence-${phase}.json`)
  /*
   * Remove the previous run's file first. Without this, a child that crashes
   * before writing anything would still be read as `ran: true` from stale
   * evidence — and a stale `read` file would make the restore look passing.
   */
  rmSync(outFile, { force: true })
  mkdirSync(out, { recursive: true })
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
    written = JSON.parse(readFileSync(outFile, 'utf8'))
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

/**
 * The host and Docker engine this run actually used.
 *
 * `linuxAmd64Qualified` is about the *host*, not about what Docker Desktop
 * emulates. A macOS x64 machine also runs a Linux Docker VM with an x86_64
 * engine, but that is not the independent Linux AMD64 environment E3 asks
 * for. Both the host and the engine therefore have to say linux/x64.
 */
function environmentOf() {
  const docker = JSON.parse(sh('docker', ['info', '--format', '{{json .}}']))
  const host = {
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
  }
  const engine = {
    platform: String(docker.OSType ?? 'unknown'),
    arch: String(docker.Architecture ?? 'unknown'),
    kernel: String(docker.KernelVersion ?? 'unknown'),
  }
  const x64 = ['x64', 'amd64', 'x86_64']
  return {
    environment: { ...host, docker: engine },
    linuxAmd64Qualified:
      host.platform === 'linux' &&
      x64.includes(host.arch.toLowerCase()) &&
      engine.platform.toLowerCase() === 'linux' &&
      x64.includes(engine.arch.toLowerCase()),
  }
}

async function main() {
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  const reference = baseline.image.registryReference
  const composeFile = path.join(ROOT, 'infra/deployment/production/ai/compose.yml')
  const reportDir = path.join(ROOT, 'temp/deploy/production/ai')
  mkdirSync(reportDir, { recursive: true })
  const projectName = `zeus-byok-restore-${process.pid}`
  const containerName = projectName
  const port = Number(process.env.ZEUS_BYOK_RESTORE_PORT ?? 18193)
  const gatewayPort = Number(process.env.ZEUS_BYOK_RESTORE_GATEWAY_PORT ?? 19599)
  const scratch = mkdtempSync(path.join(tmpdir(), 'byok-restore-'))
  const profile = mkdtempSync(path.join(tmpdir(), 'byok-persistence-'))
  const freshProfile = mkdtempSync(path.join(tmpdir(), 'byok-fresh-'))
  const composeSha256 = `sha256:${createHash('sha256')
    .update(readFileSync(composeFile))
    .digest('hex')}`
  const composeEnvironment = {
    DOCKER_DEFAULT_PLATFORM: baseline.image.platform,
    ZEUS_AI_WORKBENCH_IMAGE: reference,
    ZEUS_AI_WORKBENCH_CONTAINER: containerName,
    ZEUS_AI_WORKBENCH_PORT: String(port),
    ZEUS_AI_WORKBENCH_ENV_FILE: '/dev/null',
    ZEUS_BYOK_CONNECT_SRC: `http://127.0.0.1:${gatewayPort}`,
  }
  const compose = args =>
    sh('docker', ['compose', '--project-name', projectName, '-f', composeFile, ...args], {
      cwd: scratch,
      env: { ...process.env, ...composeEnvironment },
    })
  const down = () => {
    try {
      compose(['down', '--remove-orphans'])
    } catch {
      // A project that never came up has nothing to remove.
    }
  }
  const up = () => compose(['up', '-d', '--wait', '--wait-timeout', '120'])

  const broken = []
  const persistenceResults = {}
  const containerImages = {}
  let runtime = {
    environment: {
      platform: process.platform,
      arch: process.arch,
      kernel: os.release(),
      docker: { platform: 'unknown', arch: 'unknown', kernel: 'unknown', version: 'unknown' },
    },
    linuxAmd64Qualified: false,
  }
  let imageId = null
  let imageIdentity = null
  let firstContainerId = null
  let secondContainerId = null
  let firstDigest = null
  let secondDigest = null

  console.log(`baseline:  ${reference}`)
  console.log(`platform:  ${baseline.image.platform}`)

  const assertRunningImage = (containerId, label) => {
    const actual = sh('docker', ['inspect', containerId, '--format', '{{.Image}}'])
    containerImages[label] = actual
    if (imageId === null || actual !== imageId) {
      broken.push(`${label} container runs ${actual}, expected image ${imageId ?? '(unknown)'}`)
    }
  }

  try {
    try {
      runtime = environmentOf()
    } catch (error) {
      broken.push(`docker info failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    console.log(
      `host:      ${runtime.environment.platform}/${runtime.environment.arch} ` +
        `docker=${runtime.environment.docker.platform}/${runtime.environment.docker.arch}`,
    )
    console.log(
      `qualified: ${runtime.linuxAmd64Qualified ? 'linux/amd64' : 'no — E3 can only be QUALIFIED on linux/amd64'}`,
    )

    down()
    /*
     * The digest must still be pullable. A baseline whose image the registry
     * has dropped is a record of something that cannot be restored.
     *
     * `--platform` is required: without it `docker pull` asks for the host's
     * platform, and a `linux/amd64` image answers `no matching manifest for
     * linux/arm64/v8`.
     */
    const pulled = trySh('docker', ['pull', '--platform', baseline.image.platform, reference])
    if (pulled === undefined) {
      broken.push(`${reference} cannot be pulled for ${baseline.image.platform}`)
    } else {
      imageId = sh('docker', ['image', 'inspect', reference, '--format', '{{.Id}}'])
      let repoDigests = []
      try {
        repoDigests = JSON.parse(
          sh('docker', ['image', 'inspect', reference, '--format', '{{json .RepoDigests}}']),
        )
      } catch {
        repoDigests = []
      }
      /*
       * Docker's local image id differs by image store: some daemons report the
       * index digest, others the platform config digest. Accept either recorded
       * identity, and prefer the pulled repo digest as the positive proof that
       * the reference resolved to the baseline's manifest.
       */
      const recordedDigests = new Set([
        baseline.image.manifestDigest,
        baseline.image.platformManifestDigest,
        baseline.image.configDigest,
      ])
      const byRepoDigest = repoDigests.some(
        digest =>
          typeof digest === 'string' &&
          digest.endsWith(`@${baseline.image.manifestDigest}`),
      )
      if (!byRepoDigest && !recordedDigests.has(imageId)) {
        broken.push(
          `pulled image ${imageId} does not match the baseline manifest ${baseline.image.manifestDigest}`,
        )
      } else {
        imageIdentity = byRepoDigest ? baseline.image.manifestDigest : imageId
        console.log(`identity:  matches the baseline (${imageIdentity})`)
      }
    }

    /*
     * The production compose is the mechanism.
     *
     * The old `docker run` reproduced the image's flags, not the deployment.
     * This template adds the read-only filesystem, tmpfs set, healthcheck, CSP
     * environment and container naming. `DOCKER_DEFAULT_PLATFORM` is the
     * compose-side equivalent of `docker run --platform`: the baseline is
     * `linux/amd64`, and a macOS arm64 host must still run those bytes.
     */
    if (broken.length === 0) {
      try {
        up()
      } catch (error) {
        broken.push(`compose up failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (broken.length === 0) {
      firstContainerId = compose(['ps', '-q', 'ai-workbench']).split('\n')[0]?.trim() || null
      if (!firstContainerId) {
        broken.push('compose up did not create the ai-workbench container')
      } else {
        assertRunningImage(firstContainerId, 'first')
        const firstHtml = trySh('curl', ['-s', '--max-time', '8', `http://127.0.0.1:${port}/`]) ?? ''
        if (!firstHtml) {
          broken.push('the first container did not serve a document')
        } else {
          firstDigest = `sha256:${createHash('sha256').update(firstHtml).digest('hex')}`
          console.log(`served:    ${firstDigest.slice(0, 19)}… (${firstHtml.length} bytes)`)
          /*
           * What "the page loaded" means for this product: the production BYOK
           * unit mounts into `<div id="app">` and loads `/assets/index-*.js`.
           * The old `wb-shell` assertion belonged to the demo build.
           */
          if (!/<div id="app">/.test(firstHtml)) broken.push('the shell mount point did not render')
          if (!/\/assets\/index-[^"]+\.js/.test(firstHtml)) {
            broken.push('the entry script was not referenced')
          }
          if (/ai-host/.test(firstHtml)) broken.push('the page still references /ai-host/')
        }
      }
    }

    /*
     * The write half, on the first container: a real Chromium profile creates
     * a vault, saves a provider and sends one message through the fixture
     * gateway. That browser state is what a restore has to preserve.
     */
    if (broken.length === 0) {
      persistenceResults.write = persistencePhase(port, profile, 'write', gatewayPort)
      if (!persistenceResults.write.ran || !persistenceResults.write.passed) {
        broken.push(...(persistenceResults.write.problems ?? ['the page could not be set up']))
      }
    }

    /*
     * Destroy and recreate from the same digest. Comparing the two responses
     * proves the image serves the same product, not that the browser kept its
     * data; the `read` phase below is the restore test.
     */
    if (persistenceResults.write?.passed) {
      console.log('destroyed')
      down()
      try {
        up()
        secondContainerId = compose(['ps', '-q', 'ai-workbench']).split('\n')[0]?.trim() || null
        if (!secondContainerId) {
          broken.push('compose up did not recreate the ai-workbench container')
        } else {
          if (secondContainerId === firstContainerId) {
            broken.push('the recreated container has the same id as the first; it was not replaced')
          }
          assertRunningImage(secondContainerId, 'second')
          const secondHtml =
            trySh('curl', ['-s', '--max-time', '8', `http://127.0.0.1:${port}/`]) ?? ''
          if (!secondHtml) {
            broken.push('the recreated container did not serve a document')
          } else {
            secondDigest = `sha256:${createHash('sha256').update(secondHtml).digest('hex')}`
            console.log(`recreated: healthy, ${secondDigest.slice(0, 19)}…`)
            if (secondDigest !== firstDigest) {
              broken.push(`the two serves differ: ${firstDigest} vs ${secondDigest}`)
            }
          }
        }
      } catch (error) {
        broken.push(
          `compose recreate failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    /*
     * The read half, on the recreated container: same browser profile, same
     * origin. `checked` must show vault, thread and providerProfile all true.
     */
    if (secondContainerId && persistenceResults.write?.passed) {
      persistenceResults.read = persistencePhase(port, profile, 'read', gatewayPort)
      if (!persistenceResults.read.ran || !persistenceResults.read.passed) {
        broken.push(...(persistenceResults.read.problems ?? ['the browser kept nothing']))
      }
    }

    /*
     * The negative control. A brand-new profile visits the same live origin
     * after the recreate. It must see no vault, no thread and no provider
     * profile; if it sees any of them, the read assertions are not measuring
     * restoration at all.
     */
    if (secondContainerId) {
      persistenceResults.fresh = persistencePhase(port, freshProfile, 'fresh', gatewayPort)
      if (!persistenceResults.fresh.ran || !persistenceResults.fresh.passed) {
        broken.push(...(persistenceResults.fresh.problems ?? ['the fresh profile did not run']))
      } else {
        const checked = persistenceResults.fresh.detail?.checked
        const allAbsent =
          checked !== undefined &&
          Object.values(checked).every(value => value === false)
        if (!allAbsent) {
          broken.push(
            `the fresh profile was not empty: ${JSON.stringify(persistenceResults.fresh.detail)}`,
          )
        }
      }
    } else {
      persistenceResults.fresh = { ran: false }
    }
  } catch (error) {
    broken.push(`restore failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    down()
    rmSync(profile, { recursive: true, force: true })
    rmSync(freshProfile, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })

    const passed = broken.length === 0
    const e3Status =
      runtime.linuxAmd64Qualified && passed ? 'QUALIFIED' : 'ENVIRONMENT_BLOCKED'
    const e3BlockedReason =
      e3Status === 'QUALIFIED'
        ? null
        : runtime.linuxAmd64Qualified
          ? 'the local restore mechanism did not pass'
          : `E3 requires a linux/amd64 host and Docker engine; this run was ${runtime.environment.platform}/${runtime.environment.arch} against docker ${runtime.environment.docker.platform}/${runtime.environment.docker.arch}`

    const report = {
      schema: 'zeus.ecosystem.byok-restore/v1',
      at: new Date().toISOString(),
      kind: 'CURRENT_VERSION_RESTORE',
      notA: 'cross-version rehearsal',
      mechanism: 'production-compose',
      reference,
      imageId,
      imageIdentity,
      platform: baseline.image.platform,
      environment: runtime.environment,
      linuxAmd64Qualified: runtime.linuxAmd64Qualified,
      e3Status,
      e3BlockedReason,
      composeSha256,
      projectName,
      containerId: secondContainerId ?? firstContainerId,
      containers: {
        first: firstContainerId,
        second: secondContainerId,
        images: containerImages,
      },
      served: { first: firstDigest, second: secondDigest },
      /*
       * A separate answer from `served`, because they answer different
       * questions. `served` is "the recorded bytes still produce this
       * product"; this is "destroying and recreating the container loses
       * nothing a reader can see". The container is destroyed between `write`
       * and `read`, and `fresh` is the negative control.
       */
      browserPersistence: {
        ran: Boolean(
          persistenceResults.write?.ran &&
            persistenceResults.read?.ran &&
            persistenceResults.fresh?.ran,
        ),
        write: persistenceResults.write ?? { ran: false },
        read: persistenceResults.read ?? { ran: false },
        fresh: persistenceResults.fresh ?? { ran: false },
      },
      freshProfile: persistenceResults.fresh ?? { ran: false },
      /*
       * `passed` is only the local mechanism. `e3Status` is the separate
       * statement about whether this environment can qualify E3 at all.
       */
      passed,
      problems: broken,
    }
    writeFileSync(path.join(reportDir, 'restore.json'), `${JSON.stringify(report, null, 2)}\n`)

    if (!passed) console.error(`FAIL: ${broken.join('; ')}`)
    else {
      console.log(
        'PASS: the production compose restores the baseline digest and keeps the browser data',
      )
      if (e3Status !== 'QUALIFIED') console.log(`E3: ${e3Status} — ${e3BlockedReason}`)
    }
  }

  if (broken.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
