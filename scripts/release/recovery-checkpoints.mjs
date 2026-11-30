/**
 * The deterministic crash matrix: a kill aimed at a named state.
 *
 * ## Why this exists next to the randomized matrix
 *
 * `recovery-matrix.mjs` kills at a random instant inside the switch. That finds
 * states nobody predicted, and it cannot show that any *particular* state was
 * exercised — four runs that land in the same place prove one thing four times.
 * Here the transaction parks at a named checkpoint, the harness reads what
 * Docker actually shows, and then kills it. The kill is real; only the moment
 * is chosen.
 *
 * ## What a case is
 *
 *     build a healthy previous stack
 *     start the candidate with ZEUS_TEST_CHECKPOINTS=<name>
 *     wait for the process to record that it arrived
 *     record the container states the kill is about to land on
 *     SIGKILL it, and wait for it to actually die
 *     run recovery as a separate process
 *     record what recovery did and what Docker shows afterwards
 *
 * Every case gets its own run id, tenant, state directory, compose project and
 * ports. Nothing is shared, so a case cannot be rescued or ruined by its
 * predecessor.
 *
 * ## What a case asserts
 *
 * Each case names the outcome it expects, and the matrix fails when a case
 * produces something else — including the outcomes that are honest but not
 * what was expected. A `PARTIAL` from a case that should have been `COMPLETE`
 * is a failure of the recovery, not a case that "ran".
 *
 * Usage:
 *   node scripts/release/recovery-checkpoints.mjs [--only <checkpoint>] [--keep]
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { withGateIdentity } from './gate-identity.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const args = process.argv.slice(2)
const value = flag => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}
const keep = args.includes('--keep')
const only = value('--only')

const RUN_ID = `${process.pid}-${Date.now().toString(36)}`
const OUT_ROOT = resolve(value('--out') ?? join(root, 'temp', 'deploy', 'recovery-checkpoints'))
const OUT = join(OUT_ROOT, RUN_ID)

const BASE = {
  playground: 'zeus-playground:base',
  admin: 'zeus-admin:base',
  'ai-host': 'zeus-ai-host:base',
  'ai-workbench': 'zeus-ai-workbench:base',
}
const NEXT = {
  playground: 'zeus-playground:next',
  admin: 'zeus-admin:next',
  'ai-host': 'zeus-ai-host:next',
  'ai-workbench': 'zeus-ai-workbench:next',
}

/**
 * The cases, and what each one has to produce.
 *
 * `expect` is the recovery verdict; `expectState` is what the stack must look
 * like when the matrix is done. Both are asserted, because a recovery that
 * reports COMPLETE while a container is stopped would pass the first alone.
 */
const CASES = [
  {
    checkpoint: 'AFTER_BACKUP',
    expect: ['NOTHING_TO_RECOVER', 'COMPLETE'],
    expectState: 'original-running',
    why: 'nothing was stopped yet; the previous stack is untouched and recovery must not roll anything back',
  },
  {
    checkpoint: 'AFTER_FIRST_PREVIOUS_STOP',
    expect: ['COMPLETE'],
    expectState: 'all-four-running',
    why: 'one container is down and three were never touched; recovery has to end with all four up',
  },
  {
    checkpoint: 'AFTER_ALL_PREVIOUS_STOPPED',
    expect: ['COMPLETE'],
    expectState: 'all-four-running',
    why: 'every container holds the right image and none is running — the state the image-id rule skipped',
  },
  {
    checkpoint: 'AFTER_PARTIAL_CANDIDATE_UP',
    expect: ['COMPLETE'],
    expectState: 'all-four-running',
    why: 'half the candidate is up on the new images and half the previous set is stopped; recovery has to end on the previous set either way',
  },
  {
    checkpoint: 'AFTER_CANDIDATE_UP',
    expect: ['COMPLETE'],
    expectState: 'all-four-running',
    why: 'the candidate is fully up and unaccepted; recovery has to put the previous set back',
  },
  {
    checkpoint: 'BEFORE_ACCEPTANCE_COMMIT',
    expect: ['COMPLETE'],
    expectState: 'all-four-running',
    why: 'the acceptance phase was interrupted; the previous stack has to come back',
  },
  {
    /*
     * The recovery interrupted, not the deployment.
     *
     * Every case above kills the transaction. This one kills the repair: the
     * transaction is first parked and killed at `AFTER_ALL_PREVIOUS_STOPPED`
     * (four containers stopped, all on the previous image), then a recovery is
     * started and killed at its own barrier, and only then is a second recovery
     * run. The state the second one reads is neither "before" nor "after" — it
     * is whatever the first got done — and the assertion is that it still ends
     * with four running containers.
     *
     * Two ways to be wrong, both tested by the assertion: refusing (the host
     * stays down) and running the whole thing again blindly (a container
     * renamed twice).
     */
    checkpoint: 'DURING_RECOVERY',
    expect: ['COMPLETE'],
    expectState: 'all-four-running',
    /* The transaction must be killed here first, so the recovery has work. */
    after: 'AFTER_ALL_PREVIOUS_STOPPED',
    killsRecovery: true,
    why: 'the repair itself was killed halfway; a second recovery must finish it, not refuse and not repeat',
  },
]

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function tryDocker(args) {
  try {
    return { ok: true, value: docker(args) }
  } catch (error) {
    return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300) }
  }
}

