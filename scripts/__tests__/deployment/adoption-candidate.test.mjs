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
 * The report carries the journal's value, and the adoption prefers it. The plan
 * value stays as the fallback for callers that have no transaction report.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'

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

  it('the adoption prefers the report over the plan', () => {
    assert.match(
      deploy,
      /candidateId: report\.candidateId \?\? approvedPlan\.candidateId/,
      'the adoption must prefer the candidate the transaction ran',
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
