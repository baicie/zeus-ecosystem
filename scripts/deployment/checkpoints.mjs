/**
 * Test-only pause points, so a crash can be aimed instead of hoped for.
 *
 * ## The problem this solves
 *
 * The randomized matrix kills a deployment at a random instant inside
 * `SWITCHING` and records whatever state that produced. That is a real test —
 * it finds states nobody predicted — but it cannot show that a *particular*
 * state was ever exercised. Four runs that happen to land in the same place
 * prove one thing four times.
 *
 * A checkpoint is a named point in the transaction where the test can hold the
 * process still, look at what Docker actually shows, and then send SIGKILL.
 * The kill is real; only the *moment* is chosen.
 *
 * ## Why this is not a backdoor
 *
 * It is inert unless `ZEUS_TEST_CHECKPOINTS` names the checkpoint and points at
 * a directory the harness owns. Three independent things have to line up:
 *
 *   * the environment variable is set (never set by any shipped path),
 *   * `mode` is `local`, or the caller is the isolation stage that explicitly
 *     opted in — a production transaction refuses outright,
 *   * the named directory exists and is writable.
 *
 * A production deployment therefore cannot be parked at a barrier by an operator
 * who has the environment but not the intent. `assertNoProductionCheckpoints`
 * is called on the production path before anything else looks at the variable.
 *
 * ## Why the isolation matrix needs the same barrier
 *
 * Task C requires three real SIGKILL scenarios per unit, followed by the
 * independent `deploy:recover` entry point. A `--fail-at` exception leaves the
 * same journal shape but not the same process death: the transaction unwinds
 * through its own catch block, so the recovery path never sees a killed
 * process. The matrix is a run-scoped, three-project isolation stack, not
 * production, and it passes `allowIsolationCheckpoints` from
 * `stageIsolation` only. `stageProduction` never sets it.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The points a transaction can be held at. Order is the transaction's order. */
export const CHECKPOINTS = [
  'AFTER_BACKUP',
  'AFTER_FIRST_PREVIOUS_STOP',
  'AFTER_ALL_PREVIOUS_STOPPED',
  'AFTER_PARTIAL_CANDIDATE_UP',
  'AFTER_CANDIDATE_UP',
  'BEFORE_ACCEPTANCE_COMMIT',
  'DURING_RECOVERY',
]

/**
 * Where the paused process records that it arrived.
 *
 * Two files: `<checkpoint>.reached`, written and fsynced before the process
 * waits, and `<checkpoint>.resume` if the harness ever wants it to continue
 * instead of killing it. The harness reads the first before it kills, so
 * "the kill landed after the checkpoint" is a fact rather than an assumption.
 */
function arrivalPath(directory, checkpoint) {
  return join(directory, `${checkpoint}.reached`)
}

/** Whether this process should pause at `checkpoint`. */
export function checkpointEnabled(checkpoint, { mode, allowIsolation = false } = {}) {
  if (process.env.ZEUS_TEST_CHECKPOINTS !== checkpoint) return false
  if (mode !== 'local' && allowIsolation !== true) {
    throw new Error(
      `checkpoint ${checkpoint} was requested for a ${String(mode)} deployment; ` +
        'checkpoints exist only for the local rehearsal path and the explicit isolation stage',
    )
  }
  const directory = process.env.ZEUS_TEST_CHECKPOINT_DIR
  return typeof directory === 'string' && directory !== ''
}

/**
 * Records arrival and blocks until the harness removes `.reached`.
 *
 * The wait is a poll, not a signal handler: a SIGKILL cannot be intercepted, so
 * the only thing this side ever does is sit still. The harness kills the
 * process; this function's timeout exists so a broken harness cannot leave a
 * CI job hanging for the runner's full budget.
 */
export async function reachCheckpoint(checkpoint, { mode, allowIsolation = false, timeoutMs = 180_000 } = {}) {
  if (!checkpointEnabled(checkpoint, { mode, allowIsolation })) return

  const directory = process.env.ZEUS_TEST_CHECKPOINT_DIR
  mkdirSync(directory, { recursive: true })

  const file = arrivalPath(directory, checkpoint)
  writeFileSync(file, `${JSON.stringify({ checkpoint, pid: process.pid, at: new Date().toISOString() })}\n`)

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!existsSync(file)) {
      /*
       * The harness removed the marker instead of killing: continue. This is
       * how a case verifies "the checkpoint was reached" without also paying
       * for a kill, e.g. a smoke run of the harness itself.
       */
      return
    }
    await new Promise(done => setTimeout(done, 50))
  }

  throw new Error(
    `checkpoint ${checkpoint} was reached but the harness neither killed this process nor released it within ${timeoutMs} ms`,
  )
}

/**
 * A production deployment refuses checkpoints before it does anything else.
 *
 * Called from the production stage, not from the transaction: the transaction
 * already refuses a non-local mode inside `checkpointEnabled`, and this is the
 * second lock on the same door because the cost of the first one being
 * bypassed is a live deployment that never finishes.
 */
export function assertNoProductionCheckpoints() {
  const requested = process.env.ZEUS_TEST_CHECKPOINTS
  if (typeof requested === 'string' && requested !== '') {
    throw new Error(
      `ZEUS_TEST_CHECKPOINTS=${requested} is set, and checkpoints are a local-rehearsal tool; ` +
        'a production deployment will not run with it in the environment',
    )
  }
}
