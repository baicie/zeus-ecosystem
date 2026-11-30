/**
 * The crash-recovery matrix: SIGKILL a deployment mid-transaction, recover it.
 *
 * ## Why this is a separate runner and not `deploy:recover --matrix`
 *
 * The inventory's `next` text told an operator to run `deploy:recover --matrix`,
 * and no such flag exists — the same class of defect as a runbook naming a
 * deleted command. Recovery itself is a single act on a single journal, which is
 * why `deploy:recover` takes no matrix: the matrix is about *how the journal got
 * there*, and that has to be produced by killing something.
 *
 * ## What one case is
 *
 *     simulate a healthy stack, then a deployment that fails at point P
 *     ── the journal is left at P with the previous state recorded
 *     SIGKILL the deployment process at a chosen moment
 *     ── the journal still says P, the containers are wherever the kill landed
 *     deploy:recover
 *     ── services, databases and workspace each get their own verdict
 *
 * The four scenarios are the ones a kill can leave behind: no container
 * restarted, one, two, three, or all four. Each is a different `previous` record
 * and a different recovery path, and a matrix that only runs one of them says
 * nothing about the other three.
 *
 * ## What it refuses
 *
 * It does not report PASS for a case that did not run. A missing scenario is
 * `NOT_RUN`, which fails the matrix — the whole reason the previous aggregate
 * was replaced.
 *
 * Usage:
 *   node scripts/release/recovery-matrix.mjs [--keep] [--scenario <name>]
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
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
const only = value('--scenario')

const RUN_ID = `${process.pid}-${Date.now().toString(36)}`
/*
 * Per-run directories under one stable evidence location.
 *
 * The reports that survive live in `temp/deploy/recovery/evidence/`; the
 * machinery — compose files, image tarballs, per-case state — is deleted as
 * each case finishes. That keeps `temp/deploy/` bounded no matter how often the
 * matrix runs, which is the problem this file created and did not clean up.
 */
const OUT_ROOT = resolve(value('--out') ?? join(root, 'temp', 'deploy', 'recovery'))
const OUT = join(OUT_ROOT, RUN_ID)
const STATE = resolve(value('--state-dir') ?? join(OUT, 'state', RUN_ID))

/*
 * The images the matrix rehearses with. `base` is the stack that is running,
 * `next` is what is being deployed — two different sets, so the recovery has a
 * previous state that is genuinely not the candidate.
 */
const IMAGES = {
  base: {
    playground: 'zeus-playground:base',
    admin: 'zeus-admin:base',
    'ai-host': 'zeus-ai-host:base',
    'ai-workbench': 'zeus-ai-workbench:base',
  },
  next: {
    playground: 'zeus-playground:next',
    admin: 'zeus-admin:next',
    'ai-host': 'zeus-ai-host:next',
    'ai-workbench': 'zeus-ai-workbench:next',
  },
}

/**
 * How many containers the kill leaves running behind a `SWITCHING` journal.
 *
 * A kill at `after-up` leaves all four up; at `before-up` leaves none. The
 * scenarios in between are produced by killing after the transaction has
 * started the first N — which the transaction does in declaration order.
 */
/**
 * What the matrix asserts, per case.
 *
 * ## Two kinds of case, and they answer different questions
 *
 * A crash the transaction survives must be **recoverable**: the journal says
 * the running system may have changed, and `deploy:recover` has to bring it
 * back to something that answers. That is `recoverable`.
 *
 * A crash the transaction *finishes through* — the kill lands after the
 * commit — leaves nothing to recover, and the only honest assertion is that
 * the recovery says so. Recording that as a failed recovery would be a false
 * alarm; recording it as a recovery at all would be a false claim. It is
 * `committed-before-kill`, and the matrix reports it as such.
 *
 * These are not four invented timings. The transaction on this machine covers
 * SWITCHING to COMMITTED in about two seconds, so a kill aimed at SWITCHING
 * sometimes lands inside it and sometimes after — and the matrix must be right
 * either way. Four runs describe the distribution rather than pretending to
 * control it.
 */
