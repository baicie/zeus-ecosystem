/**
 * The record that a unit is running images this repository deployed.
 *
 * ## Why the deployment writes it and the candidate reads it
 *
 * `production-authorization` was the string `BLOCKED` with a sentence explaining
 * why. That was right while this repository had no production access, and it
 * becomes wrong the moment it does — silently, because a hardcoded verdict never
 * changes. The dimension that gates a release would be the one thing that cannot
 * reach a verdict.
 *
 * The replacement is a fact written by whatever actually touched production. A
 * candidate that could write its own authorization would be a candidate that
 * authorizes itself, which is why the reader in `release-candidate.mjs` looks for
 * this file rather than for a flag a caller can pass.
 *
 * ## What is in it
 *
 * The images that were deployed, by digest; the units and their compose projects;
 * when, and from which commit and evidence bundle. Everything a later reader
 * needs to answer "is production running this candidate, and can that be shown".
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { DEPLOYMENT_ACCEPTANCE_SCHEMA } from './acceptance.mjs'
import { JOURNAL_SCHEMA, isTerminalPhase, listJournals, sha256FileOrUndefined, writeJsonAtomic } from './journal.mjs'

export const ADOPTION_SCHEMA = 'zeus.ecosystem.production-adoption/v1'

function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

/**
 * Builds the record for one unit.
 *
 * `products` is `{ product: manifestDigest }` — the digests, not the tags. A tag
 * in this file would be a claim that can change without the file changing.
 */