function containerNames(tenant) {
  return {
    playground: `zeus-stage2-${tenant}-playground`,
    admin: `zeus-stage2-${tenant}-admin`,
    aiHost: `zeus-stage2-${tenant}-ai-host`,
    workbench: `zeus-stage2-${tenant}-ai-workbench`,
  }
}

/** What every container of one case is doing, in one read. */
function snapshot(tenant) {
  const result = {}
  for (const [key, name] of Object.entries(containerNames(tenant))) {
    const inspect = tryDocker(['inspect', name, '--format', '{{json .}}'])
    if (!inspect.ok) {
      result[key] = { state: /no such/i.test(inspect.why) ? 'ABSENT' : 'UNKNOWN' }
      continue
    }
    const parsed = JSON.parse(inspect.value)
    result[key] = {
      state: parsed?.State?.Running ? 'running' : parsed?.State?.Status ?? 'unknown',
      health: parsed?.State?.Health?.Status ?? 'none',
      imageId: parsed?.Image,
      name: String(parsed?.Name ?? name).replace(/^\//, ''),
    }
  }
  return result
}

function cleanup(tenant) {
  const ids = tryDocker(['ps', '-aq', '--filter', `name=zeus-stage2-${tenant}`])
  if (ids.ok && ids.value) tryDocker(['rm', '-f', ...ids.value.split('\n').filter(Boolean)])
  const networks = tryDocker(['network', 'ls', '-q', '--filter', `name=zeus-checkpoint-${tenant}`])
  if (networks.ok && networks.value) tryDocker(['network', 'rm', ...networks.value.split('\n').filter(Boolean)])
}

async function waitForPorts(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const busy = [8080, 8081, 8082, 8083].filter(port => {
      const held = tryDocker(['ps', '-q', '--filter', `publish=${port}`])
      return held.ok && held.value !== ''
    })
    if (busy.length === 0) return true
    await new Promise(done => setTimeout(done, 500))
  }
  return false
}

function runNode(argv, options = {}) {
  try {
    return {
      ok: true,
      output: execFileSync(process.execPath, argv, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 32 * 1024 * 1024,
        ...options,
      }),
    }
  } catch (error) {
    return { ok: false, output: `${error?.stdout ?? ''}${error?.stderr ?? ''}`.slice(-3000) }
  }
}

/**
 * Starts the candidate and waits for it to reach the checkpoint.
 *
 * The candidate process is spawned rather than spawned-and-waited: this function
 * has to keep the handle to kill it. Arrival is a file the transaction writes
 * and fsyncs before it parks, so "reached" is a fact the harness can read
 * rather than a delay it hopes is long enough.
 */
