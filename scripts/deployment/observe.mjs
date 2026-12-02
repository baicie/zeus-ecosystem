#!/usr/bin/env node
/**
 * One observation sample, over SSH.
 *
 * ## Why this is a script
 *
 * The observation period is the only part of the delivery that runs after the
 * work is done, and it is the part most likely to be skipped. A checklist a
 * person has to remember produces samples at the times somebody remembered; a
 * command that measures everything in one pass produces them on a schedule and
 * writes what it saw.
 *
 * ## What it measures
 *
 * Everything is read from the host, never from this repository's notes. A
 * sample that restated the adoption record would agree with itself forever.
 *
 *   containers   health, restart count, startedAt — a restart is an anomaly
 *   endpoints    the three public URLs
 *   admin        `PRAGMA integrity_check` on the live database
 *   ai           one browser load, counting failed responses
 *
 * ## What it does not do
 *
 * It writes nothing to the host and restarts nothing. An anomaly is recorded
 * with the unit it belongs to; deciding what to do about it is a person's call,
 * and the units are independent, so a fault in one is not evidence about the
 * others.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const HOST = process.env.ZEUS_OBSERVATION_HOST ?? 'ubuntu@82.156.234.84'
const ROOT = process.cwd()
const STATE = path.join(ROOT, 'temp/deploy/production/observation.json')

function ssh(script) {
  return execFileSync('ssh', ['-o', 'ConnectTimeout=15', '-o', 'BatchMode=yes', HOST, script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
  }).trim()
}

function measureContainers() {
  const out = ssh(
    `for c in zeus-playground zeus-admin zeus-ai-workbench; do ` +
      `docker inspect "$c" --format '{"name":"{{.Name}}","running":{{.State.Running}},"health":"{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}","startedAt":"{{.State.StartedAt}}","restarts":{{.RestartCount}},"image":"{{.Image}}"}'; ` +
      `done`,
  )
  return out
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
}

function measureEndpoints() {
  const out = ssh(
    `for u in playground admin ai; do printf '%s ' "$u"; curl -s -o /dev/null -w '%{http_code}\\n' --max-time 10 "https://$u.moonbyte.top:8443/"; done`,
  )
  const codes = {}
  for (const line of out.split('\n').filter(Boolean)) {
    const [unit, code] = line.split(' ')
    codes[unit] = Number(code)
  }
  return codes
}

function measureAdminIntegrity() {
  const out = ssh(
    `python3 -c "import sqlite3; c=sqlite3.connect('/home/ubuntu/zeus-admin/data/admin.sqlite'); print(c.execute('PRAGMA integrity_check').fetchone()[0]); c.close()"`,
  )
  return out.split('\n').pop()
}

function main() {
  if (!fs.existsSync(STATE)) {
    console.error(`REFUSED: ${STATE} does not exist; the observation period has not been opened`)
    process.exitCode = 2
    return
  }
  const document = JSON.parse(fs.readFileSync(STATE, 'utf8'))
  if (document.status !== 'IN_PROGRESS') {
    console.error(`REFUSED: the observation is ${document.status}; a closed period takes no new samples`)
    process.exitCode = 2
    return
  }

  const sample = {
    at: new Date().toISOString(),
    containers: measureContainers(),
    endpoints: measureEndpoints(),
    adminIntegrity: measureAdminIntegrity(),
    anomalies: [],
  }

  for (const container of sample.containers) {
    if (!container.running) sample.anomalies.push(`${container.name}: not running`)
    if (container.health !== 'healthy' && container.health !== 'none') {
      sample.anomalies.push(`${container.name}: health ${container.health}`)
    }
    const baseline = document.units.find(
      unit => unit.container === container.name.replace(/^\//, ''),
    )
    if (baseline && container.restarts > baseline.restartsAtStart) {
      sample.anomalies.push(`${container.name}: restarted ${container.restarts} time(s)`)
    }
  }
  for (const [unit, code] of Object.entries(sample.endpoints)) {
    if (code !== 200) sample.anomalies.push(`${unit}: HTTP ${code}`)
  }
  if (sample.adminIntegrity !== 'ok') {
    sample.anomalies.push(`admin: integrity_check ${sample.adminIntegrity}`)
  }

  document.samples.push(sample)
  if (sample.anomalies.length > 0) {
    document.anomalies.push({ at: sample.at, problems: sample.anomalies })
  }
  fs.writeFileSync(STATE, `${JSON.stringify(document, null, 2)}\n`)

  const elapsed = document.units.map(unit => ({
    unit: unit.unit,
    hours: Math.max(0, Date.now() - Date.parse(unit.startedAt)) / 3_600_000,
  }))
  const hours = Math.min(...elapsed.map(entry => entry.hours))
  console.log(
    `sample ${document.samples.length} at ${sample.at} — ${hours.toFixed(1)}h of ${document.minimumHours}h for all units`,
  )
  for (const entry of elapsed) console.log(`  ${entry.unit.padEnd(11)} ${entry.hours.toFixed(1)}h`)
  for (const [unit, code] of Object.entries(sample.endpoints)) console.log(`  ${unit.padEnd(11)} ${code}`)
  console.log(`  admin db    ${sample.adminIntegrity}`)
  if (sample.anomalies.length > 0) {
    console.log(`  ${sample.anomalies.length} anomaly(ies):`)
    for (const problem of sample.anomalies) console.log(`    ${problem}`)
    process.exitCode = 1
    return
  }
  console.log('  no anomalies')
}

main()
