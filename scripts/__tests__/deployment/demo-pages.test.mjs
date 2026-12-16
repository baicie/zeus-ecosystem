import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { finalize, matchesSnapshot, pagesPlan, siteCurrent } from '../../deployment/demo-pages.mjs'

const snapshot = {
  sources: {
    core: { commit: 'a'.repeat(40) },
    ui: { commit: 'b'.repeat(40) },
    ecosystem: { commit: 'c'.repeat(40) },
  },
}
const install = {
  unit: 'ai',
  lockfileSha256: '1'.repeat(64),
  packages: [{ name: '@zeus-web/ai-core', version: '0.2.0-rc.13', source: 'ui' }],
  candidateSet: {
    sources: snapshot.sources,
    core: { coreVersion: '0.2.0-rc.12' },
  },
}

function info(unit) {
  return {
    schema: 'zeus.build-info/v1',
    sourceMode: 'candidate',
    candidateId: 'sha256:' + 'd'.repeat(64),
    product: unit === 'ai' ? 'ai-workbench' : unit,
    app: { commit: snapshot.sources.ecosystem.commit },
    coreCommit: snapshot.sources.core.commit,
    uiCommit: unit === 'playground' ? null : snapshot.sources.ui.commit,
    artifactDigest: 'sha256:' + 'e'.repeat(64),
  }
}

test('Pages takes its app and package identities from a verified candidate install', () => {
  const plan = pagesPlan(install, snapshot)
  assert.equal(plan.ecosystemCommit, snapshot.sources.ecosystem.commit)
  assert.equal(plan.versions.core, '0.2.0-rc.12')
  assert.equal(plan.versions.ui, '0.2.0-rc.13')
  assert.notEqual(plan.candidateId, pagesPlan({ ...install, lockfileSha256: '2'.repeat(64) }, snapshot).candidateId)
  assert.equal(pagesPlan({ ...install, unit: 'playground' }, snapshot).sources.ui, null)
  const changed = { sources: { ...snapshot.sources, ui: { commit: 'f'.repeat(40) } } }
  assert.throws(() => pagesPlan(install, changed), /UI/)
})

test('wrong app, published or synthetic bytes and stale commits cannot pass the Pages gate', () => {
  assert.ok(matchesSnapshot(info('playground'), 'playground', snapshot))
  assert.ok(matchesSnapshot(info('ai'), 'ai', snapshot))
  for (const change of [
    { product: 'admin' }, { coreCommit: null }, { app: {} }, { uiCommit: '0'.repeat(40) },
    { candidateId: null }, { sourceMode: 'published' }, { synthetic: true },
  ]) assert.ok(!matchesSnapshot({ ...info('ai'), ...change }, 'ai', snapshot))
})

test('a missing or outdated Pages app needs a retry even if the host is current', async () => {
  const read = async unit => info(unit)
  assert.equal(await siteCurrent(snapshot, read), true)
  assert.equal(await siteCurrent(snapshot, unit => unit === 'ai' ? null : read(unit)), false)
  assert.equal(await siteCurrent(snapshot, unit => ({ ...info(unit), uiCommit: null })), false)
})

test('the static manifest binds the actual recording and rejects a mismatched one', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zeus-static-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'build-info.json')
  const data = join(dir, 'ai-demo-recording.json')
  writeFileSync(file, JSON.stringify(info('ai')))
  writeFileSync(join(dir, 'index.html'), '<html></html>')
  writeFileSync(data, '{}')
  assert.throws(() => finalize(dir, 'ai', snapshot), /recording/)
  const { coreCommit, uiCommit } = info('ai')
  writeFileSync(data, JSON.stringify({ coreCommit, uiCommit }))
  finalize(dir, 'ai', snapshot)
  const result = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(result.files.map(entry => entry.path), ['ai-demo-recording.json', 'index.html'])
  assert.notEqual(result.artifactDigest, info('ai').artifactDigest)
})
