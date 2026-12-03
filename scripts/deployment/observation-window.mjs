import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { JOURNAL_SCHEMA } from './journal.mjs'
import { ADOPTION_ORDER } from './production-topology.mjs'

const HOUR = 3_600_000
export const OBSERVATION_FILE = 'temp/deploy/production/observation.json'

export function readObservationJournals(root) {
  return Object.fromEntries(ADOPTION_ORDER.map(unit => {
    const file = path.join(root, 'temp/deploy/production/adoption', `${unit}.journal.json`)
    try {
      const bytes = readFileSync(file)
      return [unit, { ...JSON.parse(bytes), fileSha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}` }]
    } catch (error) {
      if (error.code === 'ENOENT') return [unit, null]
      throw error
    }
  }))
}

function committedBaseline(unit, journal) {
  const keys = Object.keys(journal?.images ?? {})
  return journal?.schema === JOURNAL_SCHEMA && journal.mode === 'online' &&
    journal.phase === 'COMMITTED' && journal.deploymentUnit === unit.unit &&
    typeof journal.deployId === 'string' && journal.deployId.length > 0 &&
    (!unit.deployId || unit.deployId === journal.deployId) &&
    (!unit.committedAt || unit.committedAt === journal.updatedAt) &&
    (!unit.journalSha256 || unit.journalSha256 === journal.fileSha256) &&
    Number.isFinite(Date.parse(journal.updatedAt)) && keys.length === 1 &&
    /^sha256:[0-9a-f]{64}$/.test(unit.imageDigest) && journal.images[keys[0]] === unit.imageDigest &&
    typeof unit.container === 'string' && journal.scope?.containerNames?.[keys[0]] === unit.container &&
    Date.parse(unit.startedAt) <= Date.parse(journal.updatedAt) &&
    Number.isInteger(unit.restartsAtStart) && unit.restartsAtStart >= 0
}

export function healthProblems(sample, units) {
  const problems = []
  const containers = Array.isArray(sample?.containers) ? sample.containers : []
  if (containers.length !== units.length) problems.push('unexpected container count')
  for (const unit of units) {
    const matches = containers.filter(container => container?.name === `/${unit.container}`)
    const actual = matches[0]
    if (matches.length !== 1 || actual.running !== true || actual.health !== 'healthy') {
      problems.push(`${unit.unit}: missing or unhealthy container`)
    } else if (actual.startedAt !== unit.startedAt || actual.image !== unit.imageDigest ||
        actual.restarts !== unit.restartsAtStart || (sample.browser && !/^[0-9a-f]{64}$/.test(actual.id)) ||
        (unit.containerId && actual.id && actual.id !== unit.containerId)) {
      problems.push(`${unit.unit}: container identity or restart count changed`)
    }
    if (sample?.endpoints?.[unit.unit] !== 200) problems.push(`${unit.unit}: endpoint unavailable`)
  }
  if (sample?.adminIntegrity !== 'ok') problems.push('admin: missing or failing database integrity check')
  return problems
}

export function browserProblems(sample, units) {
  const problems = []
  if (!sample?.browser) return problems
  const audit = sample.loginAudit
  const admin = units.find(unit => unit.unit === 'admin')
  if (!audit || audit.since !== admin?.committedAt ||
      ![audit.successful, audit.denied].every(count => Number.isSafeInteger(count) && count >= 0)) {
    problems.push('admin: missing login audit counts for the committed window')
  }
  const measurements = {
    playground: { sandboxHttp: 200, compileErrors: 0, previewReady: true, csp: true },
    admin: { loginForm: true, apiHealthy: true, anonymousSessionStatus: 401, anonymousSettingsStatus: 401 },
    ai: { byokComposer: true, vaultRoundTrip: true, conversationRoundTrip: true, unexpectedHostRequests: 0 },
  }
  for (const [unit, checks] of Object.entries(measurements)) {
    const result = sample.browser?.[unit]
    const required = { http: 200, pageErrors: 0, failedResponses: 0, failedRequests: 0, ...checks }
    for (const [key, expected] of Object.entries(required)) {
      if (result?.[key] !== expected) problems.push(`${unit}: browser ${key} missing or outside its expected value`)
    }
  }
  const sources = sample.browser?.ai?.connectSrc
  if (!Array.isArray(sources) || !sources.includes("'self'") ||
      sources.some(source => source !== "'self'" && !/^https:\/\/[a-z\d.-]+(?::\d+)?$/i.test(source))) {
    problems.push('ai: missing or unrestricted connect-src policy')
  }
  return problems
}

export function sampleProblems(sample, units) {
  return [...healthProblems(sample, units), ...browserProblems(sample, units)]
}

export function observationProgress(observation, now, journals) {
  const minimumHours = observation?.minimumHours
  const expectedIntervalMs = Number.isFinite(observation?.expectedIntervalMs) && observation.expectedIntervalMs > 0
    ? observation.expectedIntervalMs
    : HOUR
  const maximumAllowedGapMs = Number.isFinite(observation?.maximumAllowedGapMs) &&
      observation.maximumAllowedGapMs >= expectedIntervalMs
    ? observation.maximumAllowedGapMs
    : expectedIntervalMs * 3
  const problems = []
  if (observation?.schema !== 'zeus.ecosystem.production-observation/v1' ||
      !Number.isFinite(minimumHours) || minimumHours < 48) problems.push('invalid observation policy')
  const units = []
  const baselines = Array.isArray(observation?.units) ? observation.units : []
  if (baselines.length !== ADOPTION_ORDER.length) problems.push('expected exactly three units')
  for (const unit of ADOPTION_ORDER) {
    const matches = baselines.filter(entry => entry?.unit === unit)
    const journal = journals?.[unit]
    if (matches.length !== 1 || !committedBaseline(matches[0], journal) || Date.parse(journal.updatedAt) > now) {
      problems.push(`${unit}: missing or mismatched COMMITTED journal for the observed unit`)
    } else {
      units.push({ ...matches[0], unit, deployId: journal.deployId, committedAt: journal.updatedAt, journalSha256: journal.fileSha256 })
    }
  }
  const samples = Array.isArray(observation?.samples) ? observation.samples : []
  const validTimes = []
  const browserValidTimes = []
  let last = null
  const allCommittedAt = Math.max(...units.map(unit => Date.parse(unit.committedAt)))
  const requestedCoverageStart = Date.parse(observation?.coverageStartAt)
  const coverageStartAt = Number.isFinite(requestedCoverageStart)
    ? Math.max(allCommittedAt, requestedCoverageStart)
    : allCommittedAt
  for (const sample of samples) {
    const time = Date.parse(sample?.at)
    if (!Number.isFinite(time) || time > now || (last !== null && time <= last)) {
      problems.push('sample timestamps must be real, increasing and in the past')
      break
    }
    last = time
    const measurementOnly =
      sample?.valid === false &&
      Array.isArray(sample.measurementErrors) &&
      sample.measurementErrors.length > 0 &&
      Object.values(sample.endpoints ?? {}).every(status => status === null)
    if (measurementOnly) continue
    if (units.length === ADOPTION_ORDER.length) {
      const health = healthProblems(sample, units)
      const browser = browserProblems(sample, units)
      if (!health.length) {
        if (time >= coverageStartAt) validTimes.push(time)
        for (const unit of units) {
          unit.containerId ??= sample.containers.find(container => container.name === `/${unit.container}`).id
        }
        if (sample.browser && !browser.length && time >= coverageStartAt) browserValidTimes.push(time)
      }
      for (const problem of [...health, ...browser]) problems.push(`${sample.at}: ${problem}`)
      if (health.length === 0 && browser.length === 0 &&
          (!Array.isArray(sample.anomalies) || sample.anomalies.length > 0)) {
        problems.push(`${sample.at}: unresolved or unknown anomalies`)
      }
    } else if (!Array.isArray(sample.anomalies) || sample.anomalies.length > 0) {
      problems.push(`${sample.at}: unresolved or unknown anomalies`)
    }
  }
  if (!Array.isArray(observation?.anomalies) || observation.anomalies.length) problems.push('unresolved or unknown observation anomalies')
  const deadlines = units.map(unit => Date.parse(unit.committedAt) + minimumHours * HOUR)
  const latestDeadline = Math.max(...deadlines)
  const allValidTimes = units.length === ADOPTION_ORDER.length ? [coverageStartAt, ...validTimes] : validTimes
  const firstValid = validTimes[0] ?? null
  const lastValid = validTimes.at(-1) ?? null
  const maximumObservedGapMs = allValidTimes.length < 2
    ? 0
    : Math.max(...allValidTimes.slice(1).map((time, index) => time - allValidTimes[index]))
  const coveredDurationMs = firstValid === null || lastValid === null ? 0 : lastValid - firstValid
  const firstBrowserSample = browserValidTimes[0] ?? null
  const lastBrowserSample = browserValidTimes.at(-1) ?? null
  const validSamples = validTimes.length
  const invalidSamples = samples.filter(sample => sample?.valid === false).length
  const coverageCompletionAt = coverageStartAt + minimumHours * HOUR
  const earliestCompletion = units.length === ADOPTION_ORDER.length && Number.isFinite(latestDeadline)
    ? new Date(Math.max(latestDeadline, coverageCompletionAt)).toISOString()
    : null
  const measured = units.map(unit => ({
    ...unit,
    elapsedHours: lastValid === null ? 0 : Math.max(0, lastValid - Date.parse(unit.committedAt)) / HOUR,
  }))
  const elapsedHours = measured.length === ADOPTION_ORDER.length ? Math.min(...measured.map(unit => unit.elapsedHours)) : 0
  const minimumMs = minimumHours * HOUR
  const requiredSamples = Math.ceil(minimumMs / maximumAllowedGapMs)
  const coverageComplete =
    firstValid !== null && lastValid !== null &&
    firstValid - coverageStartAt <= maximumAllowedGapMs &&
    maximumObservedGapMs <= maximumAllowedGapMs &&
    coveredDurationMs + maximumAllowedGapMs >= minimumMs &&
    validSamples >= requiredSamples &&
    lastValid >= latestDeadline &&
    firstBrowserSample !== null &&
    lastBrowserSample !== null && lastBrowserSample >= latestDeadline
  return {
    complete: problems.length === 0 && coverageComplete,
    observedThrough: lastValid === null ? null : new Date(lastValid).toISOString(),
    earliestCompletion, minimumHours, elapsedHours, units: measured, problems,
    coverage: {
      coverageStartAt: new Date(coverageStartAt).toISOString(),
      expectedIntervalMs,
      maximumAllowedGapMs,
      firstValidSampleAt: firstValid === null ? null : new Date(firstValid).toISOString(),
      lastValidSampleAt: lastValid === null ? null : new Date(lastValid).toISOString(),
      validSamples,
      invalidSamples,
      maximumObservedGapMs,
      coveredDurationMs,
      requiredSamples,
      browserValidSamples: browserValidTimes.length,
      firstBrowserSampleAt: firstBrowserSample === null ? null : new Date(firstBrowserSample).toISOString(),
      lastBrowserSampleAt: lastBrowserSample === null ? null : new Date(lastBrowserSample).toISOString(),
      unresolvedAnomalies: Array.isArray(observation?.anomalies) ? observation.anomalies.length : 0,
    },
  }
}