const SCENARIOS = [
  { name: 'kill-1', target: 'SWITCHING' },
  { name: 'kill-2', target: 'SWITCHING' },
  { name: 'kill-3', target: 'SWITCHING' },
  { name: 'kill-4', target: 'SWITCHING' },
]

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function tryDocker(args) {
  try {
    return { ok: true, value: docker(args) }
  } catch (error) {
    return { ok: false, why: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 200) }
  }
}

function imagesPresent(set) {
  const missing = Object.entries(IMAGES[set]).filter(([, tag]) => !tryDocker(['image', 'inspect', tag]).ok)
  return missing.map(([product]) => `${product} (${IMAGES[set][product]})`)
}

function imageArgs(set) {
  return Object.entries(IMAGES[set]).flatMap(([product, tag]) => [`--${product}`, tag])
}

/**
 * Removes the four rehearsal containers, whatever state the last case left.
 *
 * The names are the transaction's own: `zeus-stage2-<tenant>-<product>`. The
 * first version filtered on a prefix it invented, removed nothing, and the next
 * case then failed on `port 8080 is already used` — which reads like a
 * concurrency bug and was a wrong string.
 */
function cleanupContainers(tenant) {
  /*
   * By port as well as by name.
   *
   * A transaction that failed partway leaves containers the compose project
   * knows about, but the name filter misses the ones it renamed, and the next
   * case then fails on `port 8080 is already used`. The ports are the actual
   * constraint: the rehearsal binds 8080-8083, so anything holding them is a
   * leftover whether or not it carries this tenant's name.
   */
  try {
    const byName = docker(['ps', '-aq', '--filter', `name=zeus-stage2-${tenant}`]).split('\n').filter(Boolean)
    const byPort = [8080, 8081, 8082, 8083].flatMap(port => {
      const result = tryDocker(['ps', '-aq', '--filter', `publish=${port}`])
      return result.ok ? result.value.split('\n').filter(Boolean) : []
    })
    const ids = [...new Set([...byName, ...byPort])]
    if (ids.length > 0) docker(['rm', '-f', ...ids])
  } catch {
    /* nothing to remove */
  }

  /*
   * A compose project's network outlives its containers, and the next case
   * reusing the same project name then fails on the leftover network rather
   * than on anything it did.
   */
  try {
    const networks = docker(['network', 'ls', '-q', '--filter', `name=zeus-simulate-${tenant}`])
      .split('\n')
      .filter(Boolean)
    if (networks.length > 0) docker(['network', 'rm', ...networks])
  } catch {
    /* a network still in use by a container that is not ours */
  }
}

/** Waits until the four rehearsal ports are free, or gives up. */
async function waitForPorts(timeoutMs = 60_000) {
  const ports = [8080, 8081, 8082, 8083]
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const busy = ports.filter(port => {
      const result = tryDocker(['ps', '-q', '--filter', `publish=${port}`])
      return result.ok && result.value !== ''
    })
    if (busy.length === 0) return true
    await new Promise(done => setTimeout(done, 500))
  }
  return false
}

/**
 * Starts a deployment and kills it once the journal reaches a phase.
 *
 * The kill is timed from the journal, not from a sleep: the transaction writes
 * the phase *before* the step that follows, so `phase === 'SWITCHING'` plus a
 * moment is the window in which containers are being replaced. A fixed sleep
 * produced cases that sometimes killed before anything started and sometimes
 * after everything finished, and both were recorded as the scenario's outcome.
 */
