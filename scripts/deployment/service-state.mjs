/**
 * What a rollback sees when it starts: a Docker probe, not an inference.
 *
 * ## Why this exists
 *
 * `rollbackDeployment` decided whether to restart the stack by comparing each
 * service's image id with the one recorded before the switch. That answers
 * "is the right image here", and the question a recovery has to answer is "is
 * the service running". The two diverge in exactly the state a SIGKILL leaves
 * behind: the previous containers exist, hold the right image and are stopped,
 * because `stopPreviousContainers` stopped them and the candidate never got far
 * enough to replace them.
 *
 * The old comparison then found no mismatch — every image was right — skipped
 * the restart, and reported a stack that was not answering.
 *
 * ## Five states, not two
 *
 * A container can be absent, present and stopped, running the wrong image,
 * running the right image with the wrong configuration, or fully right. Each
 * needs a different action, and collapsing them into "image matches" is what
 * produced the bug. This module names them and decides the action separately
 * from performing it.
 */
import { execFileSync } from 'node:child_process'

/** Docker's four answers about a container, plus "we could not ask". */
export const ACTUAL_STATES = ['ABSENT', 'STOPPED', 'WRONG_IMAGE', 'WRONG_CONFIG', 'RUNNING']

function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function tryDocker(args) {
  try {
    return { ok: true, value: docker(args) }
  } catch (error) {
    return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300) }
  }
}

/**
 * Reads one container's real state.
 *
 * `name` is what the layout calls it, and it may be either the container's own
 * name or the fully qualified one compose created. The inspect is by name, so
 * a name that belongs to another project is detected by the labels below
 * rather than assumed away.
 */
export function inspectService({ containerName, expectedImageId, expectedComposeProject, expectedComposeService }) {
  const raw = tryDocker([
    'inspect',
    containerName,
    '--format',
    '{{json .}}',
  ])

  if (!raw.ok) {
    /*
     * A missing container and a failed daemon both land here. They are
     * different facts, so the message carries the reason and the caller can
     * tell them apart: `No such object` is absence, anything else is "cannot
     * ask".
     */
    const absent = /no such (object|container)/i.test(raw.why)
    return {
      serviceId: expectedComposeService ?? containerName,
      containerName,
      exists: false,
      running: false,
      paused: false,
      health: 'none',
      state: absent ? 'ABSENT' : 'UNKNOWN',
      why: raw.why,
    }
  }

  let inspected
  try {
    inspected = JSON.parse(raw.value)
  } catch (error) {
    return {
      serviceId: expectedComposeService ?? containerName,
      containerName,
      exists: false,
      running: false,
      paused: false,
      health: 'unknown',
      state: 'UNKNOWN',
      why: `docker inspect produced unparseable JSON: ${String(error).slice(0, 120)}`,
    }
  }

  const state = inspected?.State ?? {}
  const config = inspected?.Config ?? {}
  const labels = config?.Labels ?? {}

  const exists = true
  const running = state?.Running === true
  const paused = state?.Paused === true
  const healthStatus = state?.Health?.Status

  const health =
    typeof healthStatus === 'string'
      ? healthStatus
      : running
        ? 'none'
        : 'none'

  /*
   * The identity of the *project* the container belongs to.
   *
   * A container with the right name from another compose project is not ours
   * to stop, start, rename or delete. The labels are how Docker records that,
   * and `compose` writes them on everything it creates.
   */
  const composeProject = labels['com.docker.compose.project']
  const composeService = labels['com.docker.compose.service']
  const foreignProject =
    typeof expectedComposeProject === 'string' &&
    typeof composeProject === 'string' &&
    composeProject !== expectedComposeProject

  const imageId = inspected?.Image

  /*
   * The order matters: presence, ownership, then what it is running. A
   * container that belongs to another project is reported as such even if its
   * image happens to match ours — acting on it is not a recovery, it is an
   * outage for somebody else.
   */
  let kind
  if (foreignProject) kind = 'FOREIGN_PROJECT'
  else if (!running) kind = 'STOPPED'
  else if (typeof expectedImageId === 'string' && imageId !== expectedImageId) kind = 'WRONG_IMAGE'
  else if (
    typeof expectedComposeService === 'string' &&
    typeof composeService === 'string' &&
    composeService !== expectedComposeService
  ) {
    kind = 'WRONG_CONFIG'
  } else kind = 'RUNNING'

  return {
    serviceId: expectedComposeService ?? containerName,
    containerId: inspected?.Id,
    containerName: inspected?.Name ? String(inspected.Name).replace(/^\//, '') : containerName,
    imageId,
    exists,
    running,
    paused,
    health,
    composeProject,
    composeService,
    state: kind,
    foreignProject,
  }
}

/**
 * Every service in the stack, in one read.
 *
 * A whole-stack snapshot taken twice — once before the recovery acts and once
 * after — is what makes "did it actually come back" answerable. Taking it
 * service by service as they are repaired would report the last one twice.
 */
export function inspectStack({ layout, previousImages, composeProject }) {
  const names = layout?.containers ?? {}
  const services = {}

  for (const [key, name] of Object.entries(names)) {
    services[key] = inspectService({
      containerName: name,
      expectedImageId: previousImages?.[key],
      expectedComposeProject: composeProject,
      expectedComposeService: key,
    })
  }

  return services
}

/**
 * What to do about one service, from its actual state.
 *
 * The table is the contract, one row per state, so a state with no action is a
 * missing row rather than a silently skipped branch.
 *
 *   RUNNING       keep it; a running container on the right image is done
 *   STOPPED       start it — the image is already right, and recreating would
 *                 throw away a container that is already the one wanted
 *   WRONG_IMAGE   remove and recreate from the previous image
 *   WRONG_CONFIG  remove and recreate: the compose labels are what compose
 *                 reconciles by, and a container without them is invisible
 *   ABSENT        recreate from the previous image
 *   FOREIGN_PROJECT  refuse — not this deployment's to touch
 *   UNKNOWN       refuse — the state could not be read, and guessing here
 *                 stops or deletes something nobody inspected
 */
export function actionFor(state) {
  switch (state) {
    case 'RUNNING':
      return 'KEEP'
    case 'STOPPED':
      return 'START'
    case 'WRONG_IMAGE':
    case 'WRONG_CONFIG':
      return 'RECREATE'
    case 'ABSENT':
      return 'CREATE'
    case 'FOREIGN_PROJECT':
      return 'REFUSE'
    default:
      return 'REFUSE'
  }
}

/**
 * Whether a post-recovery snapshot is the target state.
 *
 * A service counts as restored only when it exists, is running, and runs the
 * image it ran before. Health is reported and not required: a container that
 * is up and still starting is the state the transaction's own commit path
 * accepts, and demanding `healthy` here would make a slow start look like a
 * failed recovery.
 */
export function stackIsRestored({ services, previousImages }) {
  const problems = []
  for (const [key, expected] of Object.entries(previousImages ?? {})) {
    const actual = services?.[key]
    if (!actual) {
      problems.push(`${key}: not inspected`)
      continue
    }
    if (!actual.exists) {
      problems.push(`${key}: container is absent`)
      continue
    }
    if (!actual.running) {
      problems.push(`${key}: container is ${actual.state.toLowerCase()}`)
      continue
    }
    if (typeof expected === 'string' && actual.imageId !== expected) {
      problems.push(`${key}: running ${String(actual.imageId).slice(7, 19)}, expected ${expected.slice(7, 19)}`)
    }
  }
  return { restored: problems.length === 0, problems }
}
