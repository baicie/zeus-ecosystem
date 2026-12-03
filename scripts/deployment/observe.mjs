#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { writeJsonAtomic } from './journal.mjs'
import { observeBrowser } from './observation-browser.mjs'
import { OBSERVATION_FILE, browserProblems, healthProblems, observationProgress, readObservationJournals } from './observation-window.mjs'
import { readTopology } from './production-topology.mjs'
import { acquireDeploymentLock } from './transaction.mjs'

const ROOT = process.cwd()
const STATE = path.join(ROOT, OBSERVATION_FILE)
const topology = readTopology(ROOT)
const host = process.env.ZEUS_OBSERVATION_HOST ?? `ubuntu@${topology.host.measuredOn}`
const layout = JSON.parse(readFileSync(path.join(ROOT, 'infra/deployment/host-validation/production.layout.json')))

function ssh(command, input) {
  return execFileSync('ssh', ['-o', 'ConnectTimeout=15', '-o', 'BatchMode=yes', '--', host, command], {
    encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 90_000,
  }).trim()
}

function measureContainers() {
  const format = '{"id":"{{.Id}}","name":"{{.Name}}","running":{{.State.Running}},"health":"{{if .State.Health}}{{.State.Health.Status}}{{end}}","startedAt":"{{.State.StartedAt}}","restarts":{{.RestartCount}},"image":"{{.Image}}"}'
  return ssh(`docker inspect --format '${format}' zeus-playground zeus-admin zeus-ai-workbench`)
    .split('\n').map(line => JSON.parse(line))
}

function measureAdmin(committedAt) {
  return JSON.parse(ssh('python3 -', `
import json, sqlite3
db = sqlite3.connect("file:/home/ubuntu/zeus-admin/data/admin.sqlite?mode=ro", uri=True, timeout=5)
db.execute("PRAGMA query_only=ON")
integrity = [row[0] for row in db.execute("PRAGMA integrity_check")]
outcomes = dict(db.execute("SELECT outcome, count(*) FROM audit_logs WHERE action='login' AND created_at>=? GROUP BY outcome", (${JSON.stringify(new Date(committedAt).toISOString())},)))
print(json.dumps({"integrity": "ok" if integrity == ["ok"] else "failed", "successfulLogins": outcomes.get("success", 0), "deniedLogins": outcomes.get("denied", 0)}))
db.close()
`))
}

function measureEndpoints() {
  const targets = {
    playground: layout.products['native-lab'],
    admin: layout.products.admin,
    ai: layout.products['ai-workbench'],
  }
  return Object.fromEntries(Object.entries(targets).map(([unit, url]) => {
    try {
      const code = ssh(`curl --noproxy '*' -k -s -o /dev/null -w '%{http_code}' --max-time 15 '${url}'`)
      return [unit, Number(code)]
    } catch {
      return [unit, null]
    }
  }))
}

async function collect(document, journals) {
  const measurementErrors = []
  async function measure(label, action, fallback) {
    try { return await action() }
    catch { measurementErrors.push(`${label}: measurement unavailable`); return fallback }
  }
  const containers = await measure('containers', measureContainers, [])
  const database = await measure('admin database', () => measureAdmin(journals.admin.updatedAt), {})
  const endpoints = measureEndpoints()
  const endpointErrors = Object.entries(endpoints).filter(([, status]) => status === null).map(([unit]) => unit)
  const browser = await measure('browser', () => observeBrowser(layout, topology.host.measuredOn), null)
  const invalid = measurementErrors.length > 0 || endpointErrors.length > 0
  const sample = {
    at: new Date().toISOString(), containers, endpoints, adminIntegrity: database.integrity ?? null,
    loginAudit: { since: journals.admin.updatedAt, successful: database.successfulLogins ?? null, denied: database.deniedLogins ?? null },
    browser, valid: !invalid, anomalies: [],
    ...(endpointErrors.length ? { endpointErrors } : {}),
    ...(invalid ? { measurementErrors } : {}),
  }
  sample.anomalies = [...healthProblems(sample, document.units), ...browserProblems(sample, document.units)]
  document.samples.push(sample)
  if (invalid) {
    document.measurementFailures = [...(document.measurementFailures ?? []), { at: sample.at, problems: measurementErrors }]
  }
  else if (sample.anomalies.length) document.anomalies.push({ at: sample.at, problems: sample.anomalies })
  return sample
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && args[0] !== '--watch')) throw Error('usage: node scripts/deployment/observe.mjs [--watch]')
  const watch = args.includes('--watch')
  const lock = acquireDeploymentLock(path.join(path.dirname(STATE), 'observation-lock'))
  try {
    do {
      const document = JSON.parse(readFileSync(STATE))
      const journals = readObservationJournals(ROOT)
      const before = observationProgress(document, Date.now(), journals)
      if (before.complete) {
        console.log(`已满足观察期，最后样本 ${before.observedThrough}`)
        return
      }
      if (document.schema !== 'zeus.ecosystem.production-observation/v1' || !before.earliestCompletion ||
          !Number.isFinite(before.minimumHours) || before.minimumHours < 48 ||
          !Array.isArray(document.samples) || !Array.isArray(document.anomalies)) {
        throw Error(before.problems.join('\n') || 'no verified journal boundary')
      }
      for (const baseline of before.units) {
        const unit = document.units.find(entry => entry.unit === baseline.unit)
        Object.assign(unit, { committedAt: baseline.committedAt, deployId: baseline.deployId, journalSha256: baseline.journalSha256 })
        if (baseline.containerId) unit.containerId = baseline.containerId
      }
      const starts = before.units.map(unit => Date.parse(unit.committedAt))
      document.startedAt = new Date(Math.min(...starts)).toISOString()
      document.startedAtNote = 'Earliest COMMITTED journal timestamp. Each unit has its own committedAt and 48-hour window.'
      document.expectedIntervalMs ??= 3_600_000
      document.maximumAllowedGapMs ??= document.expectedIntervalMs * 3
      const sample = await collect(document, journals)
      const progress = observationProgress(document, Date.now(), journals)
      document.status = progress.complete ? 'COMPLETE' : 'IN_PROGRESS'
      document.observedThrough = progress.observedThrough
      document.earliestCompletion = progress.earliestCompletion
      if (progress.complete) document.completedAt = sample.at
      writeJsonAtomic(STATE, document)
      console.log(`sample ${document.samples.length} at ${sample.at} — ${progress.elapsedHours.toFixed(2)}h / ${progress.minimumHours}h, ${document.status}`)
      console.log(progress.units.map(unit => `${unit.unit} ${unit.elapsedHours.toFixed(2)}h`).join(', '))
      console.log(`sample anomalies: ${sample.anomalies.length}; history: ${document.anomalies.length}`)
      if (sample.anomalies.length) console.error(sample.anomalies.join('\n'))
      if (!sample.valid) console.error('measurement unavailable; this sample is excluded from the observed window')
      if (progress.complete) return
      const remaining = Date.parse(progress.earliestCompletion) - Date.now()
      if (!watch || remaining <= 0) {
        if (sample.anomalies.length || !sample.valid || remaining <= 0) process.exitCode = sample.valid ? 1 : 2
        return
      }
      await sleep(Math.min(3_600_000, remaining))
    } while (watch)
  } finally {
    lock.release()
  }
}

main().catch(error => {
  console.error(`observation: ${error.message}`)
  process.exitCode = 2
})
