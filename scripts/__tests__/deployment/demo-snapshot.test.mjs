import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  REPOSITORIES,
  SCHEMA,
  resolveSnapshot,
} from '../../deployment/demo-snapshot.mjs'

const CORE = 'a'.repeat(40)
const UI = 'b'.repeat(40)
const ECO = 'c'.repeat(40)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zeus-demo-snapshot-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.github/workflows'), { recursive: true })
  writeFileSync(join(root, '.github/workflows/demo-deploy.yml'), 'name: Demo deploy\n')
  return root
}

function fakeFetch({ workflow = 'name: Demo deploy\n', refs = {} } = {}) {
  const urls = []
  const impl = async url => {
    urls.push(String(url))
    const text = String(url)
    if (text.includes('/git/ref/heads/main')) {
      const repository = text.match(/repos\/([^/]+\/[^/]+)\/git/)?.[1]
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: { sha: refs[repository] } }),
      }
    }
    if (text.includes('raw.githubusercontent.com')) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode(workflow).buffer,
      }
    }
    throw new Error(`unexpected URL ${url}`)
  }
  impl.urls = urls
  return impl
}

test('the receiver resolves all three mains and ignores the dispatch SHA as input', async t => {
  const root = fixture(t)
  const fetchImpl = fakeFetch({
    refs: {
      [REPOSITORIES.core]: CORE,
      [REPOSITORIES.ui]: UI,
      [REPOSITORIES.ecosystem]: ECO,
    },
  })
  const snapshot = await resolveSnapshot({
    root,
    fetchImpl,
    sourceRepo: REPOSITORIES.core,
    sourceSha: '1'.repeat(40),
  })

  assert.equal(snapshot.schema, SCHEMA)
  assert.equal(snapshot.sources.core.commit, CORE)
  assert.equal(snapshot.sources.ui.commit, UI)
  assert.equal(snapshot.sources.ecosystem.commit, ECO)
  assert.equal(snapshot.request.commit, '1'.repeat(40))
  assert.equal(snapshot.workflow.stale, false)
  assert.equal(fetchImpl.urls.filter(url => url.includes('/git/ref/heads/main')).length, 3)
})

test('an unknown source repository is refused', async t => {
  const root = fixture(t)
  await assert.rejects(
    () =>
      resolveSnapshot({
        root,
        fetchImpl: fakeFetch(),
        sourceRepo: 'attacker/repo',
      }),
    /source_repo must be one of/,
  )
})

test('a short source SHA is refused', async t => {
  const root = fixture(t)
  await assert.rejects(
    () =>
      resolveSnapshot({
        root,
        fetchImpl: fakeFetch(),
        sourceRepo: REPOSITORIES.ui,
        sourceSha: 'abc123',
      }),
    /source_sha must be a full/,
  )
})

test('a target ecosystem workflow that differs from the loaded one is stale', async t => {
  const root = fixture(t)
  const snapshot = await resolveSnapshot({
    root,
    fetchImpl: fakeFetch({
      workflow: 'name: newer deployment definition\n',
      refs: {
        [REPOSITORIES.core]: CORE,
        [REPOSITORIES.ui]: UI,
        [REPOSITORIES.ecosystem]: ECO,
      },
    }),
  })
  assert.equal(snapshot.workflow.stale, true)
  assert.notEqual(snapshot.workflow.currentSha256, snapshot.workflow.targetSha256)
  assert.equal(
    readFileSync(join(root, '.github/workflows/demo-deploy.yml'), 'utf8'),
    'name: Demo deploy\n',
  )
})
