/**
 * What was there before this repository managed it.
 *
 * ## Why a first deployment needs this and a normal one does not
 *
 * A deployment this engine has performed before leaves a journal, a previous
 * image set, and a compose file it wrote. Those are enough to undo it: put the
 * images back and `compose up`.
 *
 * A *legacy adoption* has none of that. The compose file on the host was put
 * there by a workflow this repository no longer has, the containers were created
 * from it, and the images are whatever that workflow last pushed. Rolling back
 * to "the previous image set" is not enough, because the previous set was
 * running under a different compose file with different environment sources and
 * a different network — and a rollback that restores images into a compose the
 * host never ran is a rollback that produces a stack nobody has tested.
 *
 * So the first deployment onto a legacy project snapshots the topology itself,
 * before anything is stopped, and a rollback replays that snapshot.
 *
 * ## What is in the snapshot, and what is deliberately not
 *
 * The compose file's *content* is copied and hashed — it is the thing being
 * replayed. The environment files are referenced by path and hashed, never
 * copied into the snapshot: they hold credentials, and the snapshot is written
 * to a state directory that is read by tooling and sometimes attached to a
 * report. A digest proves the file did not change; the file itself stays where
 * the host put it.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const SNAPSHOT_SCHEMA = 'zeus.ecosystem.previous-deployment-snapshot/v1'

function sha256(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`
}

/**
 * Writes the snapshot.
 *
 * `readFile`/`listContainers` are injected so the shape can be tested without a
 * host, and so a caller that already has the data does not re-read it.
 */
export function captureSnapshot({
  unit,
  topologyUnit,
  layoutSha256,
  containers,
  readFile = path => readFileSync(path),
  exists = path => existsSync(path),
}) {
  const problems = []

  if (!topologyUnit) return { ok: false, problems: [`no topology entry for unit ${JSON.stringify(unit)}`] }
  if (typeof layoutSha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(layoutSha256)) {
    problems.push('layoutSha256 must be sha256:<64 hex>')
  }
  if (!Array.isArray(containers) || containers.length === 0) {
    problems.push('no containers were read; a snapshot of nothing cannot be rolled back to')
  }
  if (problems.length > 0) return { ok: false, problems }

  /* ---- the compose file being replaced ---- */
  const composeFile = topologyUnit.composeFile
  if (!exists(composeFile)) {
    return { ok: false, problems: [`the compose file ${composeFile} is not readable; the adoption has nothing to replay`] }
  }
  const composeBytes = readFile(composeFile)
  const composeSha256 = sha256(composeBytes)

  /* ---- the environment sources, hashed but not copied ---- */
  const envFiles = (topologyUnit.legacyEnvFiles ?? []).map(path => {
    if (!exists(path)) return { path, present: false }
    const bytes = readFile(path)
    return {
      path,
      present: true,
      sha256: sha256(bytes),
      /*
       * The names only. A file may hold a JSON array (the AI tenant list) and
       * its values are credentials; the snapshot's job is to prove the file did
       * not change, and a digest does that without carrying the secret.
       */
      variableNames: parseVariableNames(bytes.toString('utf8')),
    }
  })

  const services = containers.map(container => ({
    serviceId: container.serviceId,
    containerId: container.containerId,
    containerName: container.containerName,
    imageReference: container.imageReference,
    configDigest: container.configDigest,
    wasRunning: container.wasRunning === true,
    ...(container.ports ? { ports: container.ports } : {}),
  }))

  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    unit,
    composeProject: topologyUnit.composeProject,
    workingDirectory: topologyUnit.workingDirectory,

    /*
     * Where the copy will be written, decided by the writer rather than here.
     *
     * `captureSnapshot` reads one file and produces a record; the directory the
     * copy goes into is a property of the deployment run, not of the source. A
     * path computed here pointed at the source directory, and `writeSnapshot`
     * then wrote somewhere else — so the record named a file that never existed
     * and `snapshotIsReplayable` correctly refused it.
     */
    composeSourcePath: composeFile,
    composeSha256,
    composeBytes: composeBytes.toString('utf8'),

    privateEnvSnapshotRef: envFiles,

    services,

    /*
     * Networks and mounts, recorded as identity rather than as configuration.
     *
     * A rollback recreates containers from the snapshot's compose file, and the
     * compose file names the network — so what has to be checked is that the
     * network the old containers joined still exists and is the one compose
     * will attach to. The name and driver are enough for that; the IP
     * assignments are Docker's to reassign.
     */
    networkIdentity: unique(containers.flatMap(container => container.networks ?? [])),
    mountIdentity: unique(containers.flatMap(container => container.mounts ?? [])),

    backupManifestPath: null,
    layoutSha256,
    capturedAt: new Date().toISOString(),
  }

  return { ok: true, snapshot }
}

