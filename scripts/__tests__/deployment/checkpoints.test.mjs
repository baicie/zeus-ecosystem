/**
 * The test checkpoint is inert unless three things line up.
 *
 * The isolation matrix now sends a real SIGKILL at these barriers, so the
 * door has to stay shut on the production path while opening for the
 * run-scoped isolation stage that explicitly asks for it.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'

import {
  assertNoProductionCheckpoints,
  checkpointEnabled,
  reachCheckpoint,
} from '../../deployment/checkpoints.mjs'

let saved
let directory

beforeEach(() => {
  saved = {
    checkpoint: process.env.ZEUS_TEST_CHECKPOINTS,
    checkpointDir: process.env.ZEUS_TEST_CHECKPOINT_DIR,
  }
  delete process.env.ZEUS_TEST_CHECKPOINTS
  delete process.env.ZEUS_TEST_CHECKPOINT_DIR
  directory = mkdtempSync(path.join(tmpdir(), 'zeus-checkpoint-'))
})

afterEach(() => {
  for (const [key, value] of Object.entries({
    ZEUS_TEST_CHECKPOINTS: saved.checkpoint,
    ZEUS_TEST_CHECKPOINT_DIR: saved.checkpointDir,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(directory, { recursive: true, force: true })
})

describe('checkpoint admission', () => {
  test('is off when the environment names no checkpoint', () => {
    process.env.ZEUS_TEST_CHECKPOINT_DIR = directory
    assert.equal(checkpointEnabled('AFTER_BACKUP', { mode: 'online' }), false)
  })

  test('refuses an online transaction that did not opt in', () => {
    process.env.ZEUS_TEST_CHECKPOINTS = 'AFTER_BACKUP'
    process.env.ZEUS_TEST_CHECKPOINT_DIR = directory
    assert.throws(
      () => checkpointEnabled('AFTER_BACKUP', { mode: 'online' }),
      /local rehearsal path and the explicit isolation stage/,
    )
  })

  test('opens only for the explicit isolation opt-in', () => {
    process.env.ZEUS_TEST_CHECKPOINTS = 'AFTER_BACKUP'
    process.env.ZEUS_TEST_CHECKPOINT_DIR = directory
    assert.equal(
      checkpointEnabled('AFTER_BACKUP', { mode: 'online', allowIsolation: true }),
      true,
    )
  })

  test('the production stage refuses the variable outright', () => {
    process.env.ZEUS_TEST_CHECKPOINTS = 'AFTER_BACKUP'
    assert.throws(() => assertNoProductionCheckpoints(), /checkpoints are a local-rehearsal tool/)
  })
})

describe('the barrier', () => {
  test('records arrival and continues when the harness removes the marker', async () => {
    process.env.ZEUS_TEST_CHECKPOINTS = 'AFTER_BACKUP'
    process.env.ZEUS_TEST_CHECKPOINT_DIR = directory

    const waiting = reachCheckpoint('AFTER_BACKUP', {
      mode: 'online',
      allowIsolation: true,
      timeoutMs: 5_000,
    })

    const marker = path.join(directory, 'AFTER_BACKUP.reached')
    const deadline = Date.now() + 2_000
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(existsSync(marker), true, 'the checkpoint did not record arrival')

    rmSync(marker)
    await waiting
  })
})
