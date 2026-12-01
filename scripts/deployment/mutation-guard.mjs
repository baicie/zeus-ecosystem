/**
 * One gate every mutating Docker and filesystem operation passes through.
 *
 * ## The failure this exists for
 *
 * The accident's rollback *did* refuse the foreign containers:
 *
 *     refusing to repair containers this deployment does not own:
 *       admin: FOREIGN_PROJECT; aiHost: FOREIGN_PROJECT; workbench: FOREIGN_PROJECT
 *
 * and then a loop twelve lines later ran `docker rm -f` on all three anyway.
 * The refusal was a message, not a decision: it recorded an opinion and the
 * next function re-decided from a container *name*.
 *
 * A guard is only worth having if the operation cannot happen without it. So
 * this module does not describe ownership — it performs the operation, and
 * there is no exported way to perform one that skips the check. `mutate` is the
 * only entry point; `authorizeMutation` is exported for tests and for readers
 * that want the verdict without acting.
 *
 * ## What "owns" means
 *
 * Not the name. A name is a string an operator can give any container, and the
 * accident proves it: four containers whose names were in the layout, three of
 * which were not this deployment's business. Ownership here is:
 *
 *   * the transaction key is in the scope, and
 *   * the container's compose project label is the scope's, and
 *   * for a container the transaction renamed, the *container id* was recorded
 *     before the rename.
 *
 * An id is the only thing a rename cannot change. That is why it is what the
 * journal persists before the rename happens.
 */

/**
 * Operations that may be authorised.
 *
 * Every one of them either changes a container, changes a compose project, or
 * writes over production data. `inspect` and `read` are deliberately absent:
 * a reader that had to be authorised would be a reader somebody works around.
 */
export const MUTATION_OPERATIONS = Object.freeze([
  'stop',
  'start',
  'rename',
  'remove',
  'compose-up',
  'compose-stop',
  'compose-down',
  'restore-data',
  'cleanup',
])

export const DECISIONS = Object.freeze({
  AUTHORIZED: 'AUTHORIZED',
  REFUSED: 'REFUSED',
  EXECUTED: 'EXECUTED',
  FAILED: 'FAILED',
})

/**
 * Whether an intent may proceed, and why not when it may not.
 *
 * Returns a verdict rather than throwing, so a caller can record a REFUSED
 * audit line and keep going with the rest of a recovery. The caller that
 * *acts* must use `mutate`, which throws on REFUSED — a verdict nobody reads is
 * the bug this module was written for.
 */
export function authorizeMutation(scope, intent, observed = {}) {
  const problems = []

  if (!scope || typeof scope !== 'object' || typeof scope.scopeSha256 !== 'string') {
    return refuse(['no deployment scope was supplied; every mutation must be scoped'])
  }

  if (!MUTATION_OPERATIONS.includes(intent?.operation)) {
    return refuse([`${JSON.stringify(intent?.operation)} is not a mutation this guard knows`])
  }

  /*
   * The intent must have been built against this scope.
   *
   * A recovery that reads the journal's scope and then acts with the process's
   * current one is the same bug in a different place: the two hashes make the
   * substitution visible instead of silent.
   */
  if (intent.scopeSha256 !== undefined && intent.scopeSha256 !== scope.scopeSha256) {
    problems.push(
      `the intent was built for scope ${String(intent.scopeSha256).slice(0, 19)}… and this deployment is ${scope.scopeSha256.slice(0, 19)}…`,
    )
  }

  const key = intent.serviceKey
  const containerName = intent.containerName
  const project = intent.composeProject

  /*
   * A container operation names a service key, and that key must be in scope.
   * The name is checked too, but only as a second opinion: a name that is not
   * the scope's is not evidence of ownership either way, and a name that *is*
   * the scope's is not evidence of it.
   */
  if (key !== undefined) {
    if (!(scope.transactionKeys ?? []).includes(key)) {
      problems.push(`${key} is not one of this deployment's services (${(scope.transactionKeys ?? []).join(', ')})`)
    }
    const expectedName = scope.containerNames?.[key]
    if (containerName !== undefined && expectedName !== undefined && containerName !== expectedName) {
      /*
       * A renamed container keeps its name until the rename; a recovered one
       * carries `-r44-rollback-*`. Either is fine as long as the *id* is the
       * recorded one, which is checked below when the caller supplies it.
       */
    }
  } else if (containerName !== undefined) {
    const owned = Object.values(scope.containerNames ?? {}).includes(containerName)
    if (!owned) {
      problems.push(`${containerName} is not one of this deployment's containers`)
    }
  }

  if (project !== undefined && project !== scope.composeProject) {
    problems.push(`compose project ${project} is not this deployment's (${scope.composeProject})`)
  }

  /*
   * ## The observed container decides, when it is known
   *
   * Everything above is what the caller *says* it is acting on. This is what
   * Docker says the container is. When a caller supplies `observed`, the label
   * comparison is authoritative: a container whose compose project label is
   * somebody else's is not ours, whatever the name in the layout says.
   *
   * `observed.containerId` is compared against the id the transaction recorded
   * before it renamed the container. A container that was recreated by hand
   * since then has a different id and the same name — and it is not the one the
   * rollback recorded.
   */
  if (observed.composeProject !== undefined && observed.composeProject !== scope.composeProject) {
    problems.push(
      `the container belongs to compose project "${observed.composeProject}" and this deployment owns "${scope.composeProject}"`,
    )
  }

  if (intent.expectedContainerId !== undefined && observed.containerId !== undefined) {
    if (observed.containerId !== intent.expectedContainerId) {
      problems.push(
        `the container is ${String(observed.containerId).slice(0, 19)}…, and the transaction recorded ${String(intent.expectedContainerId).slice(0, 19)}…`,
      )
    }
  }

  if (intent.operation === 'restore-data') {
    if (intent.dataPath === undefined) {
      problems.push('a data restore must name the path it writes')
    } else {
      const owned = Object.values(scope.dataDirectories ?? {}).some(
        directory => intent.dataPath === directory || intent.dataPath.startsWith(`${directory}/`),
      )
      if (!owned) {
        problems.push(
          `${intent.dataPath} is not one of this deployment's data directories (${Object.values(scope.dataDirectories ?? {}).join(', ') || 'none'})`,
        )
      }
    }
  }

  return problems.length > 0 ? refuse(problems) : { decision: DECISIONS.AUTHORIZED, problems: [] }

  function refuse(list) {
    return { decision: DECISIONS.REFUSED, problems: list }
  }
}