export function adoptionRecord({
  unit,
  composeProject,
  products,
  candidateId,
  evidenceSha256,
  ecosystemCommit,
  configDigests = undefined,
  journal = undefined,
  acceptance = undefined,
  observed = undefined,
  deployedAt = new Date().toISOString(),
  mode = 'legacy-adoption',
  revertedTo = undefined,
}) {
  const problems = []

  if (typeof unit !== 'string' || unit === '') problems.push('unit is required')
  if (typeof composeProject !== 'string' || composeProject === '') problems.push('composeProject is required')

  const entries = Object.entries(products ?? {})
  if (entries.length === 0) problems.push('products must name at least one image')
  for (const [product, digest] of entries) {
    if (!/^sha256:[0-9a-f]{64}$/.test(String(digest))) {
      problems.push(`${product}: ${JSON.stringify(digest)} is not a manifest digest; a tag is not an adoption`)
    }
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(String(candidateId))) problems.push('candidateId must be sha256:<64 hex>')
  if (!/^sha256:[0-9a-f]{64}$/.test(String(evidenceSha256))) problems.push('evidenceSha256 must be sha256:<64 hex>')
  if (!/^[0-9a-f]{40}$/.test(String(ecosystemCommit))) problems.push('ecosystemCommit must be a full sha')
  for (const [product, digest] of Object.entries(configDigests ?? {})) {
    if (!/^sha256:[0-9a-f]{64}$/.test(String(digest))) {
      problems.push(`${product}: ${JSON.stringify(digest)} is not a config digest`)
    }
  }
  if (journal !== undefined) {
    if (typeof journal.deployId !== 'string' || journal.deployId === '') problems.push('journal.deployId is required')
    if (journal.phase !== 'COMMITTED') problems.push(`journal.phase must be COMMITTED, got ${JSON.stringify(journal.phase)}`)
    if (!/^sha256:[0-9a-f]{64}$/.test(String(journal.sha256))) problems.push('journal.sha256 must be sha256:<64 hex>')
  }
  if (acceptance !== undefined) {
    if (acceptance.decision !== 'ONLINE_ACCEPTED') {
      problems.push(`acceptance.decision must be ONLINE_ACCEPTED, got ${JSON.stringify(acceptance.decision)}`)
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(String(acceptance.sha256))) {
      problems.push('acceptance.sha256 must be sha256:<64 hex>')
    }
  }

  if (problems.length > 0) return { ok: false, problems }

  return {
    ok: true,
    record: {
      schema: ADOPTION_SCHEMA,
      unit,
      composeProject,
      mode,
      products: Object.fromEntries(entries.sort(([left], [right]) => (left < right ? -1 : 1))),
      candidateId,
      evidenceSha256,
      ecosystemCommit,
      ...(configDigests ? { configDigests: Object.fromEntries(Object.entries(configDigests).sort(([left], [right]) => (left < right ? -1 : 1))) } : {}),
      ...(journal ? { journal } : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(observed ? { observed } : {}),
      deployedAt,
      ...(revertedTo ? { revertedTo } : {}),
    },
  }
}

/**
 * Writes the record, atomically.
 *
 * A half-written adoption record is worse than none: it would be read as "this
 * unit is deployed" by a candidate aggregate that cannot tell the difference
 * between a truncated document and a complete one.
 */
export function writeAdoption({ root, record }) {
  const directory = join(root, 'temp', 'deploy', 'production', record.unit)
  mkdirSync(directory, { recursive: true })

  const file = join(directory, 'adopted.json')
  writeJsonAtomic(file, record)
  return file
}

export function readAdoption({ root, unit }) {
  const file = join(root, 'temp', 'deploy', 'production', unit, 'adopted.json')
  if (!existsSync(file)) return undefined
  const record = JSON.parse(readFileSync(file, 'utf8'))
  if (record?.schema !== ADOPTION_SCHEMA) throw new Error(`${unit}: invalid adoption record`)
  return record
}

/** Verify the receipt against the transaction's actual bytes before authorizing an upgrade. */
export function adoptionProofProblem({ unit, record, journal, journalFile, evidenceFile, acceptanceFile }) {
  if (record?.schema !== ADOPTION_SCHEMA || record.unit !== unit || record.reverted) return 'no valid adoption record'
  if (journal?.schema !== JOURNAL_SCHEMA || journal.deploymentUnit !== unit ||
      journal.mode !== 'online' || journal.phase !== 'COMMITTED') return 'missing matching COMMITTED journal'
  if (!/^sha256:[0-9a-f]{64}$/.test(journal.candidateId) || record.candidateId !== journal.candidateId) {
    return 'adopted candidate differs from the COMMITTED journal'
  }
  const digestMatches = (file, digest) => /^sha256:[0-9a-f]{64}$/.test(digest) && sha256FileOrUndefined(file) === digest
  if (record.journal?.deployId !== journal.deployId || record.journal?.phase !== journal.phase ||
      !digestMatches(journalFile, record.journal?.sha256)) return 'missing or mismatched journal binding'
  const products = journal.scope?.products
  if (!Array.isArray(products) || !products.length || products.length !== Object.keys(record.products ?? {}).length ||
      new Set(products).size !== products.length || record.observed?.containers?.length !== products.length ||
      !record.composeProject || record.composeProject !== journal.projectName || products.some(product => {
        const digest = journal.images?.[journal.scope.serviceToKey?.[product]]
        const observed = record.observed.containers.find(container => container.serviceId === product)
        return !/^sha256:[0-9a-f]{64}$/.test(digest) || digest !== record.products?.[product] ||
          !/^sha256:[0-9a-f]{64}$/.test(record.configDigests?.[product]) ||
          !/^[0-9a-f]{64}$/.test(observed?.containerId) || observed.composeProject !== journal.projectName ||
          ![digest, record.configDigests[product]].includes(observed.imageId)
      })) return 'unit project or images differ from the committed scope'
  if (record.evidenceSha256 !== journal.releaseEvidenceSha256 ||
      !digestMatches(evidenceFile, record.evidenceSha256)) return 'missing or mismatched release evidence'
  if (record.acceptance?.decision !== 'ONLINE_ACCEPTED' || record.acceptance.sha256 !== journal.acceptanceSha256 ||
      !digestMatches(acceptanceFile, record.acceptance.sha256)) return 'missing or mismatched online acceptance'
  try {
    const accepted = JSON.parse(readFileSync(acceptanceFile))
    const expected = journal.scope.manifestProducts
    if (accepted.schema !== DEPLOYMENT_ACCEPTANCE_SCHEMA || accepted.mode !== 'online' ||
        accepted.decision !== 'ONLINE_ACCEPTED' || accepted.coreCommit !== journal.sourceCommit ||
        accepted.uiCommit !== journal.uiCommit || !Array.isArray(expected) || !expected.length ||
        !Array.isArray(accepted.products) || accepted.products.length !== expected.length ||
        !expected.every(name => accepted.products.some(row => row.product === name && row.status === 'ONLINE_PASS' &&
          Object.values(record.products).includes(row.imageDigest)))) return 'acceptance does not cover the committed products'
  } catch { return 'unreadable online acceptance' }
  const { journal: binding, ...facts } = record
  if (!isDeepStrictEqual(journal.adoption, facts)) return 'receipt differs from the observations frozen at commit'
  return undefined
}

export function transactionProofFiles(journal) {
  if (!journal?.file) return {}
  const directory = dirname(journal.file)
  return { journalFile: journal.file, evidenceFile: join(directory, 'release-evidence.json'), acceptanceFile: join(directory, 'acceptance.json') }
}

/** A missing receipt is recoverable only when the original commit froze its exact contents. */
export function committedAdoptionRecord(journal) {
  const files = transactionProofFiles(journal)
  const record = {
    ...journal.adoption,
    journal: { deployId: journal.deployId, phase: journal.phase, sha256: sha256FileOrUndefined(files.journalFile) },
  }
  const problem = adoptionProofProblem({ unit: journal.deploymentUnit, journal, record, ...files })
  if (problem) throw new Error(`${journal.deploymentUnit}: ${problem}`)
  return record
}

export function runningMatchesReceipt(record, containers) {
  const observedContainers = record.observed?.containers
  return Array.isArray(observedContainers) && observedContainers.length > 0 &&
      containers.length === observedContainers.length && observedContainers.every(observed => containers.some(actual =>
        actual.serviceId === observed.serviceId && actual.containerId === observed.containerId &&
        actual.composeProject === observed.composeProject && actual.configDigest === observed.imageId &&
        actual.startedAt === observed.startedAt && actual.wasRunning && actual.health === 'healthy'))
}

export function restoreCommittedAdoption({ root, unit, journal, containers, current }) {
  const record = committedAdoptionRecord(journal)
  if (record.unit !== unit || !runningMatchesReceipt(record, containers)) {
    throw new Error(`${unit}: current containers differ from the committed observation`)
  }
  if (isDeepStrictEqual(current, record)) return
  if (current && sha256(JSON.stringify(current)) !== record.supersedesRecordSha256) {
    throw new Error(`${unit}: refusing to replace an unrelated adoption record`)
  }
  writeAdoption({ root, record })
  console.log(`  restored receipt: ${unit} from COMMITTED ${journal.deployId}`)
}

/** Read the host's record or the corresponding local, read-only audit copies. */
export function unitAdoptionProof(root, unit, stateDir = join(homedir(), '.zeus', 'deploy-state')) {
  const prefix = join(root, 'temp/deploy/production/adoption', unit)
  const archived = file => existsSync(file) ? JSON.parse(readFileSync(file)) : undefined
  try {
    const live = readAdoption({ root, unit })
    const record = live ?? archived(`${prefix}.json`)
    if (!record) return { unit, problem: 'missing adoption record' }
    let proof
    const journals = listJournals(stateDir).filter(entry => entry.mode === 'online' &&
      [unit, 'full-stack'].includes(entry.deploymentUnit))
    if (journals.length) {
      const unfinished = journals.find(entry => !isTerminalPhase(entry.phase))
      if (unfinished) return { unit, record, problem: `unfinished transaction ${unfinished.deployId} (${unfinished.phase})` }
      const journal = journals.find(entry => entry.phase === 'COMMITTED' && entry.deploymentUnit === unit)
      proof = { journal, ...transactionProofFiles(journal) }
    } else {
      proof = {
        journal: archived(`${prefix}.journal.json`), journalFile: `${prefix}.journal.json`,
        evidenceFile: `${prefix}.release-evidence.json`, acceptanceFile: `${prefix}.acceptance.json`,
      }
    }
    return { unit, record, problem: adoptionProofProblem({ unit, record, ...proof }) }
  } catch {
    return { unit, problem: 'unreadable adoption evidence' }
  }
}

/**
 * Records a rollback: the unit is back on the images it ran before.
 *
 * Kept as a separate write rather than deleting the adoption, because "this
 * unit was adopted and then reverted" is a different history from "this unit
 * was never touched", and the next reader needs to tell them apart.
 */
export function writeRevert({ root, unit, composeProject, revertedTo, reason }) {
  const directory = join(root, 'temp', 'deploy', 'production', unit)
  mkdirSync(directory, { recursive: true })

  const record = {
    schema: ADOPTION_SCHEMA,
    unit,
    composeProject,
    mode: 'legacy-adoption',
    products: revertedTo,
    revertedAt: new Date().toISOString(),
    reason,
    /* A revert is not an adoption: the images are the ones production already ran. */
    reverted: true,
  }

  const file = join(directory, 'adopted.json')
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(temporary, file)
  return file
}

/** A digest over the record's identity fields, for a journal that wants to bind it. */
export function adoptionDigest(record) {
  return sha256(
    [
      record.unit,
      record.composeProject,
      record.candidateId,
      record.ecosystemCommit,
      ...Object.entries(record.products).map(([product, digest]) => `${product}=${digest}`),
    ].join('\n'),
  )
}
