/**
 * The data-compatibility dimension, tested against the ways it used to lie.
 *
 * ## What each case is
 *
 * The brief for this dimension names six situations a release gate has to tell
 * apart:
 *
 *   * only Admin passed                  → not a pass
 *   * the AI unit never ran              → not a pass
 *   * the AI unit's data was lost        → a failure, not an absence
 *   * the Playground only swapped images → not a pass
 *   * all three genuinely passed         → a pass
 *   * a report from an older candidate   → not a pass
 *
 * Plus the two shapes of the old defect: one image compared with itself, and a
 * newest-passing report from a different tree being offered as this
 * candidate's evidence.
 *
 * These are unit tests over `buildCandidate` with a synthetic repository, not
 * container runs. What they check is the reader's logic — which is where the
 * defect was: the dimension was `backwardReads.length > 0`, so one unit
 * succeeding satisfied the whole thing.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import { buildCandidate } from '../release/release-candidate.mjs'

const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const COMMIT = 'a'.repeat(40)
const OTHER_COMMIT = 'b'.repeat(40)

/**
 * A repository root with the contract, and whatever rehearsal reports a case
 * needs.
 *
 * The contract is written rather than copied so the three unit names are fixed
 * by the test, not by today's `products.json`.
 */
function syntheticRoot(reports = []) {
  const root = mkdtempSync(join(tmpdir(), 'zeus-datacompat-'))
  roots.push(root)

  mkdirSync(join(root, 'infra', 'contracts'), { recursive: true })
  writeFileSync(
    join(root, 'infra', 'contracts', 'products.json'),
    JSON.stringify({
      products: [
        { productId: 'admin', persistence: { kind: 'server-database' } },
        { productId: 'ai-workbench', persistence: { kind: 'browser-storage' } },
        { productId: 'ai-host', persistence: { kind: 'server-database' } },
        { productId: 'playground', persistence: { kind: 'browser-storage' } },
      ],
      deploymentUnits: {
        admin: { products: ['admin'] },
        ai: { products: ['ai-workbench', 'ai-host'] },
        playground: { products: ['playground'] },
      },
    }),
  )
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  mkdirSync(join(root, 'temp', 'rehearsal'), { recursive: true })

  for (const [index, report] of reports.entries()) {
    writeFileSync(join(root, 'temp', 'rehearsal', `report-${index}.json`), JSON.stringify(report))
  }

  return root
}

const adminSteps = backward => [
  { name: 'the baseline is at one version', ok: true },
  { name: 'the baseline reads the row the candidate modified', ok: backward },
  { name: 'the baseline starts again on the upgraded database', ok: true },
]

const adminReport = ({ backward = true, commit = COMMIT } = {}) => ({
  schema: 'zeus.ecosystem.cross-version-rehearsal/v1',
  unit: 'admin',
  sourceCommit: commit,
  passed: true,
  baseline: { imageId: 'sha256:admin-baseline' },
  candidate: { imageId: 'sha256:admin-candidate' },
  upgrade: { matched: true, createdUnderCandidateId: 'candidate-1' },
  steps: adminSteps(backward),
})

const aiSteps = ({ backward = true } = {}) => [
  { name: 'a conversation is written through the workbench proxy', ok: true },
  { name: 'the candidate reads the conversation the baseline wrote', ok: true },
  { name: 'the candidate appends to the existing conversation', ok: true },
  { name: 'the candidate creates a new conversation', ok: true },
  { name: 'the baseline reads the conversation the candidate appended to', ok: backward },
  { name: 'the baseline reads the conversation the candidate created', ok: backward },
]

const aiReport = ({ backward = true, commit = COMMIT } = {}) => ({
  schema: 'zeus.ecosystem.ai-rehearsal/v1',
  unit: 'ai',
  sourceCommit: commit,
  passed: true,
  baseline: {
    imageIds: ['sha256:ai-host-baseline', 'sha256:ai-workbench-baseline'],
    written: { conversation: 'rehearsal-a', bytes: 1386 },
  },
  candidate: { imageIds: ['sha256:ai-host-candidate', 'sha256:ai-workbench-candidate'] },
  steps: aiSteps({ backward }),
})

const playgroundReport = ({ commit = COMMIT, rollbackRead = true } = {}) => ({
  schema: 'zeus.playground-upgrade-rehearsal/v2',
  sourceCommit: commit,
  passed: true,
  baseline: { imageIds: ['sha256:playground-baseline'] },
  candidate: { imageIds: ['sha256:playground-candidate'] },
  steps: [
    { name: 'the baseline persisted its project to IndexedDB', ok: true },
    { name: 'the candidate reads the same project bytes the baseline wrote', ok: true },
    { name: 'the project content survived the round trip byte for byte', ok: true },
    { name: 'the rollback target reads the file the candidate edited', ok: rollbackRead },
    { name: 'the rollback target reads the file the candidate added', ok: rollbackRead },
  ],
})

function dataCompatibilityOf(root, commit = COMMIT) {
  const candidate = buildCandidate(root, { commit, offline: true, unitTestsPassed: true })
  return {
    dimension: candidate.dimensions.find(entry => entry.name === 'data-compatibility'),
    units: candidate.dataCompatibility,
  }
}

