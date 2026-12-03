/**
 * The adoption record has to name the candidate the transaction ran.
 *
 * ## The defect this covers
 *
 * Two values are called "candidate" and they are computed differently:
 *
 *   journal        core + ui + layout + compose + images, derived inside the
 *                  transaction from what the run resolved
 *   approved plan  `candidateIdentity` over the release pair, the lockfile and
 *                  the images, computed before the transaction starts
 *
 * They are different numbers by construction. The adoption record — the file
 * `production-authorization` reads to answer "is production running this
 * candidate" — took the plan's. Every `adopted.json` written that way named a
 * candidate no journal had ever recorded, so nothing could match a record to
 * the transaction that produced it.
 *
 * Measured on the three production units on 2026-12-02: journal `87fc8d39…`,
 * adopted `18103685…` for the same Admin deployment.
 *
 * ## What is asserted
 *
 * The receipt names the committed journal and retains the exact approved evidence.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { advanceJournal, createJournal, readJournal, sha256Text, sha256FileOrUndefined, transactionDirectory } from '../../deployment/journal.mjs'
import { adoptionProofProblem, committedAdoptionRecord, readAdoption, restoreCommittedAdoption, transactionProofFiles, unitAdoptionProof } from '../../deployment/production-adoption.mjs'

const root = process.cwd()
const transaction = fs.readFileSync(`${root}/scripts/deployment/transaction.mjs`, 'utf8')
const deploy = fs.readFileSync(`${root}/scripts/deploy.mjs`, 'utf8')

describe('the adoption names the candidate the transaction ran', () => {
  it('the transaction puts its candidate on the report', () => {
    /*
     * `deploy.mjs` runs `main()` at import, so the wiring is read as text. A
     * report without the field is what made the adoption reach for the plan's.
     */
    assert.match(
      transaction,
      /reportBase\.candidateId = journalState\.candidateId/,
      'the transaction report must carry the candidate it derived',
    )
  })

  it('the two candidates really are different computations', () => {
    /*
     * Guards the reasoning above: if the transaction ever adopted
     * `candidateIdentity`, the preference would be cosmetic and this test
     * should be revisited rather than kept as folklore.
     */
    assert.match(transaction, /journalState\.candidateId = sha256Text\(/)
    assert.match(deploy, /candidateIdentity\(\{/)
  })
})

function committedFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zeus-adoption-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const image = sha256Text('manifest')
  const bytes = Buffer.from('{ "verdict" : "PASS" }\r\n')
  const inputs = {
    stateDir, deployId: 'original', mode: 'online', deploymentUnit: 'ai', projectName: 'zeus-ai',
    coreCommit: 'a'.repeat(40), uiCommit: 'b'.repeat(40),
    candidateId: sha256Text('unit candidate'), images: { workbench: image },
    scope: { products: ['ai-workbench'], manifestProducts: ['ai-workbench'], serviceToKey: { 'ai-workbench': 'workbench' } },
    releaseEvidence: { bytes, sha256: sha256Text(bytes) },
  }
  createJournal(inputs)
  const files = transactionProofFiles({ file: path.join(transactionDirectory(stateDir, inputs.deployId), 'journal.json') })
  fs.writeFileSync(files.acceptanceFile, JSON.stringify({
    schema: 'zeus.deployment-acceptance/v1', mode: 'online', decision: 'ONLINE_ACCEPTED',
    coreCommit: inputs.coreCommit, uiCommit: inputs.uiCommit,
    products: [{ product: 'ai-workbench', status: 'ONLINE_PASS', imageDigest: image }],
  }))
  const acceptanceSha256 = sha256FileOrUndefined(files.acceptanceFile)
  const observed = { serviceId: 'ai-workbench', containerId: 'f'.repeat(64), startedAt: '2026-12-02T09:00:00Z',
    composeProject: inputs.projectName, imageId: sha256Text('config') }
  const adoption = {
    schema: 'zeus.ecosystem.production-adoption/v1', unit: 'ai', composeProject: inputs.projectName,
    products: { 'ai-workbench': image }, configDigests: { 'ai-workbench': observed.imageId },
    candidateId: inputs.candidateId, evidenceSha256: inputs.releaseEvidence.sha256,
    acceptance: { decision: 'ONLINE_ACCEPTED', sha256: acceptanceSha256 }, observed: { containers: [observed] },
  }
  advanceJournal(stateDir, inputs.deployId, 'COMMITTED', { acceptanceSha256, adoption })
  const journal = { ...readJournal(stateDir, inputs.deployId), file: files.journalFile }
  const record = committedAdoptionRecord(journal)
  const containers = [{ ...observed, configDigest: observed.imageId, wasRunning: true, health: 'healthy' }]
  return { root, stateDir, inputs, containers, proof: { unit: 'ai', record, journal, ...files } }
}

