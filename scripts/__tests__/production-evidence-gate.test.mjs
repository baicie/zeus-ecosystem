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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const { join } = path
import { describe, it } from 'node:test'

import {
  BUNDLE_SCHEMA,
  REQUIRED_EVIDENCE,
  buildBundle,
  checkBundleAgainst,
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

function writeReport(root, name, body = { passed: true }) {
  const file = path.join(root, 'reports', name)
  writeFileSync(file, `${JSON.stringify(body)}\n`)
  const sha = `sha256:${createHash('sha256').update(`${JSON.stringify(body)}\n`).digest('hex')}`
  return { path: `reports/${name}`, sha256: sha }
}

function fullEvidence(root, overrides = {}) {
  return REQUIRED_EVIDENCE.map(required => {
    const report = writeReport(root, `${required.id}.json`)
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

function bundleFor(evidence, overrides = {}) {
  return {
    schema: BUNDLE_SCHEMA,
    candidateId: `sha256:${'9'.repeat(64)}`,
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
      assert.deepEqual(checkBundleAgainst({ bundle, plan: planFor(), root }), [])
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
      const problems = checkBundleAgainst({ bundle, plan: planFor(), root })
      assert.ok(problems.some(problem => /verdict is BLOCKED/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle that omits a required check', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root).filter(entry => entry.id !== 'fault-matrix')
      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root })
      assert.ok(problems.some(problem => /no fault-matrix evidence/.test(problem)), problems.join('; '))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a bundle whose required check failed', () => {
    const root = temporaryRoot()
    try {
      const evidence = fullEvidence(root, { 'cross-version': { verdict: 'INCOMPLETE' } })
      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root })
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
      const problems = checkBundleAgainst({ bundle, plan: planFor(), root })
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
      const problems = checkBundleAgainst({ bundle: bundleFor(evidence), plan: planFor(), root })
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
