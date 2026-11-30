/**
 * The design approval, read the way a release reads it.
 *
 * ## What these cases are
 *
 * The brief names the states an approval gate must tell apart: valid, missing,
 * malformed, stale (another candidate), stale (other report bytes), and a
 * product explicitly refused. Plus the one this repository actually shipped a
 * defect for: a *valid* three-product approval that came back `UNKNOWN` because
 * the reader looked for a `verdict` field the schema does not have.
 *
 * Each case builds a real directory with a real approval file, so the check is
 * the one the evidence step performs rather than a paraphrase of it.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'

import { checkReport } from '../deployment/release-evidence.mjs'
import { APPROVAL_FILE, APPROVAL_SCHEMA, APPROVAL_PRODUCTS } from '../release/design-approval.mjs'

const SHOTS = ['admin', 'ai-workbench', 'playground']

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * A repository root with a visual report and, optionally, an approval.
 *
 * The report is written before the approval so the approval's
 * `visualReportSha256` can name the bytes it claims to have been made against.
 */
function rootWith({ approval, reportBody = '<html>review</html>' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zeus-approval-'))
  roots.push(root)

  mkdirSync(join(root, 'temp', 'visual-review'), { recursive: true })
  const reportFile = join(root, 'temp', 'visual-review', 'index.html')
  writeFileSync(reportFile, reportBody)

  if (approval !== undefined) {
    writeFileSync(join(root, APPROVAL_FILE), JSON.stringify(approval))
  }

  return {
    root,
    reportSha256: `sha256:${createHash('sha256').update(reportBody).digest('hex')}`,
  }
}

const CANDIDATE = `sha256:${'c'.repeat(64)}`

function approvalFor({ candidateId = CANDIDATE, visualReportSha256, products } = {}) {
  return {
    schema: APPROVAL_SCHEMA,
    candidateId,
    visualReportSha256,
    approvedBy: 'maintainer',
    approvedAt: '2026-11-30T00:00:00.000Z',
    decisionReference: 'https://github.com/baicie/zeus-ecosystem/pull/23#issuecomment-1',
    products:
      products ??
      SHOTS.map(productId => ({ productId, decision: 'APPROVED', acceptedDifferences: [] })),
  }
}

/** Runs the predicate the way the evidence step does. */
function check({ root, reportSha256, candidateId = CANDIDATE }) {
  return checkReport({
    id: 'visual-review',
    path: APPROVAL_FILE,
    root,
    entry: { verdict: 'PASS' },
    context: { root, candidateId, visualReportSha256: reportSha256 },
  })
}

describe('the design approval', () => {
  test('a valid three-product approval passes', () => {
    const base = rootWith({})
    const { root, reportSha256 } = base
    writeFileSync(join(root, APPROVAL_FILE), JSON.stringify(approvalFor({ visualReportSha256: reportSha256 })))

    assert.deepEqual(check({ root, reportSha256 }), [])
  })

  test('a missing product is refused by name', () => {
    const { reportSha256 } = rootWith({})
    const root = roots[roots.length - 1]
    writeFileSync(
      join(root, APPROVAL_FILE),
      JSON.stringify(
        approvalFor({
          visualReportSha256: reportSha256,
          products: SHOTS.filter(product => product !== 'ai-workbench').map(productId => ({
            productId,
            decision: 'APPROVED',
            acceptedDifferences: [],
          })),
        }),
      ),
    )

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /no decision for ai-workbench/.test(problem)), problems.join('; '))
  })

  test('an explicitly rejected product is refused with its reason', () => {
    const { reportSha256 } = rootWith({})
    const root = roots[roots.length - 1]
    writeFileSync(
      join(root, APPROVAL_FILE),
      JSON.stringify(
        approvalFor({
          visualReportSha256: reportSha256,
          products: SHOTS.map(productId => ({
            productId,
            decision: productId === 'admin' ? 'REJECTED' : 'APPROVED',
            acceptedDifferences: [],
          })),
        }),
      ),
    )

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /admin was rejected/.test(problem)), problems.join('; '))
  })

  test('an approval for another candidate is refused', () => {
    const { root, reportSha256 } = rootWith({})
    writeFileSync(
      join(root, APPROVAL_FILE),
      JSON.stringify(approvalFor({ candidateId: `sha256:${'d'.repeat(64)}`, visualReportSha256: reportSha256 })),
    )

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /the approval is for candidate/.test(problem)), problems.join('; '))
  })

  test('an approval made against other report bytes is refused', () => {
    const { root, reportSha256 } = rootWith({})
    writeFileSync(
      join(root, APPROVAL_FILE),
      JSON.stringify(approvalFor({ visualReportSha256: `sha256:${'e'.repeat(64)}` })),
    )

    const problems = check({ root, reportSha256 })
    assert.ok(
      problems.some(problem => /different visual report bytes/.test(problem)),
      problems.join('; '),
    )
  })

  test('a malformed approval is refused field by field', () => {
    const { root, reportSha256 } = rootWith({})
    const broken = approvalFor({ visualReportSha256: reportSha256 })
    delete broken.approvedBy
    writeFileSync(join(root, APPROVAL_FILE), JSON.stringify(broken))

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /approvedBy/.test(problem)), problems.join('; '))
  })

  test('an unreadable approval file is a problem, not an exception', () => {
    const { root, reportSha256 } = rootWith({})
    writeFileSync(join(root, APPROVAL_FILE), '{ this is not json')

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /not readable JSON/.test(problem)), problems.join('; '))
  })

  test('an approval with no visual report behind it is refused', () => {
    const { root, reportSha256 } = rootWith({})
    writeFileSync(join(root, APPROVAL_FILE), JSON.stringify(approvalFor({ visualReportSha256: reportSha256 })))
    rmSync(join(root, 'temp', 'visual-review', 'index.html'))

    const problems = check({ root, reportSha256 })
    assert.ok(
      problems.some(problem => /no temp\/visual-review\/index.html/.test(problem)),
      problems.join('; '),
    )
  })

  test('a duplicated product is refused', () => {
    const { root, reportSha256 } = rootWith({})
    writeFileSync(
      join(root, APPROVAL_FILE),
      JSON.stringify(
        approvalFor({
          visualReportSha256: reportSha256,
          products: [
            { productId: 'admin', decision: 'APPROVED', acceptedDifferences: [] },
            { productId: 'admin', decision: 'APPROVED', acceptedDifferences: [] },
            { productId: 'ai-workbench', decision: 'APPROVED', acceptedDifferences: [] },
            { productId: 'playground', decision: 'APPROVED', acceptedDifferences: [] },
          ],
        }),
      ),
    )

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /admin appears more than once/.test(problem)), problems.join('; '))
  })

  test('an unknown product is refused', () => {
    const { root, reportSha256 } = rootWith({})
    writeFileSync(
      join(root, APPROVAL_FILE),
      JSON.stringify(
        approvalFor({
          visualReportSha256: reportSha256,
          products: [
            ...SHOTS.map(productId => ({ productId, decision: 'APPROVED', acceptedDifferences: [] })),
            { productId: 'zeus-gateway', decision: 'APPROVED', acceptedDifferences: [] },
          ],
        }),
      ),
    )

    const problems = check({ root, reportSha256 })
    assert.ok(problems.some(problem => /zeus-gateway/.test(problem)), problems.join('; '))
  })

  test('the three products the schema names are the three GUIs', () => {
    assert.deepEqual([...APPROVAL_PRODUCTS].sort(), ['admin', 'ai-workbench', 'playground'])
  })
})