describe('transaction evidence retention', () => {
  it('retains the originally approved bytes after the next release and refuses overwrite', t => {
    const { inputs, proof } = committedFixture(t)
    const later = Buffer.from('{"verdict":"PASS"}')
    createJournal({ ...inputs, deployId: 'next', releaseEvidence: { bytes: later, sha256: sha256Text(later) } })
    assert.deepEqual(fs.readFileSync(proof.evidenceFile), inputs.releaseEvidence.bytes)
    assert.throws(() => createJournal({ ...inputs, releaseEvidence: { bytes: later, sha256: inputs.releaseEvidence.sha256 } }), /approved digest/)
    assert.throws(() => createJournal(inputs), { code: 'EEXIST' })
    assert.equal(adoptionProofProblem(proof), undefined)
    fs.writeFileSync(proof.evidenceFile, later)
    assert.match(adoptionProofProblem(proof), /release evidence/)
  })

  it('rejects a different acceptance file even if the receipt is edited to match it', t => {
    const { proof } = committedFixture(t)
    fs.writeFileSync(proof.acceptanceFile, '{"decision":"ONLINE_ACCEPTED"}')
    proof.record.acceptance.sha256 = sha256FileOrUndefined(proof.acceptanceFile)
    assert.match(adoptionProofProblem(proof), /online acceptance/)
  })

  it('only restores an immutable committed receipt when the same containers are still running', t => {
    const { root, containers, proof } = committedFixture(t)
    const args = { root, containers, unit: 'ai', journal: proof.journal }
    assert.throws(() => restoreCommittedAdoption({ ...args, containers: [] }), /current containers/)
    assert.throws(() => restoreCommittedAdoption({ ...args, current: { unit: 'other' } }), /unrelated adoption/)
    restoreCommittedAdoption(args)
    const current = readAdoption({ root, unit: 'ai' })
    assert.deepEqual(current, proof.record)
    restoreCommittedAdoption({ ...args, current })
    assert.throws(() => committedAdoptionRecord({ ...proof.journal, adoption: undefined }), /adoption record/)
    assert.match(adoptionProofProblem({ ...proof, record: { ...current, candidateId: sha256Text('plan') } }), /candidate differs/)
    assert.match(adoptionProofProblem({ ...proof, record: { ...current, journal: undefined } }), /journal binding/)
  })

  it('an unfinished switch invalidates an earlier receipt until recovery finishes', t => {
    const { root, stateDir, inputs, containers, proof } = committedFixture(t)
    restoreCommittedAdoption({ root, unit: 'ai', containers, journal: proof.journal })
    assert.equal(unitAdoptionProof(root, 'ai', stateDir).problem, undefined)
    createJournal({ ...inputs, deployId: 'local', deploymentUnit: 'full-stack', mode: 'local' })
    advanceJournal(stateDir, 'local', 'SWITCHING')
    assert.equal(unitAdoptionProof(root, 'ai', stateDir).problem, undefined)
    createJournal({ ...inputs, deployId: 'next' })
    advanceJournal(stateDir, 'next', 'SWITCHING')
    assert.match(unitAdoptionProof(root, 'ai', stateDir).problem, /unfinished transaction/)
    advanceJournal(stateDir, 'next', 'ROLLED_BACK')
    assert.equal(unitAdoptionProof(root, 'ai', stateDir).problem, undefined)
  })
})
