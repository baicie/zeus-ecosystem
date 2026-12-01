/**
 * Negative tests for the production evidence gate.
 *
 * ## Why every case here is a rejection
 *
 * The gate exists to stop a deployment. A test that shows a valid bundle passes
 * says nothing about whether an invalid one would — and the invalid ones are
 * the only interesting inputs. Each case below is a way a bundle can look
 * legitimate and not be, and each must be refused before any container is
 * touched.
 *
 * The plan-staleness case is the subtlest: the bundle and the plan agree, the
 * evidence passes, and the *host* has moved. That is caught by
 * `assertPlanIsCurrent`, which is exercised here through the same comparison it
 * performs rather than by starting containers.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const { join } = path
import { describe, it } from 'node:test'

import { candidateIdentity } from '../release/release-candidate.mjs'

import {
  BUNDLE_SCHEMA,
  REQUIRED_EVIDENCE,
  buildBundle,
  checkBundleAgainst,
  checkReport,
  resolveEvidencePath,
  validateBundle,
} from '../deployment/release-evidence.mjs'

const CORE = 'c'.repeat(40)
const UI = 'd'.repeat(40)
const ECO = 'e'.repeat(40)
const LOCK = 'f'.repeat(64)
const IMAGE = `zeus-playground@sha256:${'1'.repeat(64)}`
const OTHER_IMAGE = `zeus-playground@sha256:${'2'.repeat(64)}`

function temporaryRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'zeus-evidence-'))
  mkdirSync(join(root, 'reports'), { recursive: true })
  return root
}

/**
 * A report of the shape the real gate writes, for one evidence id.
 *
 * These used to be `{ passed: true }` for every id. That was enough while the
 * bundle's own `verdict` string was all the gate read; now that each id has a
 * predicate over the report's content, a stub is a report that fails its
 * predicate — which is the behaviour the predicates exist for.
 */
function reportBody(id, overrides = {}) {
  const dimensions = ['browser-gates', 'cross-version']
  switch (id) {
    case 'unit-tests':
      /* The shape `run-unit-tests.mjs` writes: a runner's record, not a claim. */
      return {
        schema: 'zeus.ecosystem.unit-tests/v1',
        passed: true,
        exitCode: 0,
        command: 'node --test --test-reporter=tap scripts/__tests__/**/*.test.mjs',
        total: 301,
        passedCount: 301,
        failedCount: 0,
        skippedCount: 0,
        ...overrides,
      }
    case 'browser-gates':
    case 'cross-version':
      return {
        schema: 'zeus.ecosystem.release-candidate/v1',
        dimensions: [...dimensions, 'data-compatibility'].map(name => ({
          name,
          verdict: overrides.dimensionVerdict?.[name] ?? 'PASS',
        })),
      }
    case 'data-compatibility':
      return {
        schema: 'zeus.ecosystem.release-candidate/v1',
        dimensions: [
          { name: 'browser-gates', verdict: 'PASS' },
          { name: 'cross-version', verdict: 'PASS' },
          { name: 'data-compatibility', verdict: 'PASS' },
        ],
        dataCompatibility: ['admin', 'ai', 'playground'].map(unit => ({
          unit,
          forward: 'PASS',
          candidateWrite: 'PASS',
          backward: 'PASS',
        })),
        ...overrides,
      }
    case 'fault-matrix':
      return {
        schema: 'zeus.ecosystem.fault-matrix/v1',
        verdict: 'PASS',
        /*
         * The shape the fault matrix actually writes: `expected` names the class
         * of check and `observed` the outcome inside it, so the two are never
         * equal. `passed` is the report's own verdict, computed from container
         * state — that is what the predicate reads.
         */
        cases: [{ id: 'before-up', expected: 'COMPLETE_RECOVERY', observed: 'ROLLED_BACK', passed: true }],
        passed: true,
        ...overrides,
      }
    case 'crash-recovery':
      return {
        schema: 'zeus.ecosystem.recovery/v1',
        runs: [{ scenario: 'sigkill-4-of-4', recovery: 'COMPLETE' }],
        ...overrides,
      }
    case 'visual-review':
      return {
        schema: 'zeus.design-approval/v1',
        candidateId: CANDIDATE_ID,
        visualReportSha256: VISUAL_REPORT_SHA,
        approvedBy: 'maintainer',
        approvedAt: '2026-11-30T00:00:00.000Z',
        decisionReference: 'https://example.invalid/decision',
        products: ['admin', 'ai-workbench', 'playground'].map(productId => ({
          productId,
          decision: 'APPROVED',
          acceptedDifferences: [],
        })),
        ...overrides,
      }
    case 'image-delivery':
      return {
        schema: 'zeus.ecosystem.image-delivery/v1',
        conclusion: 'PUSHED',
        products: ['playground', 'admin', 'ai-host', 'ai-workbench'].map(product => ({
          product,
          manifestDigest: `sha256:${'3'.repeat(64)}`,
          pulledByDigest: true,
        })),
        ...overrides,
      }
    default:
      return { passed: true, ...overrides }
  }
}

