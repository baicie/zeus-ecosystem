/**
 * The production command's own wiring — the layer between the parser and the
 * engine.
 *
 * ## The defect these cases exist for
 *
 * `--abandon-journal` was added to `productionOptions`, documented in the
 * transaction, and read by `assertNoUnfinishedTransaction` under the name
 * `options.abandonJournal`. The only thing missing was the line that copies it
 * from `values` into an options object: `productionTransactionOptions` builds a
 * fresh object field by field, and a field nobody lists is a field the engine
 * never sees.
 *
 * The flag therefore parsed, validated, and did nothing. On the host that had
 * just had its incident journal closed by an operator this read as "the closure
 * is not respected" — a refusal that names the right remediation and then
 * ignores it.
 *
 * ## Why this is a source check and not a call
 *
 * `scripts/deploy.mjs` runs `main()` at import, so importing it to call
 * `productionTransactionOptions` would execute a deployment. The wiring is
 * therefore read as text: the parser must declare the flag, the options builder
 * must copy it, and the engine must read it. Each of the three is asserted, so a
 * later refactor that drops one of them fails here rather than on a host.
 *
 * This is not a substitute for the engine's own tests — `deployment-concurrency`
 * covers what the transaction does with the value. It covers only whether the
 * value arrives.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'

const root = process.cwd()
const deploy = readFileSync(join(root, 'scripts/deploy.mjs'), 'utf8')
const transaction = readFileSync(join(root, 'scripts/deployment/transaction.mjs'), 'utf8')

/**
 * The body of a named function, past its parameter list.
 *
 * The first `{` after the name is the destructured parameter object, not the
 * body — reading from there returns the signature and every assertion about
 * the body fails against a file that is correct. The body starts after the
 * parenthesis that closes the parameters.
 */
function functionBody(source, signature) {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, `${signature} is not in the file`)
  const parametersOpen = source.indexOf('(', start)
  let depth = 0
  let parametersClose = -1
  for (let index = parametersOpen; index < source.length; index += 1) {
    if (source[index] === '(') depth += 1
    else if (source[index] === ')') {
      depth -= 1
      if (depth === 0) {
        parametersClose = index
        break
      }
    }
  }
  assert.notEqual(parametersClose, -1, `${signature} has no closing parenthesis`)

  const open = source.indexOf('{', parametersClose)
  depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open, index + 1)
    }
  }
  throw new Error(`${signature} has no closing brace`)
}

describe('--abandon-journal reaches the engine', () => {
  test('the parser declares it', () => {
    /*
     * This alone is the trap: a declared option that is never forwarded looks
     * exactly like a supported one from the command line.
     */
    assert.match(deploy, /'abandon-journal':\s*\{\s*type:\s*'string'\s*\}/)
  })

  test('productionTransactionOptions forwards it', () => {
    const body = functionBody(deploy, 'function productionTransactionOptions(')
    assert.match(
      body,
      /abandonJournal:\s*values\['abandon-journal'\]/,
      'productionTransactionOptions must copy --abandon-journal into the options; ' +
        'without it the transaction receives undefined and refuses every run',
    )
  })

  test('the transaction reads the name that is forwarded', () => {
    /*
     * Two spellings of one option is the same defect one layer down: the
     * transaction compares `options.abandonJournal` against the journal it was
     * given, so a rename on either side silently disables the escape hatch.
     */
    assert.match(transaction, /options\.abandonJournal\s*===\s*unfinished\[0\]\.deployId/)
    assert.match(transaction, /abandoned:\s*true/)
  })

  test('the flag is absent rather than undefined when not given', () => {
    /*
     * `abandonJournal: undefined` would compare equal to nothing and is
     * harmless today — but the conditional spread is what keeps "no flag" and
     * "flag with a value" distinguishable if the check ever tightens.
     */
    const body = functionBody(deploy, 'function productionTransactionOptions(')
    assert.match(body, /values\['abandon-journal'\]\s*\?\s*\{\s*abandonJournal:/)
  })
})
