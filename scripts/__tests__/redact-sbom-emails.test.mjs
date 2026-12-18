import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const script = join(import.meta.dirname, '../privacy/redact-sbom-emails.mjs')

test('redacts email metadata in recognised SBOMs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zeus-sbom-'))
  try {
    const file = join(dir, 'sbom.spdx.json')
    const token = ['sk-', 'synthetic-metadata-token-value'].join('')
    writeFileSync(
      file,
      JSON.stringify({
        spdxVersion: 'SPDX-2.3',
        packages: [
          {
            name: 'demo',
            supplier: 'Person: Jane <jane@example.com>',
            description: `metadata ${token} value`,
          },
        ],
      }),
    )
    execFileSync(process.execPath, [script, file], { stdio: 'pipe' })
    const output = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(
      output.packages[0].supplier,
      'Person: Jane <redacted@example.invalid>',
    )
    assert.equal(output.packages[0].description, 'metadata redacted-token value')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses non-SBOM JSON even with an SBOM-looking name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zeus-sbom-'))
  try {
    const file = join(dir, 'not-really.spdx.json')
    writeFileSync(file, JSON.stringify({ hello: 'world' }))
    assert.throws(
      () => execFileSync(process.execPath, [script, file], { stdio: 'pipe' }),
      /not a recognised SPDX or CycloneDX document/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
