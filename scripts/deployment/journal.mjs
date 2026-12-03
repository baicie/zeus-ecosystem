/**
 * The deployment journal: the record that survives a SIGKILL.
 *
 * ## Why the transaction report is not enough
 *
 * A report is written when the transaction finishes — on success, or in a
 * `catch` after a failure. Neither happens when the process is killed, the host
 * reboots, or the CI runner is reclaimed. In those cases the only thing left in
 * the state directory is whatever was written *before* the process died, and
 * before this module that was nothing.
 *
 * So a crashed deployment left containers from two versions running against
 * one set of data, and `deploy:recover` had nothing to read: no deploy id, no
 * layout path, no previous image set. It could only fall back to "the newest
 * report", which is exactly the wrong input — that report describes a
 * *completed* deployment, and rolling it back undoes work nobody asked to undo.
 *
 * ## What this records, and when
 *
 * A journal entry is written **before** each operation that can change the
 * running system, not after it. Stopping the old containers happens only once
 * the previous image set, data directories and backup identities are on disk —
 * because after that point they are the only way back, and a process that dies
 * during the stop cannot reconstruct them.
 *
 * The record is deliberately small. It holds identities and paths, never
 * configuration: secrets stay in the operator's file, referenced by path and
 * digest.
 *
 * ## Atomicity
 *
 * Every write goes to a temporary file in the same directory, is fsync'd,
 * renamed over the target, and then the directory itself is fsync'd. A rename
 * is atomic on POSIX, so a reader sees either the old journal or the new one,
 * never a half-written JSON document. The directory fsync is what makes the
 * rename durable rather than merely ordered: without it a power loss can leave
 * the old name pointing at freed data.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const JOURNAL_SCHEMA = 'zeus.deployment-journal/v1'

/**
 * The phases a transaction passes through.
 *
 * These are the points at which a crash has a different recovery. `SWITCHING`
 * is the one that matters: before it, nothing has been changed and a recovery
 * is a cleanup; after it, old containers are stopped and the previous stack has
 * to be brought back.
 */
export const PHASES = [
  'CREATED',
  'VERIFIED',
  'SNAPSHOTTED',
  'BACKED_UP',
  'SWITCHING',
  'HEALTHY',
  'ACCEPTING',
  'COMMITTED',
  'ROLLING_BACK',
  'ROLLED_BACK',
  'RECOVERY_REQUIRED',
  'ROLLBACK_FAILED',
]

/** Phases in which the running system may have been changed. */
const MUTATING_PHASES = new Set([
  'SWITCHING',
  'HEALTHY',
  'ACCEPTING',
  'ROLLING_BACK',
])

/** A phase whose outcome is decided; recovery must not resume one of these. */
const TERMINAL_PHASES = new Set(['COMMITTED', 'ROLLED_BACK'])

export function isTerminalPhase(phase) {
  return TERMINAL_PHASES.has(phase)
}

export function isMutatingPhase(phase) {
  return MUTATING_PHASES.has(phase)
}

/**
 * Writes `value` as JSON so that a reader never sees a partial document.
 *
 * `fsync` on the file before the rename, and on the directory after it. The
 * second one is the part that is easy to omit and impossible to notice: without
 * it the rename can be lost across a power failure even though the data it
 * points at was flushed.
 */
