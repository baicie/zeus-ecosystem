/**
 * The simulation entry resolves what the transaction needs.
 *
 * ## The defect this covers
 *
 * `stageSimulate` read `productionUnit`, `plannedProducts` and `topology` and
 * declared none of them. `deploy:simulate` died with
 * `productionUnit is not defined` before it resolved an image, and had done so
 * since the scope work landed — a command in `package.json` that nothing had
 * run.
 *
 * Two more defects sat behind it, and each needed the previous one fixed to
 * appear:
 *
 *   the full-stack scope pinned `zeus-host-validation` while the simulation
 *   created `zeus-simulate-…`, so the first cleanup was refused as foreign
 *
 *   the acceptance needed a browser the machine had never installed
 *
 * ## Why this reads source
 *
 * `scripts/deploy.mjs` runs `main()` at import, so a unit test cannot call
 * `stageSimulate`. The wiring is asserted as text for the same reason the
 * `--abandon-journal` wiring is: the failure mode is a name that one function
 * uses and another never defines, and that is visible in the file.
 *
 * The real execution is not replaced by this: `deploy:simulate` was run against
 * Docker, four containers started, all four became healthy, and the acceptance
 * ran. What it proves here is that the entry stays resolvable.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'

const root = process.cwd()
const deploy = fs.readFileSync(`${root}/scripts/deploy.mjs`, 'utf8')

/** The body of a named function, past its parameter list. */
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

describe('deploy:simulate resolves what the transaction reads', () => {
  const body = functionBody(deploy, 'async function stageSimulate(')

  it('declares the deployment unit', () => {
    assert.match(body, /const productionUnit = /, 'productionUnit must be defined in stageSimulate')
  })

  it('declares the topology', () => {
    assert.match(body, /const topology = readTopology\(root\)/, 'topology must be read, not assumed')
  })

  it('declares the product set', () => {
    assert.match(body, /const plannedProducts\s*=/, 'plannedProducts must be defined')
  })

  it('derives a unit product set from the product contract', () => {
    assert.match(
      body,
      /productionUnit === 'full-stack'\s*\?\s*SIMULATE_PRODUCTS\s*:\s*productsForDeploymentUnit\(root, productionUnit\)/,
    )
    assert.match(body, /only: plannedProducts/, 'images must be resolved for the unit only')
  })

  it('renders a unit compose instead of the four-service host-validation file', () => {
    assert.match(
      body,
      /productionUnit === 'full-stack'\s*\?\s*renderLocalCompose\(layout\)\s*:\s*renderLocalUnitCompose\(productionUnit, layout, projectName\)/,
    )
  })

  it('runs under a run-scoped state directory', () => {
    assert.match(body, /join\(dirname\(out\), `state-\$\{tenant\}`\)/)
  })

  it('names the full-stack shape it actually deploys', () => {
    /*
     * A simulation runs `host-validation/compose.yml`, which declares four
     * services. Defaulting to anything else would scope the run to a unit whose
     * compose it is not using.
     */
    assert.match(body, /const productionUnit = values\.unit \?\? 'full-stack'/)
    assert.match(deploy, /const SIMULATE_PRODUCTS = \['playground', 'admin', 'ai-host', 'ai-workbench'\]/)
  })

  it('passes the run-scoped project name through', () => {
    /*
     * The scope pins `zeus-host-validation` for full-stack and the simulation
     * creates `zeus-simulate-…`; without forwarding the name the first cleanup
     * is refused as a foreign project.
     */
    assert.match(body, /const projectName = values\.project \?\? `zeus-simulate-\$\{tenant\}`/)
    assert.match(body, /^\s*projectName,$/m, 'the computed name must reach the transaction')
  })
})

describe('the full-stack scope accepts a run-scoped project', () => {
  const scope = fs.readFileSync(`${root}/scripts/deployment/deployment-scope.mjs`, 'utf8')

  it('takes the caller name when one is given', () => {
    assert.match(scope, /composeProject: projectName \?\? 'zeus-host-validation'/)
  })

  it('the transaction forwards it', () => {
    const transaction = fs.readFileSync(`${root}/scripts/deployment/transaction.mjs`, 'utf8')
    const start = transaction.indexOf('const scope = buildDeploymentScope({')
    assert.notEqual(start, -1)
    const call = transaction.slice(start, transaction.indexOf('});', start))
    assert.match(call, /projectName: options\.projectName/)
  })

  it('production units still take theirs from the topology', () => {
    /*
     * The override is for `full-stack` only. A production unit renamed by a
     * caller would be a scope that does not describe the project on the host.
     */
    assert.match(scope, /composeProject: topologyUnit\.composeProject/)
  })
})

describe('a local unit simulation narrows the acceptance manifest', () => {
  const transaction = fs.readFileSync(`${root}/scripts/deployment/transaction.mjs`, 'utf8')

  it('writes only the manifest products the unit runs', () => {
    assert.match(
      transaction,
      /Array\.isArray\(options\.manifestProducts\) && options\.manifestProducts\.length > 0[\s\S]*?options\.manifestProducts[\s\S]*?Object\.keys\(localProducts\)/,
    )
    assert.match(transaction, /the local manifest was asked for \$\{product\}/)
  })
})