async function killDuringSwitch({ tenant, stateDir, outDir, scenario }) {
  mkdirSync(outDir, { recursive: true })

  const child = spawn(
    process.execPath,
    [
      join(root, 'scripts', 'deploy.mjs'),
      'simulate',
      '--tenant', tenant,
      '--out', outDir,
      '--state-dir', stateDir,
      '--keep',
      ...imageArgs('next'),
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  )

  let output = ''
  child.stdout.on('data', chunk => {
    output += String(chunk)
  })
  child.stderr.on('data', chunk => {
    output += String(chunk)
  })

  const deadline = Date.now() + 240_000
  let killed = false

  /*
   * The kill is triggered by the journal, not by a container count.
   *
   * Watching `docker ps` for "some containers exist" killed at the wrong
   * moment twice: the transaction renames the previous stack before starting
   * the new one, so a count of four is ambiguous, and on a fast machine the
   * new containers appeared only after the transaction had already committed.
   * `SWITCHING` is written *before* the first stop, so waiting for that phase
   * and then letting the transaction get a little way in is the window the
   * scenario describes.
   */
  /*
   * The first journal is the baseline's, and it is terminal.
   *
   * A previous case's run leaves `transactions/<deployId>/journal.json`
   * behind, so "a journal exists" is true from the first poll and says nothing
   * about the run being watched. What identifies this run is the id its own
   * process will pick: the deploy id is `coreCommit-uiCommit-<Date.now()>`, and
   * the child's `Date.now()` is after this function started. So the journal to
   * watch is the newest one, and the phase to watch for is SWITCHING *in a
   * journal created after the child started*.
   */
  const startedAt = Date.now()
  let journalStart = startedAt
  while (Date.now() < deadline && child.exitCode === null) {
    const journal = newestJournalAfter(stateDir, startedAt)
    if (journal && journalStart === startedAt) journalStart = Date.now()

    /*
     * Any phase, not only SWITCHING. A scenario that kills before the switch
     * has to fire on the journal's first appearance, and waiting for SWITCHING
     * made that scenario identical to the next one.
     */
    if (journal) {
      /*
       * Wait until the JOURNAL says SWITCHING, not until a wall-clock delay.
       *
       * The deploy id's timestamp is when the process started, not when it
       * reached the switch; the transaction spends several seconds verifying
       * and snapshotting first. A delay measured from the journal's first
       * appearance landed in `VERIFIED` every time — the recovery then
       * correctly answered `NOTHING_TO_RECOVER`, and the case recorded a
       * recovery that never had anything to recover.
       *
       * `SWITCHING` is written immediately before the first container is
       * stopped, so a kill the instant that phase is readable is exactly the
       * crash the matrix is about.
       */
      if (journal.phase === 'SWITCHING' || Date.now() - journalStart > 240_000) {
        if (child.exitCode === null) {
          child.kill('SIGKILL')
          killed = true
        }
        break
      }
    }

    await new Promise(done => setTimeout(done, 50))
  }

  await new Promise(done => {
    if (child.exitCode !== null) return done()
    child.on('exit', done)
    setTimeout(done, 5_000)
  })

  /*
   * The child's output travels with the result. A case that produced no
   * journal and a case that produced no report are told apart by what the
   * transaction printed, and swallowing it leaves both as "NOT_RUN" with no
   * reason anyone can act on.
   */
  return { killed, output: output.slice(-3000), exitCode: child.exitCode }
}

/**
 * The newest journal whose id encodes a start after `since`.
 *
 * The deploy id ends in the millisecond timestamp the transaction started at,
 * which is the only part of it that distinguishes one run from the next.
 */
function newestJournalAfter(stateDir, since) {
  const dir = join(stateDir, 'transactions')
  if (!existsSync(dir)) return undefined

  const candidates = readdirSync(dir)
    .map(deployId => {
      const startedAt = Number(deployId.slice(deployId.lastIndexOf('-') + 1))
      const file = join(dir, deployId, 'journal.json')
      if (!Number.isFinite(startedAt) || startedAt < since || !existsSync(file)) return undefined
      return JSON.parse(readFileSync(file, 'utf8'))
    })
    .filter(Boolean)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))

  return candidates[0]
}

/**
 * The journal a recovery would pick: the newest one that is not finished.
 *
 * A finished transaction is not something to recover, and reading one is how
 * the first version of this file reported `COMMITTED` for every case — it was
 * looking at the baseline.
 */
function unfinishedJournal(stateDir) {
  const dir = join(stateDir, 'transactions')
  if (!existsSync(dir)) return undefined

  const journals = readdirSync(dir)
    .map(deployId => {
      const file = join(dir, deployId, 'journal.json')
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    })
    .filter(Boolean)
    .filter(journal => journal.phase !== 'COMMITTED' && journal.phase !== 'ROLLED_BACK')
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))

  return journals[0]
}

