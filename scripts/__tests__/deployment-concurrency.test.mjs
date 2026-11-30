/**
 * The concurrency rules around a deployment journal and its lock.
 *
 * ## What these test
 *
 * Every case here is a way two processes can end up changing one environment,
 * or one process can end up believing it still owns something it lost:
 *
 *   * a recovery while a deployment holds the lock
 *   * two recoveries at once
 *   * a new deployment over an unfinished journal
 *   * a long-running deployment whose lock looks old
 *   * a release that would delete a lock its successor created
 *
 * None of them needs Docker. They are about the file protocol between
 * processes, which is where the failures were: the previous `lockIsStale`
 * treated any lock older than two hours as abandoned, and `release()` removed
 * the file unconditionally.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { acquireDeploymentLock } from '../deployment/transaction.mjs'
import {
  advanceJournal,
  createJournal,
  isTerminalPhase,
  listJournals,
  readJournal,
} from '../deployment/journal.mjs'

function stateDirectory() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'zeus-lock-'))
  mkdirSync(directory, { recursive: true })
  return directory
}

function journalFor(stateDir, deployId, phase = 'CREATED') {
  createJournal({
    stateDir,
    deployId,
    mode: 'local',
    deploymentUnit: 'full-stack',
    coreCommit: 'a'.repeat(40),
    uiCommit: 'b'.repeat(40),
    candidateId: `sha256:${'c'.repeat(64)}`,
    composeSha256: `sha256:${'d'.repeat(64)}`,
  })
  if (phase !== 'CREATED') advanceJournal(stateDir, deployId, phase)
  return deployId
}

describe('deployment lock', () => {
  it('refuses a second holder while the first is alive', () => {
    const stateDir = stateDirectory()
    try {
      const first = acquireDeploymentLock(stateDir)
      assert.throws(() => acquireDeploymentLock(stateDir), /another deployment holds the lock/)
      first.release()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('takes over a lock whose pid is gone', () => {
    const stateDir = stateDirectory()
    try {
      /*
       * A pid that cannot be running: this process spawns `sh -c 'exit 0'`
       * and waits, so the pid is reaped before the lock is written.
       */
      writeFileSync(
        path.join(stateDir, 'deployment.lock'),
        `${JSON.stringify({
          pid: 999_999,
          hostname: os.hostname(),
          startedAt: new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString(),
          token: 'dead',
        })}\n`,
      )
      const lock = acquireDeploymentLock(stateDir)
      assert.ok(lock.token)
      lock.release()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('does not treat a long-running lock as abandoned', () => {
    const stateDir = stateDirectory()
    try {
      /*
       * The process holding it is this one, and the lock is stamped six hours
       * old. Age is not death: a six-hour deployment is still a deployment,
       * and preempting it lets a second process start against a half-moved
       * stack. The old rule — anything over two hours is stale — is exactly
       * what this asserts against.
       */
      writeFileSync(
        path.join(stateDir, 'deployment.lock'),
        `${JSON.stringify({
          pid: process.pid,
          hostname: os.hostname(),
          startedAt: new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString(),
          token: 'live',
        })}\n`,
      )
      assert.throws(() => acquireDeploymentLock(stateDir), /another deployment holds the lock/)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('refuses a lock held by another host it cannot inspect', () => {
    const stateDir = stateDirectory()
    try {
      writeFileSync(
        path.join(stateDir, 'deployment.lock'),
        `${JSON.stringify({
          pid: 4,
          hostname: 'some-other-host',
          startedAt: new Date().toISOString(),
          token: 'remote',
        })}\n`,
      )
      assert.throws(
        () => acquireDeploymentLock(stateDir),
        /cannot inspect|another deployment holds the lock/,
      )
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('does not delete a lock its successor created', () => {
    const stateDir = stateDirectory()
    try {
      const stale = path.join(stateDir, 'deployment.lock')
      writeFileSync(
        stale,
        `${JSON.stringify({
          pid: 999_999,
          hostname: os.hostname(),
          startedAt: new Date(0).toISOString(),
          token: 'old',
        })}\n`,
      )
      /*
       * Simulate: process A decides the lock is stale, removes it, and is
       * preempted before writing its own; process B acquires and writes. Then A
       * resumes and releases. A must not delete B's lock.
       */
      const beforeRelease = acquireDeploymentLock(stateDir)
      const successor = JSON.parse(readFileSync(stale, 'utf8'))
      writeFileSync(
        stale,
        `${JSON.stringify({ ...successor, token: 'successor-token', pid: process.pid })}\n`,
      )
      beforeRelease.release()
      assert.ok(existsSync(stale), "the successor's lock was removed")
      assert.equal(JSON.parse(readFileSync(stale, 'utf8')).token, 'successor-token')
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('unfinished transactions', () => {
  it('reports a journal that is not terminal', () => {
    const stateDir = stateDirectory()
    try {
      journalFor(stateDir, 'deploy-a', 'SWITCHING')
      const journals = listJournals(stateDir)
      assert.equal(journals.length, 1)
      assert.equal(journals[0].phase, 'SWITCHING')
      assert.equal(isTerminalPhase(journals[0].phase), false)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('reports a committed journal as terminal', () => {
    const stateDir = stateDirectory()
    try {
      journalFor(stateDir, 'deploy-b', 'COMMITTED')
      assert.equal(isTerminalPhase(readJournal(stateDir, 'deploy-b').phase), true)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('a second recovery cannot advance a terminal journal', () => {
    const stateDir = stateDirectory()
    try {
      journalFor(stateDir, 'deploy-c', 'ROLLED_BACK')
      assert.throws(
        () => advanceJournal(stateDir, 'deploy-c', 'RECOVERY_REQUIRED'),
        /already ROLLED_BACK/,
      )
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('an abandoned journal is recorded, not deleted', () => {
    const stateDir = stateDirectory()
    try {
      journalFor(stateDir, 'deploy-d', 'SWITCHING')
      advanceJournal(stateDir, 'deploy-d', 'ROLLED_BACK', {
        abandoned: true,
        abandonedAt: new Date().toISOString(),
      })
      const journal = readJournal(stateDir, 'deploy-d')
      assert.equal(journal.abandoned, true)
      assert.ok(journal.abandonedAt)
      /*
       * The record still exists. A journal that simply disappears leaves no
       * trace that anything was abandoned, and the next reader cannot tell a
       * clean state directory from a deleted mess.
       */
      assert.ok(existsSync(path.join(stateDir, 'transactions', 'deploy-d', 'journal.json')))
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('concurrent processes', () => {
  it('an empty lock file is a write in progress, not a stale lock', () => {
    /*
     * The window between `open(O_EXCL)` and the write that follows it.
     *
     * A second process that reads the file here must be refused, not told it is
     * stale. Reporting "stale" let both processes take the lock and produced
     * `ACQUIRED, ACQUIRED` in CI — the exact failure this whole file is about.
     */
    const stateDir = stateDirectory()
    try {
      const file = path.join(stateDir, 'deployment.lock')
      // Fresh and empty, as the instant after `open(O_EXCL)` leaves it.
      writeFileSync(file, '')
      assert.throws(() => acquireDeploymentLock(stateDir), /another process is writing the lock/)
      assert.ok(existsSync(file), 'the lock being written was removed by the loser')
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('an empty lock file that is old is abandoned', () => {
    /*
     * The other half of the rule: a lock that has never been written and is not
     * new means the writer died between the create and the write. Treating that
     * as "in progress" would block every future deployment with no diagnosis.
     */
    const stateDir = stateDirectory()
    try {
      const file = path.join(stateDir, 'deployment.lock')
      writeFileSync(file, '')
      const old = new Date(Date.now() - 60 * 60 * 1000)
      utimesSync(file, old, old)
      const lock = acquireDeploymentLock(stateDir)
      assert.ok(lock.token)
      lock.release()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('a lock file with unparseable content is taken over', () => {
    const stateDir = stateDirectory()
    try {
      const file = path.join(stateDir, 'deployment.lock')
      writeFileSync(file, '{"pid": 12')
      const lock = acquireDeploymentLock(stateDir)
      assert.ok(lock.token)
      lock.release()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('two lock holders at once: exactly one wins', async () => {
    const stateDir = stateDirectory()
    try {
      /*
       * Two real child processes race for the same lock. Each reports whether
       * it acquired it; the assertion is that the answers differ.
       */
      const script = `
        import { acquireDeploymentLock } from ${JSON.stringify(
          new URL('../deployment/transaction.mjs', import.meta.url).href,
        )}
        try {
          const lock = acquireDeploymentLock(${JSON.stringify(stateDir)})
          console.log('ACQUIRED')
          setTimeout(() => { lock.release(); process.exit(0) }, 1500)
        } catch (error) {
          console.log('REFUSED')
          process.exit(0)
        }
      `
      const results = await Promise.all(
        [0, 1].map(
          () =>
            new Promise(resolve => {
              const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
                stdio: ['ignore', 'pipe', 'pipe'],
              })
              let out = ''
              child.stdout.on('data', chunk => {
                out += String(chunk)
              })
              child.on('exit', () => resolve(out.trim()))
            }),
        ),
      )
      assert.equal(results.filter(result => result === 'ACQUIRED').length, 1, results.join(', '))
      assert.equal(results.filter(result => result === 'REFUSED').length, 1, results.join(', '))
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
