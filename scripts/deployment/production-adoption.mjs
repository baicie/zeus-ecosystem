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
import { join } from 'node:path'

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
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(temporary, file)
  return file
}

export function readAdoption({ root, unit }) {
  const file = join(root, 'temp', 'deploy', 'production', unit, 'adopted.json')
  if (!existsSync(file)) return undefined
  try {
    const record = JSON.parse(readFileSync(file, 'utf8'))
    return record?.schema === ADOPTION_SCHEMA ? record : undefined
  } catch {
    return undefined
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