/** Writes a snapshot into a state directory, atomically. */
export function writeSnapshot({ snapshot, directory }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })

  /*
   * The compose content is written beside the snapshot, under the name the
   * rollback will replay. It is written first and the record second, so a
   * process killed between the two leaves a compose file with no snapshot
   * pointing at it rather than a snapshot naming a file that does not exist.
   */
  const composePath = join(directory, `docker-compose.deploy.${snapshot.unit}.snapshot.yml`)
  writeFileSync(composePath, snapshot.composeBytes, { mode: 0o600 })

  const { composeBytes, composeSourcePath, ...rest } = snapshot
  const record = { ...rest, composeSnapshotPath: composePath }
  const recordPath = join(directory, 'previous-deployment.json')
  const temporary = `${recordPath}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  /* Rename is atomic within a directory; a half-written record is not a record. */
  renameSync(temporary, recordPath)

  return { composePath, recordPath }
}

/** The variable names a dotenv file declares, without their values. */
function parseVariableNames(text) {
  const names = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator <= 0) continue
    const name = trimmed.slice(0, separator).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.push(name)
  }
  return unique(names)
}

function unique(list) {
  return [...new Set(list.filter(entry => typeof entry === 'string' && entry !== ''))].sort()
}

/**
 * Whether a rollback can replay this snapshot.
 *
 * Checked before a deployment starts, not when it needs to roll back: a
 * snapshot whose compose file has since been edited is not the topology that
 * was running, and finding that out during a failure is finding it out too late.
 */
export function snapshotIsReplayable({ snapshot, readFile = path => readFileSync(path), exists = path => existsSync(path) }) {
  const problems = []

  if (!snapshot || snapshot.schema !== SNAPSHOT_SCHEMA) {
    return { replayable: false, problems: ['the snapshot is not a previous-deployment snapshot'] }
  }

  if (!exists(snapshot.composeSnapshotPath)) {
    problems.push(`the compose snapshot at ${snapshot.composeSnapshotPath} is missing`)
  } else {
    const content = readFile(snapshot.composeSnapshotPath)
    if (sha256(content) !== snapshot.composeSha256) {
      problems.push(`the compose snapshot at ${snapshot.composeSnapshotPath} is not the file that was captured`)
    }
  }

  for (const entry of snapshot.privateEnvSnapshotRef ?? []) {
    if (!entry.present) continue
    if (!exists(entry.path)) {
      /*
       * A credential file that disappeared is reported, not fatal: the
       * containers it configured are still running with their environment
       * baked in, and a rollback that recreates them needs the file. Saying so
       * is more useful than refusing before the deployment starts.
       */
      problems.push(`the environment file ${entry.path} existed at capture and is gone`)
      continue
    }
    if (sha256(readFile(entry.path)) !== entry.sha256) {
      problems.push(`the environment file ${entry.path} changed since the snapshot`)
    }
  }

  /*
   * Images are checked by digest, not by tag.
   *
   * The snapshot recorded what each container was running as a config digest;
   * a tag in the compose file may since have moved. A rollback that resolves a
   * tag gets whatever the registry holds now, which is not what was running.
   */
  for (const service of snapshot.services ?? []) {
    if (!/^sha256:[0-9a-f]{64}$/.test(String(service.configDigest))) {
      problems.push(`${service.serviceId}: the snapshot records no usable config digest`)
    }
  }

  return { replayable: problems.length === 0, problems }
}

/** Reads a snapshot back from disk. */
export function readSnapshot({ directory, readFile = path => readFileSync(path) }) {
  const recordPath = join(directory, 'previous-deployment.json')
  if (!existsSync(recordPath)) return undefined

  const record = JSON.parse(readFile(recordPath).toString('utf8'))
  if (record?.schema !== SNAPSHOT_SCHEMA) return undefined
  return record
}

/* Kept for the size check a caller may want before copying a large file. */
export function sizeOf(path) {
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}
