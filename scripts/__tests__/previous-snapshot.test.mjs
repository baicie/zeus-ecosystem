/**
 * The snapshot a legacy adoption has to be able to roll back to.
 *
 * ## Why these cases are about replay, not about JSON
 *
 * A snapshot that validates and cannot be replayed is worse than none: it
 * reports a rollback target that does not exist. Every case here is a way the
 * file could look right and restore nothing.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import {
  SNAPSHOT_SCHEMA,
  captureSnapshot,
  snapshotIsReplayable,
  writeSnapshot,
} from '../deployment/previous-snapshot.mjs'

const LAYOUT = `sha256:${'a'.repeat(64)}`
const CONFIG = `sha256:${'b'.repeat(64)}`

function workspace({ compose = 'services:\n  admin:\n    image: x\n', env = 'ZEUS_ADMIN_EMAIL=a@b\nZEUS_ADMIN_PASSWORD=secret\n', withEnv = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'zeus-snapshot-'))
  const composeFile = join(directory, 'docker-compose.deploy.yml')
  writeFileSync(composeFile, compose)

  const envFile = join(directory, '.env')
  if (withEnv) writeFileSync(envFile, env)

  return { directory, composeFile, envFile }
}

function topologyUnit(composeFile, envFile) {
  return {
    composeProject: 'zeus-admin',
    composeFile,
    workingDirectory: join(composeFile, '..'),
    legacyEnvFiles: [envFile],
  }
}

function container(overrides = {}) {
  return {
    serviceId: 'admin',
    containerId: 'c'.repeat(64),
    containerName: 'zeus-admin',
    imageReference: 'ccr.ccs.tencentyun.com/zeus123/zeus@sha256:' + 'd'.repeat(64),
    configDigest: CONFIG,
    wasRunning: true,
    networks: ['zeus-admin_default'],
    mounts: ['bind:/data'],
    ...overrides,
  }
}

describe('capturing a snapshot', () => {
  test('records the compose content, its digest and the services', () => {
    const { composeFile, envFile } = workspace()
    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })

    assert.equal(captured.ok, true, (captured.problems ?? []).join('; '))
    assert.equal(captured.snapshot.schema, SNAPSHOT_SCHEMA)
    assert.match(captured.snapshot.composeSha256, /^sha256:[0-9a-f]{64}$/)
    assert.equal(captured.snapshot.services.length, 1)
    assert.equal(captured.snapshot.services[0].configDigest, CONFIG)
  })

  test('records the environment variable names, never their values', () => {
    /*
     * The snapshot is written into a state directory that tooling reads and
     * that can end up attached to a report. A credential in it would be a
     * credential in every copy of that report.
     */
    const { composeFile, envFile } = workspace()
    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })

    const serialised = JSON.stringify(captured.snapshot)
    assert.ok(!serialised.includes('secret'), 'the password value must not appear in the snapshot')
    assert.deepEqual(captured.snapshot.privateEnvSnapshotRef[0].variableNames, [
      'ZEUS_ADMIN_EMAIL',
      'ZEUS_ADMIN_PASSWORD',
    ])
  })

  test('a unit with no containers is refused', () => {
    const { composeFile, envFile } = workspace()
    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [],
    })

    assert.equal(captured.ok, false)
    assert.ok(captured.problems.some(problem => /snapshot of nothing/.test(problem)))
  })

  test('a missing compose file is refused, because there is nothing to replay', () => {
    const { composeFile, envFile } = workspace()
    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(join(composeFile, '../absent.yml'), envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })

    assert.equal(captured.ok, false)
    assert.ok(captured.problems.some(problem => /nothing to replay/.test(problem)))
  })
})