test('only Admin passing is not a full-stack data compatibility pass', () => {
  /*
   * The defect in one assertion: the old rule was `backwardReads.length > 0`,
   * and Admin alone satisfied it. A production transaction reconciles all
   * three units, so a rollback that cannot serve the AI unit's conversations is
   * a data-loss event for a deployment the gate called PASS.
   */
  const root = syntheticRoot([adminReport()])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'INCOMPLETE')
  assert.equal(units.find(entry => entry.unit === 'admin').backward, 'PASS')
  assert.equal(units.find(entry => entry.unit === 'ai').forward, 'NOT_RUN')
  assert.equal(units.find(entry => entry.unit === 'playground').forward, 'NOT_RUN')
})

test('the AI unit never running keeps the dimension INCOMPLETE', () => {
  const root = syntheticRoot([adminReport(), playgroundReport()])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'INCOMPLETE')
  assert.match(dimension.detail, /ai .*no passing rehearsal/)
  assert.equal(units.find(entry => entry.unit === 'ai').backward, 'NOT_RUN')
})

test('the AI unit losing its data is a FAIL, not an absence', () => {
  /*
   * The two mean different things and send an operator in different
   * directions: one is "run the missing rehearsal", the other is "the rollback
   * drops conversations". Collapsing them into INCOMPLETE would hide a loss.
   */
  const root = syntheticRoot([adminReport(), aiReport({ backward: false }), playgroundReport()])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'FAIL')
  assert.equal(units.find(entry => entry.unit === 'ai').backward, 'FAIL')
})

test('a Playground that only swapped images does not count', () => {
  /*
   * Same image set on both sides is the fake the project forbids by name. It
   * passes every step and proves nothing, so `real` is false and the unit is
   * NOT_RUN — not PASS.
   */
  const sameImage = {
    ...playgroundReport(),
    baseline: { imageIds: ['sha256:one'] },
    candidate: { imageIds: ['sha256:one'] },
  }
  const root = syntheticRoot([adminReport(), aiReport(), sameImage])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'INCOMPLETE')
  assert.equal(units.find(entry => entry.unit === 'playground').forward, 'NOT_RUN')
})

test('all three units passing is a PASS', () => {
  const root = syntheticRoot([adminReport(), aiReport(), playgroundReport()])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'PASS', dimension.detail)
  for (const unit of ['admin', 'ai', 'playground']) {
    const entry = units.find(candidate => candidate.unit === unit)
    assert.equal(entry.forward, 'PASS', unit)
    assert.equal(entry.candidateWrite, 'PASS', unit)
    assert.equal(entry.backward, 'PASS', unit)
  }
})

test('a report from an older candidate is not this candidate\'s evidence', () => {
  /*
   * The rehearsal ran, passed, and describes a different tree. Offering it here
   * is the "newest passing report" defect: a green gate whose evidence is about
   * something else.
   */
  const root = syntheticRoot([
    adminReport({ commit: OTHER_COMMIT }),
    aiReport({ commit: OTHER_COMMIT }),
    playgroundReport({ commit: OTHER_COMMIT }),
  ])
  const { dimension } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'INCOMPLETE')
  assert.match(dimension.detail, /no passing rehearsal/)
})

test('one image compared with itself is refused even when every step is green', () => {
  const root = syntheticRoot([
    adminReport(),
    aiReport(),
    {
      ...playgroundReport(),
      baseline: { imageIds: ['sha256:shared'] },
      candidate: { imageIds: ['sha256:shared'] },
    },
  ])
  const { units } = dataCompatibilityOf(root)

  assert.equal(units.find(entry => entry.unit === 'playground').forward, 'NOT_RUN')
})

test('each unit declares the persistence kinds its products name', () => {
  /*
   * A gate that demanded a SQLite row of the Playground could never pass, and
   * one that accepted "some state" for every unit would accept a database for a
   * product that has none. The AI unit is the case that matters: two products,
   * one of each kind.
   */
  const root = syntheticRoot([adminReport(), aiReport(), playgroundReport()])
  const { units } = dataCompatibilityOf(root)

  assert.deepEqual(units.find(entry => entry.unit === 'admin').persistenceKinds, ['server-database'])
  assert.deepEqual(units.find(entry => entry.unit === 'ai').persistenceKinds, ['browser-storage', 'server-database'])
  assert.deepEqual(units.find(entry => entry.unit === 'playground').persistenceKinds, ['browser-storage'])
})

test('a report that predates the backward check reports NOT_RUN, not PASS', () => {
  /*
   * The AI rehearsal's older reports have no "the baseline reads the
   * conversation the candidate appended to" step. Reading their absence as a
   * pass is the UNVERIFIED-passes-strict-gates defect; reading it as a failure
   * would misreport a run that never claimed the thing.
   */
  const root = syntheticRoot([
    adminReport(),
    { ...aiReport(), steps: aiSteps().slice(0, 4) },
    playgroundReport(),
  ])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(units.find(entry => entry.unit === 'ai').backward, 'NOT_RUN')
  assert.equal(dimension.verdict, 'INCOMPLETE')
})

test('no rehearsal at all is INCOMPLETE, never READY', () => {
  const root = syntheticRoot([])
  const { dimension, units } = dataCompatibilityOf(root)

  assert.equal(dimension.verdict, 'INCOMPLETE')
  assert.equal(units.length, 3)
  assert.ok(units.every(entry => entry.forward === 'NOT_RUN'))
})
