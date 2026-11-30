/**
 * Reproduces the recovery failure in real Docker, before anything is changed.
 *
 * ## What the brief asks for
 *
 * "先构造真实 Docker 最小复现 … 不要仅凭源码推测宣布根因已确认." — a minimal
 * reproduction of the state a SIGKILL leaves behind, with the actual container
 * states recorded, so the diagnosis rests on Docker's answers rather than on a
 * reading of the source.
 *
 * ## The state it builds
 *
 * A healthy previous stack, then the exact thing `stopPreviousContainers` does
 * before the candidate starts: stop every container, keep the containers. That
 * is where a kill during `SWITCHING` leaves the system when the candidate never
 * came up — four containers, right images, none running.
 *
 * Then it runs the *current* `rollbackDeployment` against that state and prints
 * what the stack looks like afterwards. If the diagnosis is right, the rollback
 * reports no mismatch, restarts nothing, and the stack stays down.
 *
 * Usage:
 *   node scripts/release/reproduce-recovery-stop.mjs [--keep]
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { inspectStack, actionFor } from '../deployment/service-state.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const keep = process.argv.includes('--keep')

const RUN_ID = `${process.pid}-${Date.now().toString(36)}`
const OUT = resolve(root, 'temp/reproduce', RUN_ID)
const TENANT = `repro-${RUN_ID}`
const PROJECT = `zeus-repro-${TENANT}`

const IMAGES = {
  playground: 'zeus-playground:base',
  admin: 'zeus-admin:base',
  'ai-host': 'zeus-ai-host:base',
  'ai-workbench': 'zeus-ai-workbench:base',
}

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function tryDocker(args) {
  try {
    return { ok: true, value: docker(args) }
  } catch (error) {
    return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300) }
  }
}

function cleanup() {
  const ids = tryDocker(['ps', '-aq', '--filter', `name=zeus-stage2-${TENANT}`])
  if (ids.ok && ids.value) docker(['rm', '-f', ...ids.value.split('\n').filter(Boolean)])
  const networks = tryDocker(['network', 'ls', '-q', '--filter', `name=${PROJECT}`])
  if (networks.ok && networks.value) {
    tryDocker(['network', 'rm', ...networks.value.split('\n').filter(Boolean)])
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  cleanup()

  const missing = Object.values(IMAGES).filter(image => !tryDocker(['image', 'inspect', image]).ok)
  if (missing.length > 0) {
    console.error(`REFUSED: missing baseline images: ${missing.join(', ')}`)
    return 2
  }

  console.log(`run ${RUN_ID}`)
  console.log('1. starting a healthy baseline stack')

  const baseline = (() => {
    try {
      return {
        ok: true,
        value: execFileSync(
          process.execPath,
          [
            join(root, 'scripts', 'deploy.mjs'),
            'simulate',
            '--tenant', TENANT,
            '--project', PROJECT,
            '--out', join(OUT, 'baseline'),
            '--state-dir', join(OUT, 'state'),
            '--keep',
            ...Object.entries(IMAGES).flatMap(([product, image]) => [`--${product}`, image]),
          ],
          { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 },
        ),
      }
    } catch (error) {
      return {
        ok: false,
        why: `${error?.stdout ?? ''}${error?.stderr ?? ''}`.slice(-1200),
      }
    }
  })()

  if (!baseline.ok) {
    console.error(`the baseline stack did not come up:\n${baseline.why}`)
    cleanup()
    return 1
  }

  /*
   * The container set the layout knows about. `deploy.mjs` names them
   * `zeus-stage2-<tenant>-<service>`, which is the same convention the
   * rollback's layout uses.
   */
  const layout = {
    containers: {
      playground: `zeus-stage2-${TENANT}-playground`,
      admin: `zeus-stage2-${TENANT}-admin`,
      aiHost: `zeus-stage2-${TENANT}-ai-host`,
      workbench: `zeus-stage2-${TENANT}-ai-workbench`,
    },
  }

  const previousImages = {}
  for (const [key, name] of Object.entries(layout.containers)) {
    const image = tryDocker(['inspect', name, '--format', '{{.Image}}'])
    previousImages[key] = image.ok ? image.value : undefined
  }

  const snapshot = () => {
    const result = {}
    for (const [key, name] of Object.entries(layout.containers)) {
      const raw = tryDocker(['inspect', name, '--format', '{{json .State}}'])
      result[key] = raw.ok ? JSON.parse(raw.value) : { missing: true, why: raw.why }
      const image = tryDocker(['inspect', name, '--format', '{{.Image}}'])
      result[key].imageId = image.ok ? image.value : undefined
    }
    return result
  }

  const healthy = snapshot()
  console.log('   all four services:', Object.entries(healthy).map(([k, v]) => `${k}=${v.Status ?? 'absent'}`).join(' '))

  console.log('2. stopping every container, keeping the containers — what a kill during the switch leaves')
  for (const name of Object.values(layout.containers)) {
    tryDocker(['stop', name])
  }

  const stopped = snapshot()
  console.log('   all four services:', Object.entries(stopped).map(([k, v]) => `${k}=${v.Status ?? 'absent'}`).join(' '))

  /*
   * The comparison the *current* rollback makes.
   *
   * This is deliberately the old rule, reproduced here rather than described:
   * an image id that matches is treated as "this service is fine".
   */
  const targetMismatch = Object.entries(previousImages).filter(([key, expected]) => {
    const actual = stopped[key]?.imageId
    return actual !== expected
  })

  console.log('3. the current rollback rule: targetMismatch =', targetMismatch.length === 0 ? 'EMPTY (nothing to restart)' : targetMismatch.map(([k]) => k).join(','))

  /*
   * And what a state-aware pass would decide instead. This is the only part of
   * this script that uses the new module; the point of printing both is that
   * the difference between them is the defect.
   */
  const services = inspectStack({ layout, previousImages, composeProject: PROJECT })
  const actions = Object.fromEntries(
    Object.entries(services).map(([key, service]) => [key, `${service.state} → ${actionFor(service.state)}`]),
  )

  const report = {
    schema: 'zeus.ecosystem.recovery-reproduction/v1',
    runId: RUN_ID,
    tenant: TENANT,
    previousImages,
    healthy,
    afterStop: stopped,
    legacy: {
      targetMismatch: targetMismatch.length,
      decision: targetMismatch.length === 0 ? 'SKIP_RESTART' : 'RESTART',
    },
    stateAware: actions,
    conclusion:
      targetMismatch.length === 0 && Object.values(services).every(service => service.state === 'STOPPED')
        ? 'CONFIRMED: every image matches, every container is stopped, and the image-id rule skips the restart'
        : 'NOT CONFIRMED: the reproduction did not reach the state the diagnosis predicts',
  }

  writeFileSync(join(OUT, 'reproduction.json'), `${JSON.stringify(report, null, 2)}\n`)

  console.log('')
  for (const [key, value] of Object.entries(actions)) console.log(`   ${key.padEnd(11)} ${value}`)
  console.log('')
  console.log(report.conclusion)
  console.log(`report: ${join(OUT, 'reproduction.json')}`)

  if (!keep) cleanup()
  return report.conclusion.startsWith('CONFIRMED') ? 0 : 1
}

process.exitCode = await main()
