/**
 * Closing an incident journal that the engine must never replay.
 *
 * ## The problem this solves
 *
 * The journal from 2026-12-01 records `deploymentUnit: full-stack` for a
 * Playground deployment, a previous state naming four containers, and no
 * scope. Every one of those is wrong in a way that matters: a recovery reading
 * it would try to restore a four-service stack from a one-service deployment
 * and repeat the incident one process later.
 *
 * The new code refuses such a journal — `recover` requires a scope and this
 * record has none. That leaves two ways to unblock the host, and only one is
 * honest:
 *
 *   * edit the journal's phase to `ROLLED_BACK` by hand, which erases the
 *     record of what happened and tells the next process a story nobody
 *     verified;
 *   * write a separate closure document that says what was done, by whom, with
 *     what evidence, and leave the original untouched.
 *
 * This module does the second. The journal stays as it is — still
 * `RECOVERY_REQUIRED`, still naming four containers, still unscoped — and
 * `deploy:recover` keeps refusing it. The closure is what a human reads, and
 * what a later audit reads, to learn why that refusal is correct.
 *
 * ## Why the state is not `RESOLVED`
 *
 * The directive is explicit that service recovery, data-integrity confirmation,
 * defect remediation and adoption success are four different things, and the
 * accident's data story ends at `DATA_LOSS_UNKNOWN`: the containers were
 * restarted from their own image ids with their data directories untouched,
 * which is consistent with no loss, and a consistency check of an empty database
 * is not proof about the writes that were in flight when it was stopped.
 *
 * A closure that said `RESOLVED` would be claiming the last of those from the
 * first. It says what is known and names what is not.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const CLOSURE_SCHEMA = 'zeus.ecosystem.incident-closure/v1'

/**
 * The four facts a closure keeps apart.
 *
 * Each is answered on its own evidence, and none is allowed to stand in for
 * another. `SERVICE_RESTORED` is a container check; `DATA_INTEGRITY` is a
 * database check; `DEFECT_REMEDIATED` is a code change with a regression test;
 * `ADOPTION` is a deployment that ran.
 */
export const CLOSURE_STATES = Object.freeze({
  RESTORED: 'RESTORED',
  NOT_RESTORED: 'NOT_RESTORED',
  UNKNOWN: 'UNKNOWN',
})

export const DATA_VERDICTS = Object.freeze({
  /** A pre-incident snapshot exists and matches; loss is provably zero. */
  NO_LOSS: 'NO_LOSS',
  /** No pre-incident snapshot exists, so zero loss cannot be shown. */
  DATA_LOSS_UNKNOWN: 'DATA_LOSS_UNKNOWN',
  KNOWN_LOSS: 'KNOWN_LOSS',
})

/**
 * Builds the closure document for one journal.
 *
 * Every field is supplied by the caller from a measurement; nothing is
 * defaulted. A closure with a guessed field is worse than none, because it is
 * read as if it had been checked.
 */
export function buildIncidentClosure({
  deployId,
  journal,
  recoveredAt,
  recoveredBy,
  services,
  data,
  remediation,
  evidence,
  notes = [],
}) {
  const problems = []

  if (typeof deployId !== 'string' || deployId.length === 0) problems.push('deployId is required')
  if (typeof recoveredAt !== 'string' || Number.isNaN(Date.parse(recoveredAt))) {
    problems.push('recoveredAt must be an ISO timestamp')
  }
  if (typeof recoveredBy !== 'string' || recoveredBy.length === 0) {
    problems.push('recoveredBy is required: a recovery with no actor is not a record')
  }
  if (!Array.isArray(services) || services.length === 0) {
    problems.push('services must name every service that was restored')
  }
  for (const service of services ?? []) {
    if (typeof service.containerId !== 'string' || service.containerId.length === 0) {
      problems.push(`${service.name ?? '<unnamed>'}: containerId is required`)
    }
    if (typeof service.imageId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(service.imageId)) {
      problems.push(`${service.name ?? '<unnamed>'}: imageId must be a sha256 digest`)
    }
    if (!Object.values(CLOSURE_STATES).includes(service.state)) {
      problems.push(`${service.name ?? '<unnamed>'}: state must be one of ${Object.values(CLOSURE_STATES).join(', ')}`)
    }
  }
  if (!data || !Object.values(DATA_VERDICTS).includes(data.verdict)) {
    problems.push(`data.verdict must be one of ${Object.values(DATA_VERDICTS).join(', ')}`)
  }
  if (data?.verdict === DATA_VERDICTS.NO_LOSS) {
    /*
     * The claim that allows `NO_LOSS` is a comparison against a snapshot taken
     * before the incident. Without one there is nothing to compare, and saying
     * `NO_LOSS` anyway is the exact substitution the directive forbids.
     */
    if (typeof data.baselineEvidence !== 'string' || data.baselineEvidence.length === 0) {
      problems.push('data.verdict NO_LOSS requires baselineEvidence naming the pre-incident snapshot it was compared against')
    }
  }
  if (problems.length > 0) {
    throw new Error(`the incident closure is incomplete: ${problems.join('; ')}`)
  }

  const document = {
    schema: CLOSURE_SCHEMA,
    deployId,
    /*
     * The journal's own claim, recorded beside the closure rather than
     * replaced. A reader comparing the two sees what the engine believed and
     * what was actually true.
     */
    journal: {
      phase: journal?.phase,
      deploymentUnit: journal?.deploymentUnit,
      recordedAt: journal?.updatedAt,
      recordedContainers: journal?.containers ? Object.keys(journal.containers) : undefined,
      hasScope: journal?.scope !== undefined,
    },
    recoveredAt,
    recoveredBy,
    services,
    data,
    remediation,
    evidence,
    notes,
    /*
     * A closure is never `RESOLVED`.
     *
     * `data.verdict` may be; the incident as a whole is a set of four answers
     * that are allowed to differ, and collapsing them into one word is how a
     * `DATA_LOSS_UNKNOWN` disappears from a status page.
     */
    overall: data?.verdict === DATA_VERDICTS.NO_LOSS ? 'CLOSED' : 'CLOSED_WITH_OPEN_QUESTION',
  }

  return {
    ...document,
    closureSha256: `sha256:${createHash('sha256').update(canonical(document)).digest('hex')}`,
  }
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`
}

/**
 * Writes the closure beside the journal it describes.
 *
 * Beside, not inside: the journal directory is the transaction's and the
 * transaction owns every file in it. The closure is a record *about* that
 * transaction, written after it, by a different process.
 */
export function writeIncidentClosure(stateDir, deployId, closure) {
  const file = path.join(stateDir, 'incidents', `${deployId}.closure.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, `${JSON.stringify(closure, null, 2)}\n`, { mode: 0o600 })
  return file
}

/** Whether a journal is one the engine must refuse to replay. */
export function journalIsUnreplayable(journal) {
  const problems = []
  if (journal?.scope === undefined) {
    problems.push('the journal records no scope, so nothing says what this deployment owned')
  }
  if (journal?.phase === 'RECOVERY_REQUIRED') {
    problems.push('the journal is in RECOVERY_REQUIRED and was not repaired by the engine')
  }
  return { unreplayable: problems.length > 0, problems }
}