async function startAndKill({ caseSpec, tenant, stateDir, outDir }) {
  const checkpointDir = join(outDir, 'checkpoints')
  mkdirSync(checkpointDir, { recursive: true })

  const child = spawn(
    process.execPath,
    [
      join(root, 'scripts', 'deploy.mjs'),
      'simulate',
      '--tenant', tenant,
      '--project', `zeus-checkpoint-${tenant}`,
      '--out', join(outDir, 'candidate'),
      '--state-dir', stateDir,
      '--keep',
      ...Object.entries(NEXT).flatMap(([product, image]) => [`--${product}`, image]),
    ],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ZEUS_TEST_CHECKPOINTS: caseSpec.checkpoint,
        ZEUS_TEST_CHECKPOINT_DIR: checkpointDir,
      },
    },
  )

  let output = ''
  child.stdout.on('data', chunk => {
    output += String(chunk)
  })
  child.stderr.on('data', chunk => {
    output += String(chunk)
  })

  const arrivalFile = join(checkpointDir, `${caseSpec.checkpoint}.reached`)
  const deadline = Date.now() + 240_000
  let reached = false
  while (Date.now() < deadline && child.exitCode === null) {
    if (existsSync(arrivalFile)) {
      reached = true
      break
    }
    await new Promise(done => setTimeout(done, 100))
  }

  if (!reached) {
    /*
     * The transaction never arrived. It may have failed earlier, which is a
     * finding about the case rather than about the checkpoint — the output
     * travels with the failure.
     */
    if (child.exitCode === null) child.kill('SIGKILL')
    await new Promise(done => {
      if (child.exitCode !== null) return done()
      child.on('exit', done)
      setTimeout(done, 5_000)
    })
    return { reached: false, output: output.slice(-2500), killed: false }
  }

  const arrival = JSON.parse(readFileSync(arrivalFile, 'utf8'))
  /*
   * The state the kill is about to land on, read *before* the kill. Reading it
   * afterwards would describe the recovery's starting point rather than the
   * crash's, and those are different questions.
   */
  const atCheckpoint = snapshot(tenant)

  child.kill('SIGKILL')
  const killed = await new Promise(done => {
    const timer = setTimeout(() => done(false), 10_000)
    child.on('exit', () => {
      clearTimeout(timer)
      done(true)
    })
  })

  return {
    reached: true,
    killed,
    pid: arrival.pid,
    checkpoint: arrival.checkpoint,
    atCheckpoint,
    output: output.slice(-2500),
  }
}

/**
 * Kills a deployment at `checkpoint`, then optionally kills the recovery too.
 *
 * ## The two-kill case
 *
 * `killsRecovery` is a second kill, not a different first one. The sequence is
 *
 *     kill at AFTER_ALL_PREVIOUS_STOPPED      (the four containers are stopped)
 *     start a recovery with DURING_RECOVERY   (it repairs, then parks)
 *     kill that recovery
 *     run a second recovery, and assert what Docker shows afterwards
 *
 * `startAndKill` is reused for the first kill with the case's own checkpoint
 * replaced by `after`, and the recovery is started the same way a deployment
 * is: spawned with the environment that enables the barrier.
 */
async function startAndKillRecovery({ caseSpec, stateDir, outDir }) {
  const checkpointDir = join(outDir, 'recovery-checkpoints')
  mkdirSync(checkpointDir, { recursive: true })

  const child = spawn(
    process.execPath,
    [join(root, 'scripts', 'deploy.mjs'), 'recover', '--state-dir', stateDir, '--out', join(outDir, 'recover-first')],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ZEUS_TEST_CHECKPOINTS: caseSpec.checkpoint,
        ZEUS_TEST_CHECKPOINT_DIR: checkpointDir,
      },
    },
  )

  let output = ''
  child.stdout.on('data', chunk => {
    output += String(chunk)
  })
  child.stderr.on('data', chunk => {
    output += String(chunk)
  })

  const arrivalFile = join(checkpointDir, `${caseSpec.checkpoint}.reached`)
  const deadline = Date.now() + 240_000
  let reached = false
  while (Date.now() < deadline && child.exitCode === null) {
    if (existsSync(arrivalFile)) {
      reached = true
      break
    }
    await new Promise(done => setTimeout(done, 300))
  }

  if (!reached) {
    if (child.exitCode === null) child.kill('SIGKILL')
    await new Promise(done => {
      if (child.exitCode !== null) return done()
      child.on('exit', done)
      setTimeout(done, 5_000)
    })
    return { reached: false, killed: false, output: output.slice(-2500) }
  }

  const atCheckpoint = snapshot(caseSpec.__tenant)
  child.kill('SIGKILL')
  const killed = await new Promise(done => {
    const timer = setTimeout(() => done(false), 10_000)
    child.on('exit', () => {
      clearTimeout(timer)
      done(true)
    })
  })
  return { reached: true, killed, atCheckpoint, output: output.slice(-2500) }
}

