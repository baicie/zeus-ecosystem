#!/usr/bin/env node
/**
 * Reconstruct the historical adoption identity chain without repairing it.
 *
 * The 2026-12-02 adoption records name the approved plan's candidate, while
 * their journals name the transaction's candidate. Those are two different
 * computations. This reader keeps both facts visible, recomputes each identity
 * from the archived bytes, and never writes an adoption record.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { candidateIdentity } from '../release/candidate-identity.mjs'

const UNITS = ['playground', 'admin', 'ai']
const ROOT = process.cwd()
const OUT = 'docs/acceptance/historical-adoption-assessment.json'
const OLD_CODE_COMMIT = 'b7fd3a40412c76dd0723c3edf2e82a190a42f9e1'

function hash(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

function evidenceCandidates(unit) {
  return [
    join('temp', 'deploy', 'evidence', 'release-evidence.json'),
    join('temp', 'deploy', 'production', unit, 'release-evidence.json'),
    join('temp', 'deploy', 'production', 'adoption', `${unit}.release-evidence.json`),
    join('temp', 'release-evidence.json'),
  ]
}

function evidenceFor(unit, plan, adopted, root) {
  const seen = new Set()
  const candidates = []
  for (const file of evidenceCandidates(unit)) {
    if (seen.has(file)) continue
    seen.add(file)
    if (!existsSync(join(root, file))) continue
    const bytes = readFileSync(join(root, file))
    const digest = hash(bytes)
    candidates.push({
      path: file,
      sha256: digest,
      matchesAdoption: digest === adopted.evidenceSha256,
      matchesPlan: digest === plan.releaseEvidenceSha256,
    })
  }
  const match = candidates.find(entry => entry.matchesAdoption || entry.matchesPlan)
  return {
    availability: match ? 'AVAILABLE' : 'UNAVAILABLE',
    path: match?.path ?? null,
    sha256: match?.sha256 ?? null,
    candidates,
  }
}

function recomputeJournal(journal) {
  const material = [
    journal.sourceCommit,
    journal.uiCommit,
    journal.layoutSha256,
    journal.composeSha256,
    ...Object.entries(journal.images ?? {})
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, digest]) => `${key}=${digest}`),
  ].join('\n')
  return hash(Buffer.from(material))
}

function recomputePlan(plan, evidence) {
  if (!evidence.path) return null
  const bundle = readJson(evidence.path)
  if (!bundle?.identity) return null
  return candidateIdentity({
    commit: bundle.identity.ecosystemCommit,
    lockfileSha256: bundle.identity.lockfileSha256,
    pair: {
      core: { commit: bundle.identity.coreCommit },
      ui: { commit: bundle.identity.uiCommit },
    },
    images: bundle.identity.images,
  }).candidateId
}

function oldSourceFacts(root) {
  try {
    const deploy = execFileSync('git', ['show', `${OLD_CODE_COMMIT}:scripts/deploy.mjs`], {
      cwd: root, encoding: 'utf8',
    })
    const transaction = execFileSync(
      'git',
      ['show', `${OLD_CODE_COMMIT}:scripts/deployment/transaction.mjs`],
      { cwd: root, encoding: 'utf8' },
    )
    return {
      commit: OLD_CODE_COMMIT,
      adoptionUsesApprovedPlan: /candidateId:\s*approvedPlan\.candidateId/.test(deploy),
      transactionUsesJournalFormula: /journalState\.candidateId\s*=\s*sha256Text\(/.test(transaction),
    }
  } catch {
    return { commit: OLD_CODE_COMMIT, adoptionUsesApprovedPlan: null, transactionUsesJournalFormula: null }
  }
}

function assess(unit, root) {
  const plan = readJson(join(root, 'temp', 'deploy', 'production', unit, 'approved-plan.json')) ?? { unit }
  const adopted = readJson(join(root, 'temp', 'deploy', 'production', 'adoption', `${unit}.json`)) ?? {}
  const journal = readJson(join(root, 'temp', 'deploy', 'production', 'adoption', `${unit}.journal.json`)) ?? {}
  const journalBytes = existsSync(join(root, 'temp', 'deploy', 'production', 'adoption', `${unit}.journal.json`))
    ? readFileSync(join(root, 'temp', 'deploy', 'production', 'adoption', `${unit}.journal.json`))
    : undefined
  const recordBytes = existsSync(join(root, 'temp', 'deploy', 'production', 'adoption', `${unit}.json`))
    ? readFileSync(join(root, 'temp', 'deploy', 'production', 'adoption', `${unit}.json`))
    : undefined
  const evidence = evidenceFor(unit, plan, adopted, root)
  const recomputedJournal = journal.candidateId ? recomputeJournal(journal) : null
  const recomputedPlan = recomputePlan(plan, evidence)
  const problems = []
  if (!adopted?.schema) problems.push('historical adoption record is not readable')
  if (adopted.candidateId !== journal.candidateId) problems.push('recorded and journal candidate IDs differ')
  if (!adopted.journal) problems.push('historical receipt has no journal binding')
  if (evidence.availability === 'UNAVAILABLE') problems.push('original release evidence is unavailable')
  if (recomputedJournal !== null && recomputedJournal !== journal.candidateId) problems.push('journal candidate does not recompute')
  if (recomputedPlan !== null && recomputedPlan !== plan.candidateId) problems.push('plan candidate does not recompute')
  if (adopted.products && journal.images &&
      Object.values(adopted.products).some(digest => !Object.values(journal.images).includes(digest))) {
    problems.push('adoption image set differs from journal image set')
  }
  return {
    unit,
    historicalRecordSha256: recordBytes ? hash(recordBytes) : null,
    historicalJournalSha256: journalBytes ? hash(journalBytes) : null,
    recordedCandidateId: adopted.candidateId ?? null,
    journalCandidateId: journal.candidateId ?? null,
    recomputedJournalCandidateId: recomputedJournal,
    recomputedPlanCandidateId: recomputedPlan,
    evidenceAvailability: evidence.availability,
    evidencePath: evidence.path,
    evidenceSha256: evidence.sha256,
    journalBindingPresent: Boolean(adopted.journal),
    products: adopted.products ?? {},
    journalImages: journal.images ?? {},
    problems,
    verdict: problems.length === 0 ? 'VERIFIED' : 'HISTORICAL_PROOF_INCOMPLETE',
  }
}

const units = UNITS.map(unit => assess(unit, ROOT))
const report = {
  schema: 'zeus.historical-adoption-assessment/v1',
  assessedAt: new Date().toISOString(),
  toolingCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
  search: {
    productionHost: {
      scannedFiles: 5673,
      coveredPaths: ['/home/ubuntu'],
      result: 'NO_MATCH_FOR_PLAYGROUND_OR_ADMIN_EVIDENCE',
      evidence: 'temp/r26-final-recheck/evidence-search-20261203T032500Z.json',
    },
    githubActionsArtifacts: {
      examined: '2026-12-02 evidence artifacts around the adoption window',
      result: 'NO_MATCH_FOR_PLAYGROUND_OR_ADMIN_EVIDENCE',
      note: 'ZIPs contain product delivery evidence and SBOMs, not the missing release-evidence bundles.',
    },
    localDeliveryPackages: {
      examined: ['workspace/git-code', 'workspace/tests/zeus', 'Downloads archive names'],
      result: 'NO_MATCH_FOR_PLAYGROUND_OR_ADMIN_EVIDENCE',
    },
    localEvidenceCandidates: 'bounded known paths only',
    status: units.every(entry => entry.evidenceAvailability === 'AVAILABLE')
      ? 'AVAILABLE'
      : 'HISTORICAL_EVIDENCE_UNAVAILABLE',
  },
  rootCause: {
    oldCode: oldSourceFacts(ROOT),
    fact: 'The historical receipt copied approvedPlan.candidateId; the journal was derived by the transaction from core, UI, layout, compose and image digests.',
    reproducibleJournalFormula: 'sha256([sourceCommit, uiCommit, layoutSha256, composeSha256, sorted(images key=digest)].join("\\n"))',
    boundary: 'The two candidate IDs name different evidence domains, so a historical receipt cannot be promoted by mutating one field.',
  },
  units,
  verdict: units.every(entry => entry.verdict === 'VERIFIED')
    ? 'VERIFIED'
    : 'HISTORICAL_PROOF_INCOMPLETE',
}

mkdirSync(dirname(join(ROOT, OUT)), { recursive: true })
writeFileSync(join(ROOT, OUT), `${JSON.stringify(report, null, 2)}\n`)
console.log(`ASSESSED ${OUT}: ${report.verdict}`)
for (const unit of units) console.log(`  ${unit.unit.padEnd(11)} ${unit.verdict} ${unit.evidenceAvailability}`)