function writeReport(root, name, body) {
  const file = path.join(root, 'reports', name)
  writeFileSync(file, `${JSON.stringify(body)}\n`)
  const sha = `sha256:${createHash('sha256').update(`${JSON.stringify(body)}\n`).digest('hex')}`
  return { path: `reports/${name}`, sha256: sha }
}

/**
 * The bytes the approval claims to have been made against.
 *
 * The predicate compares this value with the file on disk instead of trusting
 * the approval's own claim, so the fixture has to put a real report there.
 */
let VISUAL_REPORT_SHA = `sha256:${'0'.repeat(64)}`

function writeVisualReport(root) {
  const file = join(root, 'temp', 'visual-review', 'index.html')
  mkdirSync(join(root, 'temp', 'visual-review'), { recursive: true })
  writeFileSync(file, '<html>scenarios</html>\n')
  VISUAL_REPORT_SHA = `sha256:${createHash('sha256').update('<html>scenarios</html>\n').digest('hex')}`
}

function fullEvidence(root, overrides = {}) {
  writeVisualReport(root)
  return REQUIRED_EVIDENCE.map(required => {
    const report = writeReport(root, `${required.id}.json`, reportBody(required.id))
    return {
      id: required.id,
      kind: required.kind,
      path: report.path,
      sha256: report.sha256,
      verdict: 'PASS',
      sourceRunId: 'local',
      ...(overrides[required.id] ?? {}),
    }
  })
}

/**
 * The id the identity fields recompute to.
 *
 * The bundle's `candidateId` is a digest over its own identity, and
 * `checkBundleAgainst` recomputes it — so a fixture with an arbitrary id is a
 * fixture that has been "edited". Deriving it here keeps the negative tests
 * about the thing they name.
 */
const CANDIDATE_ID = candidateIdentity({
  commit: ECO,
  lockfileSha256: LOCK,
  pair: { core: { commit: CORE }, ui: { commit: UI } },
  images: { playground: IMAGE },
}).candidateId

function bundleFor(evidence, overrides = {}) {
  return {
    schema: BUNDLE_SCHEMA,
    candidateId: CANDIDATE_ID,
    identity: {
      ecosystemCommit: ECO,
      lockfileSha256: LOCK,
      coreCommit: CORE,
      uiCommit: UI,
      images: { playground: IMAGE },
    },
    evidence,
    verdict: 'PASS',
    ...overrides,
  }
}

/** The contract a full-stack release is checked against. */
const CONTRACT = {
  deploymentUnits: ['admin', 'ai', 'playground'],
  releaseProducts: ['playground', 'admin', 'ai-host', 'ai-workbench'],
}

function planFor(overrides = {}) {
  return {
    coreRelease: { commit: CORE, version: '0.2.0-rc.8' },
    uiRelease: { commit: UI, version: '0.2.0-rc.8' },
    services: [{ productId: 'playground', image: IMAGE }],
    ...overrides,
  }
}