async function main() {
  mkdirSync(OUT, { recursive: true })

  const missing = [...Object.values(BASE), ...Object.values(NEXT)].filter(image => !tryDocker(['image', 'inspect', image]).ok)
  if (missing.length > 0) {
    console.error('REFUSED: the checkpoint matrix needs both image sets')
    for (const image of missing) console.error(`  missing ${image}`)
    return 2
  }

  const selected = CASES.filter(caseSpec => !only || caseSpec.checkpoint === only)

  /*
   * A single checkpoint is a diagnostic, not a matrix.
   *
   * `--only` exists to debug one case. The document it produces carries
   * `diagnosticOnly: true` and its verdict can never be `PASS`, because a
   * matrix that passes because it ran one of seven cases is the failure mode
   * the whole file was written to avoid — and the evidence bundle reads a fixed
   * path, so a diagnostic run that overwrote it would silently un-prove the
   * crash-recovery evidence.
   */
  const diagnosticOnly = selected.length !== CASES.length

  const cases = []
  for (const [index, caseSpec] of CASES.entries()) {
    if (only && caseSpec.checkpoint !== only) continue

    /*
     * Every identifier is per case. A shared state directory is how the earlier
     * matrix made every case after the first report NOT_RUN.
     */
    const tenant = `ck${index}-${RUN_ID.split('-')[1] ?? RUN_ID}`
    const stateDir = join(OUT, caseSpec.checkpoint, 'state')
    const outDir = join(OUT, caseSpec.checkpoint)
    mkdirSync(outDir, { recursive: true })

    console.log(`\n=== ${caseSpec.checkpoint} ===`)
    console.log(`    ${caseSpec.why}`)

    cleanup(tenant)
    if (!(await waitForPorts())) {
      cases.push({ checkpoint: caseSpec.checkpoint, outcome: 'NOT_RUN', reason: 'ports 8080-8083 stayed busy' })
      continue
    }

    /* A healthy previous stack. */
    const baseline = runNode([
      join(root, 'scripts', 'deploy.mjs'),
      'simulate',
      '--tenant', tenant,
      '--project', `zeus-checkpoint-${tenant}`,
      '--out', join(outDir, 'baseline'),
      '--state-dir', stateDir,
      '--keep',
      ...Object.entries(BASE).flatMap(([product, image]) => [`--${product}`, image]),
    ])
    if (!baseline.ok) {
      cases.push({
        checkpoint: caseSpec.checkpoint,
        outcome: 'NOT_RUN',
        reason: `the baseline stack did not come up: ${baseline.output.slice(-600)}`,
      })
      cleanup(tenant)
      continue
    }

    await waitForPorts()

    /*
     * A case that kills the recovery kills the transaction first.
     *
     * `after` names the checkpoint the deployment is killed at; the case's own
     * `checkpoint` is then where the *recovery* is killed. Without this the
     * deployment would be killed at `DURING_RECOVERY`, which no transaction
     * ever reaches, and the case would report NOT_RUN with a reason that reads
     * like a defect.
     */
    const deploymentKill = caseSpec.after ? { ...caseSpec, checkpoint: caseSpec.after } : caseSpec
    const killed = await startAndKill({ caseSpec: deploymentKill, tenant, stateDir, outDir })

    if (!killed.reached || !killed.killed) {
      cases.push({
        checkpoint: caseSpec.checkpoint,
        outcome: 'NOT_RUN',
        killed: killed.killed,
        reason: killed.reached
          ? 'the process did not die on SIGKILL'
          : `the transaction never reached ${deploymentKill.checkpoint}: ${killed.output.slice(-600)}`,
      })
      cleanup(tenant)
      continue
    }

    /* The journal the recovery will read. */
    const journalDir = join(stateDir, 'transactions')
    const journals = existsSync(journalDir)
      ? readdirSync(journalDir).map(deployId => {
          const file = join(journalDir, deployId, 'journal.json')
          return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
        }).filter(Boolean)
      : []
    const unfinished = journals
      .filter(journal => journal.phase !== 'COMMITTED' && journal.phase !== 'ROLLED_BACK')
      .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))[0]

    /*
     * The recovery — and, for a case that kills one, the recovery before it.
     *
     * The first recovery parks at the case's own checkpoint with the barrier
     * environment, and is killed there. The second runs with no barrier at all:
     * it is the operator arriving on a host whose repair was interrupted, and
     * it has to finish from whatever state that left.
     */
    let interruptedRecovery
    if (caseSpec.killsRecovery) {
      caseSpec.__tenant = tenant
      interruptedRecovery = await startAndKillRecovery({ caseSpec, stateDir, outDir })
      if (!interruptedRecovery.reached || !interruptedRecovery.killed) {
        cases.push({
          checkpoint: caseSpec.checkpoint,
          outcome: 'NOT_RUN',
          killed: interruptedRecovery.killed,
          reason: interruptedRecovery.reached
            ? 'the recovery did not die on SIGKILL'
            : `the recovery never reached ${caseSpec.checkpoint}: ${interruptedRecovery.output.slice(-600)}`,
        })
        cleanup(tenant)
        continue
      }
    }

    const recovered = runNode([
      join(root, 'scripts', 'deploy.mjs'),
      'recover',
      '--state-dir', stateDir,
      '--out', join(outDir, 'recover'),
    ])

    const reportFile = join(outDir, 'recover', 'recovery.json')
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : undefined
    const after = snapshot(tenant)

    /*
     * The two assertions this matrix makes.
     *
     * `verdict` is what the recovery said; `state` is what Docker shows. A
     * recovery that reports COMPLETE while a container is stopped passes the
     * first and must not pass the second.
     */
    const recoveryVerdict = report?.verdict?.overall ?? report?.decision ?? 'NOT_RUN'
    const allRunning = Object.values(after).every(entry => entry.state === 'running')
    const originalRunning = Object.values(after).every(entry => entry.state === 'running')

    const expectedVerdict = caseSpec.expect.includes(recoveryVerdict)
    const expectedState =
      caseSpec.expectState === 'all-four-running' || caseSpec.expectState === 'original-running'
        ? caseSpec.expectState === 'original-running'
          ? originalRunning
          : allRunning
        : true

    const outcome = expectedVerdict && expectedState ? 'AS_EXPECTED' : 'UNEXPECTED'

    /*
     * The recovery report is copied out before the case directory is removed.
     *
     * A path into a directory that this run deletes is not evidence, and the
     * evidence bundle resolves these paths on a later invocation.
     */
    const keptReport = report
      ? join(OUT_ROOT, 'evidence', RUN_ID, caseSpec.checkpoint, 'recovery.json')
      : undefined
    if (keptReport) {
      mkdirSync(dirname(keptReport), { recursive: true })
      writeFileSync(keptReport, `${JSON.stringify(report, null, 2)}\n`)
    }

    cases.push({
      checkpoint: caseSpec.checkpoint,
      why: caseSpec.why,
      killed: true,
      killedPid: killed.pid,
      reachedCheckpoint: caseSpec.after ? `${killed.checkpoint} → ${caseSpec.checkpoint}` : killed.checkpoint,
      journalPhase: unfinished?.phase,
      containersAtCheckpoint: killed.atCheckpoint,
      ...(interruptedRecovery ? { recoveryKilledAt: caseSpec.checkpoint, containersDuringRecovery: interruptedRecovery.atCheckpoint } : {}),
      recoverExit: recovered.ok ? 0 : 1,
      recoveryDecision: report?.decision,
      recoveryVerdict,
      dimensions: report?.verdict
        ? {
            services: report.verdict.services,
            databases: report.verdict.databases,
            workspace: report.verdict.workspace,
            acceptance: report.verdict.acceptance,
          }
        : undefined,
      requiresManualIntervention: report?.verdict?.requiresManualIntervention,
      containersAfter: after,
      expect: caseSpec.expect,
      expectState: caseSpec.expectState,
      outcome,
      report: keptReport ? relative(root, keptReport) : undefined,
      ...(report ? {} : { reason: `recovery produced no report: ${recovered.output.slice(-600)}` }),
    })

    console.log(`    recovery: ${recoveryVerdict}  containers: ${Object.values(after).map(entry => entry.state).join(',')}  → ${outcome}`)

    cleanup(tenant)
    if (!keep) {
      /*
       * The whole case directory, not only its state.
       *
       * `state` was the only thing removed, and it is a fraction of what a case
       * leaves: each one also keeps a compose file and four image tarballs from
       * its baseline, which is 1-2 GB per case. Five cases per run, several
       * runs a day, and `temp/deploy/` reached 22 GB in one afternoon — a
       * gitignored directory nobody was watching.
       *
       * The report has already been copied out of here by the time this runs,
       * so what is deleted is only the machinery.
       */
      rmSync(outDir, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  }

  const asExpected = cases.filter(entry => entry.outcome === 'AS_EXPECTED')

  const document = withGateIdentity(root, {
    schema: 'zeus.ecosystem.recovery-checkpoint-matrix/v1',
    runId: RUN_ID,
    startedAt: new Date().toISOString(),
    /*
     * A diagnostic run says so where the evidence reader looks.
     *
     * `--only` is a debugging tool, and a document it produced must not be
     * readable as a complete matrix. The flag is on the document and the
     * verdict is forced below PASS; the bundle predicate refuses a document
     * with `diagnosticOnly: true`, so an accidental `--only` cannot overwrite
     * the evidence with a one-case "PASS".
     */
    ...(diagnosticOnly ? { diagnosticOnly: true, ranCheckpoints: selected.map(entry => entry.checkpoint) } : {}),
    cases,
    summary: {
      total: cases.length,
      expected: CASES.length,
      asExpected: asExpected.length,
      unexpected: cases.filter(entry => entry.outcome === 'UNEXPECTED').length,
      notRun: cases.filter(entry => entry.outcome === 'NOT_RUN').length,
    },
    /*
     * Every case, every expectation. A matrix that passes because it skipped a
     * case is the failure mode this file was written to avoid — including the
     * case where the skip was asked for.
     */
    verdict:
      !diagnosticOnly && cases.length === CASES.length && asExpected.length === cases.length
        ? 'PASS'
        : 'INCOMPLETE',
  })

  /*
   * One stable path, next to the per-case directories.
   *
   * `deploy:inventory` and `deploy:evidence` read a fixed location for each
   * evidence id; a report that moves with the run id is invisible to both — the
   * defect that made a passing fault matrix read as MISSING.
   */
  const file = join(root, 'temp', 'deploy', 'recovery-checkpoints.json')
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`)

  console.log('\ncheckpoint                  killed  journal phase   recovery      containers        outcome')
  console.log('---------------------------------------------------------------------------------------------')
  for (const entry of cases) {
    console.log(
      `${String(entry.checkpoint).padEnd(27)} ${String(entry.killed === true).padEnd(7)} ${String(entry.journalPhase ?? '-').padEnd(15)} ${String(entry.recoveryVerdict).padEnd(13)} ${Object.values(entry.containersAfter ?? {}).map(value => value.state).join(',').slice(0, 17).padEnd(17)} ${entry.outcome}`,
    )
  }
  console.log(`\n${document.verdict} — ${asExpected.length}/${cases.length} as expected, report: temp/deploy/recovery-checkpoints.json`)

  return document.verdict === 'PASS' ? 0 : 1
}

process.exitCode = await main()
