import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createBuildInfo, readCandidateContract } from '../release/build-info.mjs'

const CORE = 'a'.repeat(40)
const UI = 'b'.repeat(40)
const APP = 'c'.repeat(40)
const CANDIDATE = `sha256:${'d'.repeat(64)}`
const LOCK = 'e'.repeat(64)

function fixture(t, product, candidateOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zeus-build-info-candidate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'infra/contracts'), { recursive: true })
  writeFileSync(
    join(root, 'infra/contracts/products.json'),
    JSON.stringify({
      products: [
        {
          productId: product,
          appPath: `apps/${product}`,
          staticArtifact: true,
        },
      ],
    }),
  )
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeFileSync(
    join(root, 'infra/contracts/demo-candidate.json'),
    JSON.stringify({
      schema: 'zeus.ecosystem.demo-app-candidate/v1',
      source: 'candidate',
      unit: product === 'ai-workbench' ? 'ai' : product,
      candidateId: CANDIDATE,
      ecosystem: { repository: 'baicie/zeus-ecosystem', commit: APP },
      core: {
        repository: 'baicie/zeus',
        commit: CORE,
        version: '0.2.0-rc.9',
        manifestSha256: `sha256:${'f'.repeat(64)}`,
      },
      ui:
        product === 'playground'
          ? null
          : {
              repository: 'baicie/zeus-ui',
              commit: UI,
              version: '0.2.0-rc.8',
              manifestSha256: `sha256:${'1'.repeat(64)}`,
            },
      lockfileSha256: LOCK,
      packages: [],
      ...candidateOverrides,
    }),
  )
  return root
}

test('candidate build-info comes from the candidate contract, not the published pair', t => {
  const root = fixture(t, 'admin')
  const previous = process.env.ZEUS_APP_COMMIT
  process.env.ZEUS_APP_COMMIT = APP
  t.after(() => {
    if (previous === undefined) delete process.env.ZEUS_APP_COMMIT
    else process.env.ZEUS_APP_COMMIT = previous
  })

  const info = createBuildInfo({ root, product: 'admin' })
  assert.equal(info.sourceMode, 'candidate')
  assert.equal(info.candidateId, CANDIDATE)
  assert.equal(info.core.commit, CORE)
  assert.equal(info.ui.commit, UI)
  assert.equal(info.core.version, '0.2.0-rc.9')
  assert.equal(info.ui.version, '0.2.0-rc.8')
  assert.equal(info.lockfileSha256, LOCK)
  assert.equal(info.synthetic, undefined)
})

test('Playground candidate build-info records no UI source', t => {
  const root = fixture(t, 'playground')
  const previous = process.env.ZEUS_APP_COMMIT
  process.env.ZEUS_APP_COMMIT = APP
  t.after(() => {
    if (previous === undefined) delete process.env.ZEUS_APP_COMMIT
    else process.env.ZEUS_APP_COMMIT = previous
  })

  const info = createBuildInfo({ root, product: 'playground' })
  assert.equal(info.ui, null)
  assert.equal(info.uiCommit, null)
  assert.equal(info.core.commit, CORE)
})

test('a candidate record for another ecosystem commit is refused', t => {
  const root = fixture(t, 'admin', {
    ecosystem: { repository: 'baicie/zeus-ecosystem', commit: '9'.repeat(40) },
  })
  const previous = process.env.ZEUS_APP_COMMIT
  process.env.ZEUS_APP_COMMIT = APP
  t.after(() => {
    if (previous === undefined) delete process.env.ZEUS_APP_COMMIT
    else process.env.ZEUS_APP_COMMIT = previous
  })

  assert.throws(() => createBuildInfo({ root, product: 'admin' }), /this build names/)
})

test('a malformed candidate contract fails closed instead of reading the pair', t => {
  const root = fixture(t, 'admin', { candidateId: 'candidate' })
  assert.throws(() => readCandidateContract(root), /no candidateId/)
})