describe('writing and replaying', () => {
  test('the written snapshot can be replayed', () => {
    const { composeFile, envFile } = workspace()
    const directory = mkdtempSync(join(tmpdir(), 'zeus-state-'))

    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })
    assert.equal(captured.ok, true)

    const written = writeSnapshot({ snapshot: captured.snapshot, directory })
    const record = JSON.parse(readFileSync(written.recordPath, 'utf8'))

    const replay = snapshotIsReplayable({ snapshot: record })
    assert.equal(replay.replayable, true, replay.problems.join('; '))
  })

  test('a compose file edited after the snapshot is not replayable', () => {
    /*
     * The snapshot names a file and a digest. If the file changed — a person
     * editing it on the host, a workflow uploading a new one — replaying it
     * restores a topology that was never the one running.
     */
    const { composeFile, envFile } = workspace()
    const directory = mkdtempSync(join(tmpdir(), 'zeus-state-'))

    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })
    const written = writeSnapshot({ snapshot: captured.snapshot, directory })
    const record = JSON.parse(readFileSync(written.recordPath, 'utf8'))

    writeFileSync(written.composePath, 'services:\n  admin:\n    image: something-else\n')

    const replay = snapshotIsReplayable({ snapshot: record })
    assert.equal(replay.replayable, false)
    assert.ok(replay.problems.some(problem => /is not the file that was captured/.test(problem)))
  })

  test('an environment file that changed is reported', () => {
    const { composeFile, envFile } = workspace()
    const directory = mkdtempSync(join(tmpdir(), 'zeus-state-'))

    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })
    const written = writeSnapshot({ snapshot: captured.snapshot, directory })
    const record = JSON.parse(readFileSync(written.recordPath, 'utf8'))

    writeFileSync(envFile, 'ZEUS_ADMIN_EMAIL=a@b\nZEUS_ADMIN_PASSWORD=rotated\n')

    const replay = snapshotIsReplayable({ snapshot: record })
    assert.equal(replay.replayable, false)
    assert.ok(replay.problems.some(problem => /changed since the snapshot/.test(problem)))
  })

  test('a service with no usable config digest is not a rollback target', () => {
    /*
     * The snapshot's whole value is that it names bytes rather than a tag. A
     * service recorded without one is a service the rollback would resolve by
     * tag, which is whatever the registry holds at that moment.
     */
    const { composeFile, envFile } = workspace()
    const directory = mkdtempSync(join(tmpdir(), 'zeus-state-'))

    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container({ configDigest: 'latest' })],
    })
    const written = writeSnapshot({ snapshot: captured.snapshot, directory })
    const record = JSON.parse(readFileSync(written.recordPath, 'utf8'))

    const replay = snapshotIsReplayable({ snapshot: record })
    assert.equal(replay.replayable, false)
    assert.ok(replay.problems.some(problem => /no usable config digest/.test(problem)))
  })

  test('a missing environment file is reported, not fatal', () => {
    /*
     * The containers it configured are still running with their environment
     * baked in. Refusing to start a deployment because a credential file moved
     * would block work that can proceed; the rollback is what needs the file,
     * and it needs to know it is gone.
     */
    const { composeFile, envFile } = workspace()
    const directory = mkdtempSync(join(tmpdir(), 'zeus-state-'))

    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })
    const written = writeSnapshot({ snapshot: captured.snapshot, directory })
    const record = JSON.parse(readFileSync(written.recordPath, 'utf8'))

    execFileSync('rm', ['-f', envFile])
    const replay = snapshotIsReplayable({ snapshot: record })
    assert.equal(replay.replayable, false)
    assert.ok(replay.problems.some(problem => /existed at capture and is gone/.test(problem)))
  })
})

describe('the record shape', () => {
  test('the compose content travels beside the record, not inside it', () => {
    /*
     * A snapshot record that embedded a compose file would be a record whose
     * digest is about a field rather than about a file, and the file a rollback
     * replays would be the embedded copy — which nothing else can read.
     */
    const { composeFile, envFile } = workspace()
    const directory = mkdtempSync(join(tmpdir(), 'zeus-state-'))

    const captured = captureSnapshot({
      unit: 'admin',
      topologyUnit: topologyUnit(composeFile, envFile),
      layoutSha256: LAYOUT,
      containers: [container()],
    })
    const written = writeSnapshot({ snapshot: captured.snapshot, directory })

    assert.ok(written.composePath.endsWith('.snapshot.yml'))
    const record = JSON.parse(readFileSync(written.recordPath, 'utf8'))
    assert.equal(record.composeBytes, undefined, 'the record must not carry the compose content')
    assert.ok(readFileSync(written.composePath, 'utf8').includes('admin'))
  })
})

