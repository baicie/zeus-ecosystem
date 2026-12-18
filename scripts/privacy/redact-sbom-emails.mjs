#!/usr/bin/env node
/**
 * Replaces email addresses and token-shaped metadata strings in machine-
 * generated SPDX/CycloneDX SBOMs with neutral placeholders before the SBOM
 * digest is recorded and scanned.
 *
 * SBOM producers copy author and supplier contact metadata out of installed
 * packages. Those are public upstream contacts, not repository secrets, but
 * the artifact privacy rule intentionally rejects any personal-looking email
 * in uploadable evidence. Keeping the scan strict and normalising the SBOM is
 * safer than teaching the scanner to ignore a category.
 */
import fs from 'node:fs'

const EMAIL = /[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}/g
const REPLACEMENT = 'redacted@example.invalid'
const TOKEN = /(?<![a-z0-9])(?:gh[pousr]_|github_pat_|npm_|xox[baprs]-|sk-)[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}/g
const TOKEN_REPLACEMENT = 'redacted-token'

function redact(value) {
  if (typeof value === 'string') {
    return value.replace(EMAIL, REPLACEMENT).replace(TOKEN, TOKEN_REPLACEMENT)
  }
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, redact(nested)]),
    )
  }
  return value
}

function isSbom(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (typeof value.spdxVersion === 'string' ||
        typeof value.bomFormat === 'string'),
  )
}

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error('usage: redact-sbom-emails.mjs <sbom.json>...')
  process.exit(2)
}

for (const file of files) {
  if (!/(?:\.spdx|\.cdx)\.json$/i.test(file)) {
    console.error(`refusing to rewrite non-SBOM path: ${file}`)
    process.exit(2)
  }
  let document
  try {
    document = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    console.error(`SBOM is not valid JSON: ${file}`)
    process.exit(1)
  }
  if (!isSbom(document)) {
    console.error(`file is not a recognised SPDX or CycloneDX document: ${file}`)
    process.exit(1)
  }
  fs.writeFileSync(file, `${JSON.stringify(redact(document), null, 2)}\n`)
  console.log(`sanitised SBOM email metadata: ${file}`)
}
