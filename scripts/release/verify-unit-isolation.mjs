/**
 * Proves a unit deployment cannot touch another unit.
 *
 * ## What this measures, and why a passing test is not the same claim
 *
 * The unit boundary is a claim about a running system: deploying one compose
 * project must leave the other two byte-for-byte unchanged. That is not
 * something a unit test can show — `compose up` decides what it reconciles at
 * runtime, from labels on the containers that are already there.
 *
 * So this reads the neighbours before and after, and compares the things a
 * careless deployment changes:
 *
 *   * container id — a restart, a recreate, or a `down` produces a new one
 *   * image id — a redeploy of another unit's image, even to the same tag
 *   * running state — stopped is not "unchanged"
 *   * the HTTP answer — a container that was recreated can be up and cold
 *
 * ## Why it runs against a host and not a fixture
 *
 * The failure mode it exists for is `compose up` reconciling a service the
 * caller did not name, which happens because of a label, not because of code
 * this repository controls. A fixture would exercise our JSON and not Docker's
 * reconciliation.
 *
 * Usage:
 *   node scripts/release/verify-unit-isolation.mjs \
 *     --host <ssh-host> --unit admin --command "<the deployment command>"
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const args = process.argv.slice(2)
const value = flag => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

const host = value('--host')
const unit = value('--unit')
const command = value('--command')

if (!host || !unit || !command) {
  console.error('REFUSED: --host, --unit and --command are all required')
  process.exit(2)
}

/** Runs a command on the host. */
function remote(shell, options = {}) {
  return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, shell], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim()
}

const UNITS = {
  playground: { containers: ['zeus-playground'], ports: [18080, 18081] },
  admin: { containers: ['zeus-admin'], ports: [8080] },
  ai: { containers: ['zeus-ai-host', 'zeus-ai-workbench'], ports: [8083] },
}

/**
 * The state that must not change.
 *
 * Read per container rather than as one `docker ps`, so a container that
 * disappeared is a named absence rather than a missing row somebody has to
 * notice.
 */
function readNeighbours(unitId) {
  const state = {}

  for (const [id, spec] of Object.entries(UNITS)) {
    if (id === unitId) continue
    state[id] = { containers: {}, ports: {} }

    for (const name of spec.containers) {
      const raw = remote(`sudo -n docker inspect ${name} --format '{{json .}}' 2>/dev/null || echo null`)
      if (raw === 'null' || raw === '') {
        state[id].containers[name] = { present: false }
        continue
      }
      const container = JSON.parse(raw)
      state[id].containers[name] = {
        present: true,
        containerId: container.Id,
        imageId: container.Image,
        running: container.State?.Running === true,
        startedAt: container.State?.StartedAt,
      }
    }

    for (const port of spec.ports) {
      try {
        state[id].ports[port] = remote(`curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:${port}/ 2>/dev/null || echo 000`)
      } catch {
        state[id].ports[port] = '000'
      }
    }
  }

  return state
}

/** Every difference between two readings, named. */
function differences(before, after) {
  const found = []

  for (const [id, unitState] of Object.entries(before)) {
    for (const [name, was] of Object.entries(unitState.containers)) {
      const now = after[id]?.containers?.[name]

      if (!now) {
        found.push(`${id}/${name}: disappeared from the reading`)
        continue
      }
      if (was.present !== now.present) {
        found.push(`${id}/${name}: present ${was.present} -> ${now.present}`)
        continue
      }
      if (!was.present) continue

      if (was.containerId !== now.containerId) {
        found.push(`${id}/${name}: container id changed (${was.containerId.slice(0, 12)} -> ${now.containerId.slice(0, 12)}) — it was recreated`)
      }
      if (was.imageId !== now.imageId) {
        found.push(`${id}/${name}: image changed (${was.imageId.slice(7, 19)} -> ${now.imageId.slice(7, 19)})`)
      }
      if (was.running !== now.running) {
        found.push(`${id}/${name}: running ${was.running} -> ${now.running}`)
      }
    }

    for (const [port, was] of Object.entries(unitState.ports ?? {})) {
      const now = after[id]?.ports?.[port]
      /*
       * A neighbour's port going from 200 to 502 is the failure this exists to
       * find: the container is still there and answering nothing, which a
       * container-id comparison alone would miss.
       */
      if (was !== now) {
        found.push(`${id}:127.0.0.1:${port} answered ${was} before and ${now} after`)
      }
    }
  }

  return found
}

const out = resolve(value('--out') ?? join(root, 'temp', 'deploy', 'production', `unit-isolation-${unit}.json`))
mkdirSync(dirname(out), { recursive: true })

console.log(`== before: neighbours of ${unit} ==`)
const before = readNeighbours(unit)
for (const [id, state] of Object.entries(before)) {
  for (const [name, container] of Object.entries(state.containers)) {
    console.log(`  ${id}/${name}  ${container.present ? container.containerId.slice(0, 12) : 'absent'}  ${container.present ? (container.running ? 'running' : 'stopped') : ''}`)
  }
  console.log(`  ${id} ports  ${Object.entries(state.ports).map(([port, code]) => `${port}=${code}`).join(' ')}`)
}

console.log(`\n== running the ${unit} deployment ==`)
console.log(`  ${command}`)
let deploymentError
try {
  const output = remote(command, { timeout: 1_800_000, stdio: ['ignore', 'pipe', 'pipe'] })
  console.log(output.split('\n').slice(-8).map(line => `  ${line}`).join('\n'))
} catch (error) {
  deploymentError = String(error?.stderr ?? error?.message ?? error).slice(0, 2000)
  console.log(`  FAILED: ${deploymentError.slice(0, 400)}`)
}

console.log(`\n== after: neighbours of ${unit} ==`)
const after = readNeighbours(unit)
for (const [id, state] of Object.entries(after)) {
  for (const [name, container] of Object.entries(state.containers)) {
    console.log(`  ${id}/${name}  ${container.present ? container.containerId.slice(0, 12) : 'absent'}  ${container.present ? (container.running ? 'running' : 'stopped') : ''}`)
  }
  console.log(`  ${id} ports  ${Object.entries(state.ports).map(([port, code]) => `${port}=${code}`).join(' ')}`)
}

const found = differences(before, after)

const report = {
  schema: 'zeus.ecosystem.unit-isolation/v1',
  host,
  unit,
  command,
  checkedAt: new Date().toISOString(),
  before,
  after,
  differences: found,
  verdict: found.length === 0 ? 'ISOLATED' : 'TOUCHED_ANOTHER_UNIT',
  ...(deploymentError ? { deploymentError } : {}),
}

writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)

console.log('')
if (found.length === 0) {
  console.log('ISOLATED — no neighbouring container, image or port changed')
} else {
  console.log(`TOUCHED_ANOTHER_UNIT — ${found.length} difference(s)`)
  for (const difference of found) console.log(`  ${difference}`)
}
console.log(`report: ${out}`)

process.exitCode = found.length === 0 ? 0 : 1