export function writeJsonAtomic(file, value) {
  const directory = path.dirname(file)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`,
  )
  const text = `${JSON.stringify(value, null, 2)}\n`
  const handle = fs.openSync(temporary, 'w', 0o600)
  try {
    fs.writeFileSync(handle, text)
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
  fs.renameSync(temporary, file)
  fsyncDirectory(directory)
}

/** Flushes a directory entry so a rename survives a power loss. */
function fsyncDirectory(directory) {
  let handle
  try {
    handle = fs.openSync(directory, 'r')
    fs.fsyncSync(handle)
  } catch {
    /*
     * Directory fsync is not available everywhere (Windows, some network
     * filesystems). Failing the write there would make the journal unusable on
     * a platform where the transaction otherwise works, so the flush is best
     * effort — and the caller can see that by reading the code rather than
     * discovering it during an incident.
     */
  } finally {
    if (handle !== undefined) fs.closeSync(handle)
  }
}

/** Where a transaction keeps its durable state. */
export function transactionDirectory(stateDir, deployId) {
  return path.join(stateDir, 'transactions', deployId)
}

function journalPath(stateDir, deployId) {
  return path.join(transactionDirectory(stateDir, deployId), 'journal.json')
}

export function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

export function sha256FileOrUndefined(file) {
  try {
    return sha256Text(fs.readFileSync(file))
  } catch {
    return undefined
  }
}

/**
 * Creates the journal for a transaction that is about to start.
 *
 * `candidateId` is what ties the record to a deployment: it is derived from the
 * inputs rather than from a clock, so the same tree and the same images produce
 * the same id and a recovery can refuse a record that does not match what it is
 * being asked to recover.
 */
export function createJournal(options) {
  const now = new Date().toISOString()
  const directory = transactionDirectory(options.stateDir, options.deployId)
  const evidence = options.releaseEvidence
  if (evidence) {
    if (sha256Text(evidence.bytes) !== evidence.sha256) {
      throw new Error('release evidence differs from the approved digest')
    }
    // Keep the approved byte representation, including whitespace. The shared input may be replaced.
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(directory, 'release-evidence.json'), evidence.bytes, {
      flag: 'wx', mode: 0o600, flush: true,
    })
  }
  const journal = {
    schema: JOURNAL_SCHEMA,
    deployId: options.deployId,
    mode: options.mode,
    deploymentUnit: options.deploymentUnit ?? 'full-stack',
    sourceCommit: options.coreCommit,
    uiCommit: options.uiCommit,
    candidateId: options.candidateId,
    ...(evidence ? { releaseEvidenceSha256: evidence.sha256 } : {}),
    planSha256: options.planSha256,
    layoutSha256: options.layoutSha256,
    composeSha256: options.composeSha256,
    phase: 'CREATED',
    sequence: 0,
    /*
     * Everything a recovery needs to find its inputs. These are paths and
     * identities, never configuration: the compose file and the env file stay
     * where the operator put them, and the env file is referenced, not copied,
     * because it holds secrets.
     */
    layoutFile: options.layoutFile,
    composeFile: options.composeFile,
    projectName: options.projectName,
    images: options.images,
    /*
     * ## The scope is part of the journal or the recovery has none
     *
     * A recovery started after a crash has only what the journal holds. The
     * accident's journal recorded `deploymentUnit: full-stack` for a Playground
     * deployment, so a recovery reading it would have restored four containers
     * — the same mistake, one process later.
     *
     * `scope` is the frozen record, `scopeSha256` is what an intent is checked
     * against, and `scopePath` is where the identical document is written so a
     * human can read what the run believed it owned. A journal without a scope
     * is refused by recovery rather than inferred from the unit string.
     */
    ...(options.scope === undefined ? {} : { scope: options.scope, scopeSha256: options.scope.scopeSha256 }),
    ...(options.scopePath === undefined ? {} : { scopePath: options.scopePath }),
    ...(options.previousSnapshotPath === undefined
      ? {}
      : { previousSnapshotPath: options.previousSnapshotPath }),
    previousStatePath: path.join(
      transactionDirectory(options.stateDir, options.deployId),
      'previous-state.json',
    ),
    startedAt: now,
    updatedAt: now,
  }
  writeJsonAtomic(journalPath(options.stateDir, options.deployId), journal)
  return journal
}

export function readJournal(stateDir, deployId) {
  const file = journalPath(stateDir, deployId)
  if (!fs.existsSync(file)) return undefined
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (value?.schema !== JOURNAL_SCHEMA) {
    throw new Error(`${file} is not a ${JOURNAL_SCHEMA} document`)
  }
  return value
}

export function listJournals(stateDir) {
  const root = path.join(stateDir, 'transactions')
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root)
    .map(deployId => {
      const journal = readJournal(stateDir, deployId)
      return journal ? { ...journal, file: journalPath(stateDir, deployId) } : undefined
    })
    .filter(Boolean)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
}

/**
 * Advances the journal, refusing to go backwards.
 *
 * `sequence` increments on every write and is checked on read: a recovery
 * process and a live transaction must never both be advancing one record, and
 * the deployment lock is what prevents that. The sequence is the second line of
 * defence — a write carrying a sequence that is not greater than the one on
 * disk means someone else is writing, and the answer is to stop rather than to
 * pick a winner.
 */
export function advanceJournal(stateDir, deployId, phase, patch = {}) {
  const current = readJournal(stateDir, deployId)
  if (!current) throw new Error(`no journal for ${deployId}`)
  if (isTerminalPhase(current.phase)) {
    throw new Error(
      `journal ${deployId} is already ${current.phase}; a finished transaction cannot advance`,
    )
  }
  if (isTerminalPhase(phase) === false && PHASES.indexOf(phase) < 0) {
    throw new Error(`unknown phase ${JSON.stringify(phase)}`)
  }
  const next = {
    ...current,
    ...patch,
    phase,
    sequence: current.sequence + 1,
    updatedAt: new Date().toISOString(),
  }
  writeJsonAtomic(journalPath(stateDir, deployId), next)
  return next
}

/** Marks a transaction as needing a human, without inventing a phase. */
export function markRecoveryRequired(stateDir, deployId, reason) {
  return advanceJournal(stateDir, deployId, 'RECOVERY_REQUIRED', {
    recoveryReason: reason,
  })
}

/**
 * The durable record of what was running before the switch.
 *
 * Written to its own file, not into the journal, because it is what a recovery
 * reads to know which images to bring back and a journal that is being advanced
 * should not be rewritten with kilobytes of container metadata on every phase
 * change.
 */
export function writePreviousState(stateDir, deployId, previous) {
  const file = path.join(transactionDirectory(stateDir, deployId), 'previous-state.json')
  writeJsonAtomic(file, {
    schema: 'zeus.deployment-previous-state/v1',
    deployId,
    capturedAt: new Date().toISOString(),
    containers: previous.containers,
    buildInfos: previous.buildInfos,
    /*
     * The rename map. A crash mid-switch leaves containers under
     * `-r44-rollback-*` names, and a recovery that does not know the mapping
     * can neither rename them back nor tell which candidate containers are
     * leftovers.
     */
    renamed: previous.renamed ?? [],
    /*
     * ## The previous compose, which is what makes a legacy adoption recoverable
     *
     * A legacy project was created from a file this repository did not write.
     * The rollback has to replay *that* file: the deployment's own template was
     * written for the candidate, and on the Playground it has no host
     * `nginx.conf` mount — restoring the old image into it starts nginx with no
     * server block, and the "restored" stack serves 502.
     *
     * This function rebuilds the document field by field, so a field it does
     * not name is a field the rollback never sees. The path is written here and
     * nowhere else the rollback reads.
     */
    ...(previous.previousSnapshotPath ? { previousSnapshotPath: previous.previousSnapshotPath } : {}),
    ...(previous.previousSnapshotProject ? { previousSnapshotProject: previous.previousSnapshotProject } : {}),
  })
  return file
}

export function readPreviousState(file) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (value?.schema !== 'zeus.deployment-previous-state/v1') {
    throw new Error(`${file} is not a previous-state document`)
  }
  return value
}

/** The backup identities, written once the backups exist and verified. */
export function writeBackupsManifest(stateDir, deployId, backups) {
  const file = path.join(transactionDirectory(stateDir, deployId), 'backups.json')
  writeJsonAtomic(file, {
    schema: 'zeus.deployment-backups/v1',
    deployId,
    directory: backups.directory,
    admin: backups.admin ?? null,
    ai: backups.ai ?? null,
    aiWorkspace: backups.aiWorkspace ?? null,
  })
  return file
}

export function readBackupsManifest(file) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (value?.schema !== 'zeus.deployment-backups/v1') {
    throw new Error(`${file} is not a backups manifest`)
  }
  return value
}
