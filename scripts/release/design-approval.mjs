/**
 * The candidate-level design approval: one record, three products, one person.
 *
 * ## Why per-product approval is not enough
 *
 * The Admin baseline carries an `approvalStatus` string, the Workbench baseline
 * carries another, and the Playground carries none. Three records in three
 * shapes cannot answer the question a release asks: *has this candidate's
 * visual output been looked at?* An approval recorded against last week's
 * screenshots would satisfy a per-product field and say nothing about today's.
 *
 * This binds the decision to the candidate and to the exact report bytes it was
 * made against. Re-run the visual gate on a new tree and both change; the old
 * approval no longer applies, which is the behaviour wanted and the one a
 * string cannot express.
 *
 * ## What this deliberately does not do
 *
 * It does not approve anything. `visual-review.mjs` generates the page a person
 * reads; this reads the record they write afterwards. There is no code path in
 * either that produces `APPROVED` on its own — a tool that can approve its own
 * output is not a review.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'

export const APPROVAL_SCHEMA = 'zeus.design-approval/v1'
export const APPROVAL_FILE = 'temp/visual-review/approval.json'

const SHA256 = /^sha256:[0-9a-f]{64}$/

/** The products a complete approval covers. */
export const APPROVAL_PRODUCTS = ['admin', 'ai-workbench', 'playground']

export function sha256OfFile(file) {
  return `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`
}

/**
 * Validates an approval record.
 *
 * Returns every problem at once: a person fixing one should see the rest.
 */
export function validateApproval(approval) {
  const errors = []
  if (!approval || typeof approval !== 'object') return { errors: ['the approval is not an object'] }

  if (approval.schema !== APPROVAL_SCHEMA) {
    errors.push(`schema must be ${APPROVAL_SCHEMA}, got ${JSON.stringify(approval.schema)}`)
  }
  if (typeof approval.candidateId !== 'string' || !SHA256.test(approval.candidateId)) {
    errors.push('candidateId must be sha256:<64 hex>')
  }
  if (typeof approval.visualReportSha256 !== 'string' || !SHA256.test(approval.visualReportSha256)) {
    errors.push('visualReportSha256 must be sha256:<64 hex>')
  }
  /*
   * The approval has to name who made it. Not an account system — the brief
   * explicitly does not want one — but a record with no name is one nobody can
   * ask about.
   */
  if (typeof approval.approvedBy !== 'string' || approval.approvedBy.trim() === '') {
    errors.push('approvedBy must name the person who reviewed this')
  }
  if (typeof approval.approvedAt !== 'string' || !Number.isFinite(Date.parse(approval.approvedAt))) {
    errors.push('approvedAt must be an ISO timestamp')
  }
  if (typeof approval.decisionReference !== 'string' || approval.decisionReference.trim() === '') {
    errors.push('decisionReference must point at where the decision was recorded')
  }

  if (!Array.isArray(approval.products) || approval.products.length === 0) {
    errors.push('products must be a non-empty array')
  } else {
    const seen = new Set()
    for (const [index, product] of approval.products.entries()) {
      const at = `products[${index}]`
      if (!product || typeof product !== 'object') {
        errors.push(`${at} is not an object`)
        continue
      }
      if (!APPROVAL_PRODUCTS.includes(product.productId)) {
        errors.push(`${at}.productId ${JSON.stringify(product.productId)} is not one of ${APPROVAL_PRODUCTS.join(', ')}`)
      } else if (seen.has(product.productId)) {
        errors.push(`${at}.productId ${product.productId} appears more than once`)
      } else {
        seen.add(product.productId)
      }
      if (product.decision !== 'APPROVED' && product.decision !== 'REJECTED') {
        errors.push(`${at}.decision must be APPROVED or REJECTED`)
      }
      if (!Array.isArray(product.acceptedDifferences)) {
        errors.push(`${at}.acceptedDifferences must be an array (empty when nothing moved)`)
      }
    }
    /*
     * Every product, not most of them.
     *
     * An approval that covers two of three leaves the third's visual output
     * unreviewed while reading as a complete approval — which is the failure a
     * partial record makes easy.
     */
    for (const product of APPROVAL_PRODUCTS) {
      if (!seen.has(product)) errors.push(`no decision for ${product}`)
    }
  }

  return { errors }
}

/**
 * Whether an approval still applies to this candidate and these report bytes.
 *
 * Two ways it stops applying, and they are separate problems: a different
 * candidate (the tree moved) and a different report digest (the screenshots
 * changed even though the tree did not — a re-run on a different viewport, a
 * different font stack, a different browser).
 */
export function approvalApplies({ approval, candidateId, visualReportSha256 }) {
  if (!approval) return { applies: false, reason: 'no approval record' }
  const { errors } = validateApproval(approval)
  if (errors.length > 0) {
    return { applies: false, reason: `the approval is invalid: ${errors.join('; ')}` }
  }
  if (approval.candidateId !== candidateId) {
    return {
      applies: false,
      reason: `the approval is for candidate ${approval.candidateId.slice(0, 19)}, this is ${candidateId.slice(0, 19)}`,
    }
  }
  if (approval.visualReportSha256 !== visualReportSha256) {
    return {
      applies: false,
      reason: `the approval was made against a different visual report (${approval.visualReportSha256.slice(0, 19)} vs ${visualReportSha256.slice(0, 19)})`,
    }
  }
  return { applies: true, approval }
}

export function readApproval(root) {
  try {
    return JSON.parse(fs.readFileSync(`${root}/${APPROVAL_FILE}`, 'utf8'))
  } catch {
    return undefined
  }
}