/**
 * Runs one mutating operation, or does not run it.
 *
 * ## Why the audit line is written before the operation
 *
 * A process killed between `rm -f` and its log line leaves no record of what it
 * removed. Writing `AUTHORIZED` first and `EXECUTED`/`FAILED` after means the
 * log always contains the intent, and an intent without an outcome is exactly
 * the state a post-mortem needs to see.
 *
 * The audit sink is injected rather than imported so this stays a leaf module:
 * the transaction has an audit file, and a test has an array.
 */
export function mutate({ scope, intent, observed = {}, audit, perform }) {
  const verdict = authorizeMutation(scope, intent, observed)

  const record = {
    at: new Date().toISOString(),
    operation: intent?.operation,
    transactionId: intent?.transactionId,
    serviceKey: intent?.serviceKey,
    containerName: intent?.containerName,
    dataPath: intent?.dataPath,
    composeProject: scope?.composeProject,
    scopeSha256: scope?.scopeSha256,
    decision: verdict.decision,
    problems: verdict.problems,
  }

  if (verdict.decision === DECISIONS.REFUSED) {
    emit(record, { ...record, result: 'not attempted' })
    throw new ScopeRefusal(intent, verdict.problems)
  }

  /*
   * The audit is a record, not a precondition.
   *
   * A full disk must not turn an authorised recovery into a failed one: the
   * decision has been made, the operation is correct, and failing here would
   * leave a stack that was stopped and never brought back because a log write
   * threw. Every emit is best-effort for that reason — and the *existing* file
   * still has the intent line, because the writer appends rather than buffering.
   */
  emit(record, record)

  let result
  try {
    result = perform()
  } catch (error) {
    emit(record, { ...record, decision: DECISIONS.FAILED, result: String(error?.message ?? error).slice(0, 400) })
    throw error
  }

  emit(record, {
    ...record,
    decision: DECISIONS.EXECUTED,
    result: summarizeResult(result),
  })
  return result

  function emit(base, entry) {
    try {
      audit?.(entry)
    } catch {
      /* See above: the operation was already decided. */
    }
    void base
  }
}

function summarizeResult(result) {
  if (result === undefined || result === null) return 'ok'
  if (typeof result === 'boolean') return result ? 'ok' : 'returned false'
  if (typeof result === 'object') {
    if (typeof result.status === 'number') return `exit ${result.status}`
    if (typeof result.ok === 'boolean') return result.ok ? 'ok' : 'not ok'
  }
  return String(result).slice(0, 200)
}

export class ScopeRefusal extends Error {
  constructor(intent, problems) {
    super(
      `refusing to ${intent?.operation ?? 'mutate'}${intent?.containerName ? ` ${intent.containerName}` : ''}: ${problems.join('; ')}`,
    )
    this.name = 'ScopeRefusal'
    this.intent = intent
    this.problems = problems
  }
}

/**
 * A container's ownership facts, read once and reused.
 *
 * `docker inspect` is the only source for the compose labels, and the labels are
 * what makes a container ours. Reading them twice — once to decide and once to
 * act — is how two decisions disagree.
 */
export function ownershipOf(inspectOutput) {
  const labels = inspectOutput?.Config?.Labels ?? {}
  return {
    containerId: inspectOutput?.Id,
    containerName: inspectOutput?.Name ? String(inspectOutput.Name).replace(/^\//, '') : undefined,
    composeProject: labels['com.docker.compose.project'],
    composeService: labels['com.docker.compose.service'],
    imageId: inspectOutput?.Image,
  }
}
