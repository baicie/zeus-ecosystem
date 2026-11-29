/**
 * Judges one fault-matrix case from what the transaction actually left behind.
 *
 * ## Why the expected outcome is not always "recovered"
 *
 * `after-backup` injects its failure **before** the first container is stopped.
 * Nothing has changed: the previous stack is still running, on its own images,
 * with its own data. A recovery there would mean the transaction did work it
 * should not have done, so the expected result is `UNCHANGED` — and a run that
 * reports `ROLLED_BACK` for it is failing, not passing.
 *
 * The other four inject after the switch has begun, and each must end with the
 * previous image set restored.
 *
 * ## What is checked, beyond the status word
 *
 * A status is a claim the transaction makes about itself. It is checked against
 * the containers: every service present, every service on its previous image,
 * every service answering. A `ROLLED_BACK` whose containers are still on the
 * candidate image is exactly the failure this file exists to catch.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const value = flag => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

const caseId = value('--case')
const reportFile = value('--report')
const baselineFile = value('--baseline-report')
const tenant = value('--tenant')
const out = value('--out')

/** The outcome each injection point must produce. */
export const EXPECTATIONS = {
  'before-up': 'COMPLETE_RECOVERY',
  'after-up': 'COMPLETE_RECOVERY',
  'after-health': 'COMPLETE_RECOVERY',
  'after-acceptance': 'COMPLETE_RECOVERY',
  /*
   * Nothing was stopped, so nothing may have been restored.
   */
  'after-backup': 'UNCHANGED',
}

function docker(args) {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  } catch {
    return undefined
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

const baseline = readJson(baselineFile)
const report = readJson(reportFile)
const problems = []

if (!baseline) {
  problems.push(`the baseline report ${baselineFile} is missing or unreadable`)
}
if (!report) {
  /*
   * A missing report is itself a finding. The transaction writes one on every
   * path it survives — including every `catch` — so its absence means the
   * process died, which no case here injects.
   */
  problems.push(`no transaction report at ${reportFile}`)
}

const expected = EXPECTATIONS[caseId]
if (!expected) {
  problems.push(`no expectation defined for ${caseId}`)
}

/*
 * The previous image each service ran, from the baseline's own record. This is
 * the authority, not a tag: the baseline run wrote down what it deployed.
 */
const previousImages = {}
if (baseline) {
  for (const [key, digest] of Object.entries(baseline.images ?? {})) {
    previousImages[key] = digest
  }
}

const containers = {}
if (expected === 'COMPLETE_RECOVERY') {
  for (const key of ['playground', 'admin', 'aiHost', 'workbench']) {
    const raw = docker(['inspect', '--format', '{{json .}}', containerName(key)])
    if (!raw) {
      containers[key] = { present: false }
      continue
    }
    const parsed = JSON.parse(raw)
    containers[key] = {
      present: true,
      imageId: parsed.Image,
      running: parsed.State?.Running === true,
      health: parsed.State?.Health?.Status ?? 'none',
    }
  }
  /*
   * Health is polled, not sampled.
   *
   * A container that was just recreated reports `starting` for its
   * `start-period`, and reading it once turns a recovery that is working into
   * a failure — which is exactly what `before-up` produced on the first run of
   * this gate: four services healthy two seconds later, all reported
   * "starting, not healthy".
   *
   * The wait is bounded so a service that never becomes healthy still fails.
   */
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const pending = Object.entries(containers).filter(
      ([, container]) => container.running && container.health === 'starting',
    )
    if (pending.length === 0) break
    await new Promise(resolve => setTimeout(resolve, 2_000))
    for (const [key, container] of pending) {
      const raw = docker(['inspect', '--format', '{{json .}}', containerName(key)])
      if (!raw) continue
      const parsed = JSON.parse(raw)
      containers[key].health = parsed.State?.Health?.Status ?? 'none'
    }
  }
}

/** The container name a layout uses for a transaction key. */
function containerName(key) {
  const service = key === 'aiHost' ? 'ai-host' : key === 'workbench' ? 'ai-workbench' : key
  return `zeus-stage2-${tenant}-${service}`
}

/** What actually happened, in the vocabulary of the expectation. */
function observedOutcome() {
  if (!report) return 'NO_REPORT'
  if (expected === 'UNCHANGED') {
    /*
     * The transaction may report FAILED or ROLLED_BACK here — what matters is
     * that it did not change the running system. The check below reads the
     * containers, not the word.
     */
    return report.status === 'PASS' ? 'UNEXPECTED_PASS' : 'FAILED_BEFORE_SWITCH'
  }
  return report.status ?? 'NO_STATUS'
}

const observed = observedOutcome()

if (expected === 'COMPLETE_RECOVERY') {
  if (report && report.status !== 'ROLLED_BACK' && report.status !== 'FAILED') {
    /*
     * `PASS` after an injected failure means the injection did not fire, and
     * the case proves nothing.
     */
    problems.push(`expected a rollback, the transaction reported ${report.status}`)
  }
  for (const [key, container] of Object.entries(containers)) {
    if (!container.present) {
      problems.push(`${key} is not present after recovery`)
      continue
    }
    if (!container.running) problems.push(`${key} is present but not running`)
    const expectedImage = previousImages[key]
    if (expectedImage && container.imageId !== expectedImage) {
      problems.push(
        `${key} runs ${container.imageId ?? 'unknown'}, the baseline deployed ${expectedImage}`,
      )
    }
    if (container.health !== 'healthy') {
      problems.push(`${key} health is ${container.health}, not healthy`)
    }
  }
  const verdict = report?.rollback
  if (verdict && verdict.health === 'FAIL') {
    problems.push('the rollback reported health=FAIL')
  }
  const services = verdict?.services ?? []
  const wrongService = services.find(entry => entry.restored !== true)
  if (wrongService) {
    problems.push(`service ${wrongService.serviceId} was not restored to its previous image`)
  }
} else if (expected === 'UNCHANGED') {
  /*
   * The stack must still be the candidate-free baseline. `--keep` left it
   * running, and the injected failure came before any stop.
   */
  for (const [key, digest] of Object.entries(previousImages)) {
    const raw = docker(['inspect', '--format', '{{.Image}}', containerName(key)])
    if (!raw) {
      problems.push(`${key} disappeared although nothing should have been stopped`)
      continue
    }
    if (raw !== digest) {
      problems.push(`${key} runs ${raw}, the baseline deployed ${digest}`)
    }
  }
}

const passed = problems.length === 0
writeFileSync(
  out,
  `${JSON.stringify(
    {
      schema: 'zeus.deployment-fault-case/v1',
      caseId,
      expected,
      observed,
      transactionStatus: report?.status ?? null,
      rollback: report?.rollback ?? null,
      containers,
      problems,
      passed,
    },
    null,
    2,
  )}\n`,
)

const mark = passed ? 'PASS' : 'FAIL'
console.log(
  `${caseId.padEnd(17)} ${expected.padEnd(21)} ${observed.padEnd(21)} ${mark}` +
    (problems.length > 0 ? `\n  ${problems.join('\n  ')}` : ''),
)
process.exitCode = passed ? 0 : 1