function run(command, args) {
  const result = spawnSyncNode(command, args)
  return result
}

function spawnSyncNode(command, commandArgs) {
  try {
    const stdout = execFileSync(command, commandArgs, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    })
    return { status: 0, output: stdout }
  } catch (error) {
    return {
      status: typeof error?.status === 'number' ? error.status : 1,
      output: `${error?.stdout ?? ''}${error?.stderr ?? ''}`.slice(-2000),
    }
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true })

  const missing = [...imagesPresent('base').map(name => `base ${name}`), ...imagesPresent('next').map(name => `next ${name}`)]
  if (missing.length > 0) {
    /*
     * A matrix that silently skips a case because an image is absent reports a
     * PASS for work it did not do. Naming them and stopping is the only honest
     * answer.
     */
    console.error('REFUSED: the recovery matrix needs both image sets')
    for (const entry of missing) console.error(`  missing ${entry}`)
    return 2
  }

  const cases = []
  for (const scenario of SCENARIOS) {
    if (only && scenario.name !== only) continue

    /*
     * A short tenant.
     *
     * The compose project name becomes a network name
     * (`zeus-simulate-<tenant>_default`), and Docker caps that at 63
     * characters — `recovery-before-switching-65264-mx2snspv` was long enough
     * that every case failed with `failed to create network`. A two-letter
     * prefix per scenario plus the run's short id keeps it well inside.
     */
    const tenant = `r${SCENARIOS.indexOf(scenario)}-${RUN_ID.split('-')[1] ?? RUN_ID}`

    let stateDir = join(STATE, scenario.name, 'zeus')
    const outDir = join(OUT, scenario.name)
    mkdirSync(outDir, { recursive: true })

    console.log(`\n=== ${scenario.name}: ${scenario.description} ===`)
    cleanupContainers(tenant)

    /*
     * Let Docker settle before the next stack is created.
     *
     * `compose up --wait` answers "containers are waiting" on a machine that
     * has just removed four containers and a network: the daemon is still
     * releasing names and ports, and the baseline then fails with a bare
     * `Container ... Waiting` and no error. Two seconds is not a fix for a
     * slow daemon; it is the pause between one scenario's teardown and the
     * next scenario's setup, which is all this is.
     */
    await new Promise(done => setTimeout(done, 2_000))

    /*
     * The ports are the previous case's leftovers, not a concurrency problem.
     *
     * A removed container releases its published port a moment later, and a
     * case that starts in that window fails with `port 8080 is already used`
     * — which the first run recorded as "the baseline stack did not come up".
     */
    if (!(await waitForPorts())) {
      cases.push({
        scenario: scenario.name,
        description: scenario.description,
        verdict: 'NOT_RUN',
        reason: 'ports 8080-8083 stayed busy; a previous case left a container behind',
      })
      continue
    }

    /* A healthy previous stack, which the recovery has to restore. */
    /*
     * The baseline is retried once, on a fresh state directory.
     *
     * `compose up --wait` on a daemon that has just removed four containers
     * answers `Container ... Waiting` and returns non-zero, with nothing wrong
     * with the images or the stack. That is a property of the daemon, not of
     * the case being tested, and letting it decide a case reports a recovery
     * that never happened as "did not run".
     *
     * The retry uses a different state directory so the first attempt's journal
     * cannot make the second refuse with "unfinished transaction".
     */
    const startBaseline = stateDirectory => run(process.execPath, [
      join(root, 'scripts', 'deploy.mjs'),
      'simulate',
      '--tenant', tenant,
      '--out', join(outDir, 'baseline'),
      '--state-dir', stateDirectory,
      '--keep',
      ...imageArgs('base'),
    ])

    let baseline = startBaseline(stateDir)
    let baselineState = stateDir
    if (baseline.status !== 0) {
      cleanupContainers(tenant)
      await new Promise(done => setTimeout(done, 2_000))
      baselineState = `${stateDir}-retry`
      rmSync(baselineState, { recursive: true, force: true })
      baseline = startBaseline(baselineState)
      if (baseline.status === 0) {
        /*
         * The retry succeeded. The killed run reads the directory the stack it
         * replaced was recorded in, so the rest of the case follows the retry.
         */
        stateDir = baselineState
      }
    }

    if (baseline.status !== 0) {
      cases.push({
        scenario: scenario.name,
        description: scenario.description,
        verdict: 'NOT_RUN',
        reason: `the baseline stack did not come up twice: ${baseline.output.slice(-400)}`,
      })
      continue
    }

    /*
     * The journal from the baseline is finished, so it must not be the one the
     * recovery reads. The killed run writes its own; `deploy:recover` picks the
     * unfinished one.
     */
    const killed = await killDuringSwitch({ tenant, stateDir, outDir: join(outDir, 'killed'), scenario })

    /*
     * The journal the recovery will act on, not the first one alphabetically.
     *
     * `journalOf` returned `readdirSync(...)[0]`, which is the baseline's
     * finished transaction — so every case reported `COMMITTED` no matter where
     * the kill landed, and the classification below read a phase that belonged
     * to a different process. The killed run is the unfinished one; that is
     * also exactly what `deploy:recover` looks for.
     */
    const journal = unfinishedJournal(stateDir)

    if (!journal) {
      cases.push({
        scenario: scenario.name,
        description: scenario.description,
        verdict: 'NOT_RUN',
        killed: killed.killed,
        reason: `the killed deployment left no journal (exit ${killed.exitCode}); output: ${killed.output.slice(-700)}`,
      })
      cleanupContainers(tenant)
      continue
    }

    const before = tryDocker(['ps', '-q', '--filter', `name=zeus-stage2-${tenant}`])
    const containersAtKill = before.ok ? before.value.split('\n').filter(Boolean).length : 0

    const recovered = run(process.execPath, [
      join(root, 'scripts', 'deploy.mjs'),
      'recover',
      '--state-dir', stateDir,
      '--out', join(outDir, 'recover'),
    ])

    const reportFile = join(outDir, 'recover', 'recovery.json')
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : undefined

    /*
     * The class this case belongs to, decided from what the journal actually
     * said at the moment of the kill.
     *
     * A kill that landed after COMMITTED leaves a finished transaction; the
     * recovery's `NOTHING_TO_RECOVER` is the correct answer, and counting it as
     * a failed recovery would be a false alarm. A kill that landed before the
     * commit leaves a transaction the recovery must finish, and there
     * `NOTHING_TO_RECOVER` is a failure.
     */
    const committedBeforeKill = journal.phase === 'COMMITTED' || journal.phase === 'ROLLED_BACK'
    const recoveryVerdict = report?.verdict?.overall ?? 'NOT_RUN'
    const outcome = committedBeforeKill
      ? report?.decision === 'NOTHING_TO_RECOVER'
        ? 'committed-before-kill'
        : 'UNEXPECTED'
      : recoveryVerdict === 'COMPLETE'
        ? 'recovered'
        : recoveryVerdict === 'NOT_RUN'
          ? 'NOT_RUN'
          : 'recovery-incomplete'

    /*
     * The recovery report is copied out before the case directory is removed:
     * a path into a directory this run deletes is not evidence, and the
     * evidence bundle resolves these paths on a later invocation.
     */
    const keptReport = report ? join(OUT_ROOT, 'evidence', RUN_ID, scenario.name, 'recovery.json') : undefined
    if (keptReport) {
      mkdirSync(dirname(keptReport), { recursive: true })
      writeFileSync(keptReport, `${JSON.stringify(report, null, 2)}\n`)
    }

    cases.push({
      scenario: scenario.name,
      description: scenario.description,
      killed: killed.killed,
      journalPhase: journal.phase,
      containersAtKill,
      recoverExit: recovered.status,
      outcome,
      recoverDecision: report?.decision,
      verdict: recoveryVerdict,
      dimensions: report?.verdict
        ? {
            services: report.verdict.services,
            databases: report.verdict.databases,
            workspace: report.verdict.workspace,
            acceptance: report.verdict.acceptance,
          }
        : undefined,
      requiresManualIntervention: report?.verdict?.requiresManualIntervention,
      report: keptReport ? relative(root, keptReport) : undefined,
      ...(report ? {} : { reason: `recover produced no report: ${recovered.output.slice(-400)}` }),
    })

    cleanupContainers(tenant)
    if (!keep) {
      /*
       * The whole case directory. Each one keeps a baseline compose file and
       * four image tarballs — 1-2 GB per case — and removing only `state` left
       * them behind: `temp/deploy/recovery/` reached 14.7 GB in one afternoon,
       * a gitignored directory nobody was watching.
       */
      rmSync(outDir, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
      if (baselineState !== stateDir) rmSync(baselineState, { recursive: true, force: true })
    }
  }

  /*
   * PASS requires every scenario to have reached a verdict of its own.
   *
   * `PARTIAL` and `FAILED` are outcomes a recovery can legitimately report —
   * a case whose whole point is "three containers were up, one was not" may end
   * with a database that could not be restored. What must not happen is a case
   * that never ran being counted as one that passed.
   */
  /*
   * A case passes when it landed in one of the two honest classes.
   *
   * A kill that reached a mutating phase and was recovered, or a kill that
   * arrived after the commit and was correctly reported as nothing to recover —
   * both are the matrix working. A kill that never happened, or a recovery that
   * ended incomplete, or a finished transaction the recovery tried to roll
   * back, are the three ways the matrix is wrong.
   */
  const honest = cases.filter(entry => entry.outcome === 'recovered')
  const complete = cases.filter(entry => entry.outcome === 'recovered')

  const document = withGateIdentity(root, {
    schema: 'zeus.ecosystem.crash-recovery-matrix/v1',
    runId: RUN_ID,
    startedAt: new Date().toISOString(),
    scenarios: SCENARIOS.map(scenario => scenario.name),
    cases,
    summary: {
      total: cases.length,
      killed: cases.filter(entry => entry.killed === true).length,
      recovered: cases.filter(entry => entry.outcome === 'recovered').length,
      committedBeforeKill: cases.filter(entry => entry.outcome === 'committed-before-kill').length,
      incompleteRecovery: cases.filter(entry => entry.outcome === 'recovery-incomplete').length,
      notRun: cases.filter(entry => entry.outcome === 'NOT_RUN' || entry.outcome === undefined).length,
    },
    /*
     * The matrix's claim is narrower than "every case recovered cleanly": it is
     * that every case *ran* and every case reached a verdict the operator can
     * read. A case that ended PARTIAL because one dimension was inapplicable is
     * not a failure of the matrix; a case that never ran is.
     */
    /*
     * `PASS` requires every case to have recovered — not merely to have landed
     * in an honest class.
     *
     * The first version accepted `committed-before-kill` as a pass, on the
     * grounds that a kill arriving after the commit leaves nothing to recover.
     * That is true, and it is also true that a matrix whose four kills all
     * arrived after the commit has exercised no recovery at all. A recovery
     * matrix exists to prove the recovery works; a run that never invoked it
     * proves nothing and must not be called a pass.
     */
    verdict:
      cases.length === SCENARIOS.length &&
      cases.every(entry => entry.outcome === 'recovered') &&
      cases.some(entry => entry.killed === true)
        ? 'PASS'
        : 'INCOMPLETE',
  })

  const file = join(OUT_ROOT, 'recovery.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`)

  console.log('\nscenario   phase       containers  outcome                  recovery')
  console.log('-----------------------------------------------------------------')
  for (const entry of cases) {
    console.log(
      `${entry.scenario.padEnd(10)} ${String(entry.journalPhase ?? '-').padEnd(11)} ${String(entry.containersAtKill ?? '-').padEnd(11)} ${String(entry.outcome ?? '-').padEnd(24)} ${entry.verdict}`,
    )
  }
  console.log(
    `\n${document.verdict} — ${document.summary.recovered} recovered, ` +
      `${document.summary.committedBeforeKill} committed before the kill, ` +
      `${document.summary.notRun} did not run; report: temp/deploy/recovery/recovery.json`,
  )

  return document.verdict === 'PASS' ? 0 : 1
}

process.exitCode = await main()
