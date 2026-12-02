/**
 * The previous-state record is rebuilt field by field, so a field it does not
 * name is a field the rollback never sees.
 *
 * ## The failure on 2026-12-02
 *
 * A Playground adoption rolled back and left production serving 502. The
 * previous container was renamed back, then `compose up` ran from *this
 * deployment's* template — which has no host `nginx.conf` mount, because the
 * candidate renders its own configuration. The previous image does not render
 * one: nginx started with no server block, nothing listened on port 80.
 *
 * The snapshot of the previous project's own compose was on disk the whole
 * time, and `capturePreviousState` was carrying its path. `writePreviousState`
 * rebuilds the document from named fields — `containers`, `buildInfos`,
 * `renamed` — and the path was not one of them. The rollback read the file and
 * found nothing to replay.
 *
 * Twice during this work a fix was written at the producer and dropped at a
 * field-by-field copy. This is the test that notices.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { readPreviousState, writePreviousState } from '../../deployment/journal.mjs'

describe('writePreviousState', () => {
  it('keeps the previous compose path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-previous-'))
    try {
      const file = writePreviousState(dir, 'deploy-1', {
        containers: { playground: { name: 'zeus-playground' } },
        buildInfos: {},
        renamed: [],
        previousSnapshotPath: '/home/ubuntu/.zeus/deploy-state/previous/playground/compose.yml',
        previousSnapshotProject: 'zeus-playground',
      })

      const written = readPreviousState(file)
      assert.equal(
        written.previousSnapshotPath,
        '/home/ubuntu/.zeus/deploy-state/previous/playground/compose.yml',
        'the rollback replays this file; a record without it restarts the candidate template',
      )
      assert.equal(written.previousSnapshotProject, 'zeus-playground')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('omits both fields when there is no snapshot', () => {
    /*
     * A deployment that is not a legacy adoption has no previous project
     * compose. An empty string or a null would be a path the replay tries to
     * open; absence is the honest value.
     */
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-previous-'))
    try {
      const file = writePreviousState(dir, 'deploy-2', {
        containers: {},
        buildInfos: {},
        renamed: [],
      })
      const written = readPreviousState(file)
      assert.equal('previousSnapshotPath' in written, false)
      assert.equal('previousSnapshotProject' in written, false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