describe('release evidence bundle', () => {
  it('accepts a complete passing bundle', () => {
    const root = temporaryRoot()
    try {
      const bundle = bundleFor(fullEvidence(root))
      assert.deepEqual(validateBundle(bundle).errors, [])
      assert.deepEqual(checkBundleAgainst({ bundle, plan: planFor(), root, contract: CONTRACT }), [])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle with no verdict', () => {
    const root = temporaryRoot()
    try {
      const bundle = bundleFor(fullEvidence(root), { verdict: undefined })
      assert.ok(validateBundle(bundle).errors.some(error => /verdict/.test(error)))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle whose verdict is not PASS', () => {
    const root = temporaryRoot()
    try {
      const bundle = bundleFor(fullEvidence(root), { verdict: 'BLOCKED' })
      const problems = checkBundleAgainst({ bundle, plan: planFor(), root, contract: CONTRACT })
      assert.ok(problems.some(problem => /verdict is BLOCKED/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle that omits a required check', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root).filter(entry => entry.id !== 'fault-matrix')
      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(problems.some(problem => /no fault-matrix evidence/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle whose required check failed', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root, { 'cross-version': { verdict: 'INCOMPLETE' } })
      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(
        problems.some(problem => /cross-version evidence says INCOMPLETE/.test(problem)),
        problems.join('; '),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle whose report changed after it was written', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      const bundle = bundleFor(evidence)
      /*
       * The report still exists and still says `passed: true`; its bytes are
       * different. The bundle is stale, and a stale bundle describes a report
       * nobody has read.
       */
      writeFileSync(join(root, evidence[0].path), '{"passed":true,"extra":1}\n')
      const problems = checkBundleAgainst({ bundle, plan: planFor(), root, contract: CONTRACT })
      assert.ok(problems.some(problem => /changed after the bundle was produced/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle that names a missing report', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      rmSync(join(root, evidence[0].path))
      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(problems.some(problem => /does not exist/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle for a different Core release than the plan', () => {
    const root = temporaryRoot()
    try {
      const problems = checkBundleAgainst({
        bundle: bundleFor(fullEvidence(root)),
        plan: planFor({ coreRelease: { commit: 'a'.repeat(40), version: '0.2.0-rc.5' } }),
        root,
        contract: CONTRACT,
      })
      assert.ok(problems.some(problem => /for Core .* the plan for/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle whose images differ from the plan', () => {
    const root = temporaryRoot()
    try {
      const problems = checkBundleAgainst({
        bundle: bundleFor(fullEvidence(root)),
        plan: planFor({ services: [{ productId: 'playground', image: OTHER_IMAGE }] }),
        root,
      })
      assert.ok(
        problems.some(problem => /records playground as .* the plan deploys/.test(problem)),
        problems.join('; '),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a duplicated evidence id', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      const duplicated = [...evidence, { ...evidence[0] }]
      assert.ok(
        validateBundle(bundleFor(duplicated)).errors.some(error => /more than once/.test(error)),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses to build a bundle without a lockfile digest', () => {
    assert.throws(
      () =>
        buildBundle({
          root: os.tmpdir(),
          identity: {
            candidateId: `sha256:${'9'.repeat(64)}`,
            ecosystemCommit: ECO,
            lockfileSha256: undefined,
            coreCommit: CORE,
            uiCommit: UI,
            images: { playground: IMAGE },
          },
          evidence: [],
          verdict: 'PASS',
        }),
      /without a lockfile digest/,
    )
  })

  it('refuses to build a bundle that names no images', () => {
    assert.throws(
      () =>
        buildBundle({
          root: os.tmpdir(),
          identity: {
            candidateId: `sha256:${'9'.repeat(64)}`,
            ecosystemCommit: ECO,
            lockfileSha256: LOCK,
            coreCommit: CORE,
            uiCommit: UI,
            images: {},
          },
          evidence: [],
          verdict: 'PASS',
        }),
      /with no images/,
    )
  })
})

describe('plan staleness', () => {
  /*
   * `assertPlanIsCurrent` lives inside the transaction, which wants Docker.
   * The comparison it performs is reproduced here so the three outcomes are
   * covered without starting a stack: matches, drifted, and a service the plan
   * does not mention.
   */
  const compare = (expected, running) => {
    const drift = []
    const map = {
      playground: 'playground',
      admin: 'admin',
      'ai-host': 'aiHost',
      'ai-workbench': 'workbench',
    }
    for (const [product, plannedImage] of Object.entries(expected)) {
      const key = map[product]
      if (!key) {
        drift.push(`${product}: not a known product`)
        continue
      }
      const actual = running[key]?.imageId
      const recorded = plannedImage === 'absent' ? undefined : plannedImage
      if (actual !== recorded) {
        drift.push(`${product}: plan expects ${plannedImage}, runs ${actual ?? 'nothing'}`)
      }
    }
    for (const [key, container] of Object.entries(running)) {
      const product = Object.entries(map).find(([, value]) => value === key)?.[0]
      if (product && !(product in expected)) {
        drift.push(`${product}: running but absent from the plan`)
      }
    }
    return drift
  }

  it('accepts a host in the state the plan recorded', () => {
    assert.deepEqual(
      compare({ playground: IMAGE }, { playground: { imageId: IMAGE } }),
      [],
    )
  })

  it('rejects a host whose image changed after approval', () => {
    const drift = compare({ playground: IMAGE }, { playground: { imageId: OTHER_IMAGE } })
    assert.equal(drift.length, 1)
    assert.match(drift[0], /plan expects/)
  })

  it('rejects a plan that expects a service the host is not running', () => {
    const drift = compare({ playground: IMAGE }, {})
    assert.match(drift[0], /runs nothing/)
  })

  it('rejects a plan that omits a service the host is running', () => {
    const drift = compare({}, { playground: { imageId: IMAGE } })
    assert.match(drift[0], /running but absent from the plan/)
  })

  it('accepts "absent" only against a host where nothing runs', () => {
    assert.deepEqual(compare({ playground: 'absent' }, {}), [])
    assert.equal(compare({ playground: 'absent' }, { playground: { imageId: IMAGE } }).length, 1)
  })
})

/* ------------------------------------------------------------------------ *
 * The report behind the bundle
 *
 * A bundle is a JSON document. Its `verdict: PASS` is a claim about a report,
 * and these cases are the ways that claim can be false while the bundle itself
 * stays well formed: the report failed, the report is about another candidate,
 * the report says something the id does not cover, or the path does not lead to
 * a report at all.
 * ------------------------------------------------------------------------ */

describe('the report a bundle entry points at', () => {
  /** A root with one report at `reports/<name>.json`, and its digest. */
  function rootWith(name, body) {
    const root = temporaryRoot()
    const report = writeReport(root, name, body)
    return { root, report }
  }

  it('refuses a bundle entry whose report records a failure', () => {
    /*
     * The bundle says PASS for unit-tests; the report it names says two tests
     * failed. Before the predicate, only the digest was compared, and the
     * digest of a failing report matches as well as any other.
     */
    const { root, report } = rootWith('unit-tests.json', { passed: true, failed: 2 })
    try {
      const problems = checkReport({ id: 'unit-tests', path: report.path, root, entry: { verdict: 'PASS' } })
      assert.ok(problems.some(problem => /2 failing test/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a data-compatibility report with a unit that never ran', () => {
    /*
     * The aggregation defect, re-read from the document: a dimension that says
     * PASS while one unit's structured detail says NOT_RUN.
     */
    const { root, report } = rootWith(
      'data-compatibility.json',
      reportBody('data-compatibility', {
        dataCompatibility: [
          { unit: 'admin', forward: 'PASS', candidateWrite: 'PASS', backward: 'PASS' },
          { unit: 'ai', forward: 'NOT_RUN', candidateWrite: 'NOT_RUN', backward: 'NOT_RUN' },
          { unit: 'playground', forward: 'PASS', candidateWrite: 'PASS', backward: 'PASS' },
        ],
      }),
    )
    try {
      const problems = checkReport({ id: 'data-compatibility', path: report.path, root, entry: { verdict: 'PASS' } })
      assert.ok(problems.some(problem => /the ai unit is forward=NOT_RUN/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a delivery report that calls a local image id a manifest digest', () => {
    /*
     * `sha256:<image id>` is 64 hex characters, so a shape check passes and the
     * value is still not a registry identity. The predicate asks for the pull
     * by digest as well, which a local tag cannot satisfy.
     */
    const { root, report } = rootWith(
      'image-delivery.json',
      reportBody('image-delivery', {
        conclusion: 'DRY_RUN',
        products: [{ product: 'admin', manifestDigest: null, pulledByDigest: false }],
      }),
    )
    try {
      const problems = checkReport({ id: 'image-delivery', path: report.path, root, entry: { verdict: 'PASS' } })
      assert.ok(problems.some(problem => /no manifest digest/.test(problem)), problems.join('; '))
      assert.ok(problems.some(problem => /conclusion is "DRY_RUN"/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a visual approval missing a product', () => {
    const { root, report } = rootWith(
      'visual-review.json',
      reportBody('visual-review', {
        products: [{ productId: 'admin', decision: 'APPROVED', acceptedDifferences: [] }],
      }),
    )
    try {
      const problems = checkReport({ id: 'visual-review', path: report.path, root, entry: { verdict: 'PASS' } })
      /*
       * The validator names each missing product separately (it reports every
       * problem at once) and the predicate adds its own pass, so the assertion
       * is per product rather than on a joined phrase.
       */
      assert.ok(problems.some(problem => /no decision for ai-workbench/.test(problem)), problems.join('; '))
      assert.ok(problems.some(problem => /no decision for playground/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses an evidence id with no predicate rather than assuming it passed', () => {
    const { root, report } = rootWith('custom.json', { passed: true })
    try {
      const problems = checkReport({ id: 'something-new', path: report.path, root, entry: { verdict: 'PASS' } })
      assert.ok(problems.some(problem => /no predicate/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a hand-edited bundle cannot re-declare a failing report as PASS', () => {
    /*
     * End to end through `checkBundleAgainst`: every file is present, every
     * digest matches, and one report's content says the run failed. The bundle
     * is refused.
     */
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      const fault = evidence.find(entry => entry.id === 'fault-matrix')
      // Rewrite the report, then fix the digest so only the content disagrees.
      const rewritten = writeReport(root, 'fault-matrix.json', reportBody('fault-matrix', {
        cases: [{ id: 'before-up', expected: 'COMPLETE_RECOVERY', observed: 'COMMITTED', passed: false }],
        passed: false,
      }))
      fault.sha256 = rewritten.sha256

      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(problems.some(problem => /did not behave as declared/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('identity agreement between a bundle and its plan', () => {
  it('refuses a bundle whose candidateId was pasted from another candidate', () => {
    /*
     * The id is well formed, the fields are well formed, and the id is about
     * something else. Only recomputing it catches this.
     */
    const root = temporaryRoot()
    try {
      const bundle = bundleFor(fullEvidence(root), {
        candidateId: `sha256:${'8'.repeat(64)}`,
      })
      const problems = checkBundleAgainst({ bundle, plan: planFor(), root, contract: CONTRACT })
      assert.ok(problems.some(problem => /recomputes to/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a bundle whose ecosystem commit is not the plan\'s', () => {
    const root = temporaryRoot()
    try {
      const problems = checkBundleAgainst({
        bundle: bundleFor(fullEvidence(root)),
        plan: planFor({ candidateId: CANDIDATE_ID, ecosystemCommit: 'a'.repeat(40) }),
        root,
        contract: CONTRACT,
      })
      assert.ok(problems.some(problem => /the plan was approved on/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a bundle for a candidate the plan was not approved for', () => {
    const root = temporaryRoot()
    try {
      const problems = checkBundleAgainst({
        bundle: bundleFor(fullEvidence(root)),
        plan: planFor({ candidateId: `sha256:${'7'.repeat(64)}`, ecosystemCommit: ECO }),
        root,
        contract: CONTRACT,
      })
      assert.ok(problems.some(problem => /the plan was approved for/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('accepts a bundle whose plan names the same candidate and tree', () => {
    const root = temporaryRoot()
    try {
      const problems = checkBundleAgainst({
        bundle: bundleFor(fullEvidence(root)),
        plan: planFor({ candidateId: CANDIDATE_ID, ecosystemCommit: ECO }),
        root,
        contract: CONTRACT,
      })
      assert.deepEqual(problems, [])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the required sets, not just the present ones', () => {
  it('refuses data-compatibility evidence that omits a unit the contract deploys', () => {
    /*
     * "Every entry present passed" is satisfied by one entry. The deployment
     * reconciles three units, and a report about two of them says nothing about
     * the third — which is the unit whose rollback may lose data.
     */
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      const entry = evidence.find(candidate => candidate.id === 'data-compatibility')
      const rewritten = writeReport(
        root,
        'data-compatibility.json',
        reportBody('data-compatibility', {
          dataCompatibility: [
            { unit: 'admin', forward: 'PASS', candidateWrite: 'PASS', backward: 'PASS' },
            { unit: 'playground', forward: 'PASS', candidateWrite: 'PASS', backward: 'PASS' },
          ],
        }),
      )
      entry.sha256 = rewritten.sha256

      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(
        problems.some(problem => /no entry for it/.test(problem) && /ai/.test(problem)),
        problems.join('; '),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a delivery report that covers one product', () => {
    /*
     * The single-product report with every field PASS. The bundle would
     * authorise a deployment whose other three rollback targets nobody checked.
     */
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      const entry = evidence.find(candidate => candidate.id === 'image-delivery')
      const rewritten = writeReport(
        root,
        'image-delivery.json',
        reportBody('image-delivery', {
          products: [{ product: 'playground', manifestDigest: `sha256:${'3'.repeat(64)}`, pulledByDigest: true }],
        }),
      )
      entry.sha256 = rewritten.sha256

      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(
        problems.some(problem => /release publishes admin, and the delivery report has no entry/.test(problem)),
        problems.join('; '),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a data-compatibility evidence that names a unit the contract does not deploy', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root)
      const entry = evidence.find(candidate => candidate.id === 'data-compatibility')
      const rewritten = writeReport(
        root,
        'data-compatibility.json',
        reportBody('data-compatibility', {
          dataCompatibility: ['admin', 'ai', 'playground', 'gateway'].map(unit => ({
            unit,
            forward: 'PASS',
            candidateWrite: 'PASS',
            backward: 'PASS',
          })),
        }),
      )
      entry.sha256 = rewritten.sha256

      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root, contract: CONTRACT })
      assert.ok(
        problems.some(problem => /unit the contract does not deploy/.test(problem)),
        problems.join('; '),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('evidence paths', () => {
  it('refuses a path that climbs out of the repository', () => {
    const root = temporaryRoot()
    try {
      const result = resolveEvidencePath(root, 'reports/../../../etc/passwd')
      assert.match(result.problem, /contains \.\./)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses an absolute path', () => {
    const root = temporaryRoot()
    try {
      const result = resolveEvidencePath(root, '/etc/passwd')
      assert.match(result.problem, /absolute/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a symlink out of the repository', () => {
    const root = temporaryRoot()
    try {
      const outside = mkdtempSync(join(os.tmpdir(), 'zeus-outside-'))
      writeFileSync(join(outside, 'secret.json'), '{"passed":true}\n')
      symlinkSync(join(outside, 'secret.json'), join(root, 'reports', 'link.json'))
      try {
        const result = resolveEvidencePath(root, 'reports/link.json')
        assert.ok(result.problem, 'a symlink to a file outside the root was accepted')
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a directory', () => {
    const root = temporaryRoot()
    try {
      const result = resolveEvidencePath(root, 'reports')
      assert.match(result.problem, /not a regular file/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('an inventory is not evidence', () => {
  it('refuses a document that declares itself an inventory', () => {
    /*
     * The inventory stage exists so the path and schema problems surface before
     * the images are published. That only stays safe while its output cannot
     * authorise anything: if `checkBundleAgainst` accepted it, a pre-push
     * document would be deployable evidence.
     */
    const root = temporaryRoot()
    try {
      const inventory = {
        schema: 'zeus.ecosystem.evidence-inventory/v1',
        productionUsable: false,
        candidateId: CANDIDATE_ID,
        identity: bundleFor([]).identity,
        evidence: [],
        verdict: 'PASS',
      }
      const problems = checkBundleAgainst({ bundle: inventory, plan: planFor(), root })
      assert.ok(
        problems.some(problem => problem.includes('zeus.release-evidence/v1')),
        problems.join('; '),
      )
      assert.ok(problems.some(problem => /no .* evidence/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
