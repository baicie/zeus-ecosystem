/**
 * The identity a product release claims, and the ways it must refuse.
 *
 * The digest over source inputs is the one field that cannot be checked by
 * reading it: it is only meaningful if the same tree produces the same value
 * and a changed Dockerfile produces another. Those two directions need a real
 * git object store, so the fixture is a throwaway repository rather than a
 * mocked `git`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'

import {
  PRODUCT_RELEASE_IDENTITY_SCHEMA,
  RELEASE_CANDIDATE_IDENTITY_SCHEMA,
  buildArgsSha256,
  buildProductReleaseIdentity,
  buildReleaseCandidateIdentity,
  candidateReportProblems,
  productIdentityProblemsAgainstEvidence,
  productsForDeploymentUnit,
  releaseScope,
  requiredEvidenceForUnit,
  sourceInputsSha256,
  validateProductReleaseIdentity,
  validateReleaseCandidateIdentity,
} from '../release/product-release-identity.mjs'
import {
  collectProductIdentities,
  identityWithReportEntries,
} from '../release/publish-images.mjs'

const CORE_COMMIT = 'a'.repeat(40)
const UI_COMMIT = 'b'.repeat(40)

function write(root, relativePath, content) {
  const file = join(root, relativePath)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
}

function commit(root, message) {
  git(root, ['add', '-A'])
  git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message])
  return git(root, ['rev-parse', 'HEAD'])
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'zeus-product-release-identity-'))
  git(root, ['init', '-q'])

  write(root, 'package.json', '{"name":"fixture","private":true}\n')
  write(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n')
  write(root, 'pnpm-workspace.yaml', 'packages: []\n')
  write(root, 'scripts/release/build-info.mjs', 'export const identity = 1\n')
  write(
    root,
    'infra/contracts/published-pair.json',
    JSON.stringify(
      {
        schema: 'zeus.ecosystem.published-pair/v1',
        core: { version: '1.2.3', commit: CORE_COMMIT },
        ui: { version: '4.5.6', commit: UI_COMMIT },
      },
      null,
      2,
    ),
  )
  write(
    root,
    'infra/contracts/products.json',
    JSON.stringify(
      {
        schema: 'zeus.ecosystem.products/v1',
        products: [
          {
            productId: 'demo',
            appPath: 'apps/demo',
            dockerfile: 'apps/demo/Dockerfile',
            context: '.',
            platforms: ['linux/amd64'],
            deploymentUnit: 'ai',
            staticArtifact: true,
            persistence: { kind: 'browser-storage' },
          },
          {
            productId: 'extra',
            appPath: 'apps/extra',
            dockerfile: 'apps/extra/Dockerfile',
            context: '.',
            platforms: ['linux/amd64'],
            deploymentUnit: 'admin',
            staticArtifact: true,
            persistence: { kind: 'server-database' },
          },
          {
            productId: 'reference',
            appPath: 'apps/reference',
            dockerfile: 'apps/reference/Dockerfile',
            context: '.',
            platforms: ['linux/amd64'],
            deploymentUnit: null,
            staticArtifact: false,
          },
        ],
        deploymentUnits: {
          ai: { products: ['demo'], order: ['demo'] },
          admin: { products: ['extra'], order: ['extra'] },
        },
      },
      null,
      2,
    ),
  )
  write(root, 'infra/deployment/production/topology.json', '{"schema":"fixture"}\n')
  write(root, 'infra/deployment/production/ai/compose.yml', 'services: {}\n')
  write(root, 'infra/deployment/production/admin/compose.yml', 'services: {}\n')

  for (const product of ['demo', 'extra', 'reference']) {
    write(root, `apps/${product}/Dockerfile`, 'FROM scratch\n')
    write(root, `apps/${product}/src/main.js`, `console.log(${JSON.stringify(product)})\n`)
  }
  write(
    root,
    'apps/demo/vite.config.ts',
    "import { identity } from '../../scripts/release/build-info.mjs'\nexport default { identity }\n",
  )

  return { root, head: commit(root, 'fixture'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function withFixture(body) {
  const repo = fixture()
  try {
    return body(repo)
  } finally {
    repo.cleanup()
  }
}

function buildDemoIdentity(root, sourceCommit, overrides = {}) {
  return buildProductReleaseIdentity({
    root,
    productId: 'demo',
    sourceCommit,
    platform: 'linux/amd64',
    buildArgs: {},
    ...overrides,
  })
}

describe('product release identity', () => {
  it('is deterministic and names every input', () => {
    withFixture(({ root, head }) => {
      const first = buildDemoIdentity(root, head, { buildArgs: { B: '2', A: '1' } })
      const second = buildDemoIdentity(root, head, { buildArgs: { A: '1', B: '2' } })

      assert.deepEqual(first, second)
      assert.equal(first.schema, PRODUCT_RELEASE_IDENTITY_SCHEMA)
      assert.equal(first.productId, 'demo')
      assert.equal(first.sourceCommit, head)
      assert.match(first.sourceInputsSha256, /^sha256:[0-9a-f]{64}$/)
      assert.match(first.lockfileSha256, /^[0-9a-f]{64}$/)
      assert.deepEqual(first.platform, { os: 'linux', arch: 'amd64' })
      assert.equal(first.manifestDigest, null)
      assert.equal(first.configDigest, null)
      assert.equal(first.buildArgsSha256, buildArgsSha256({ A: '1', B: '2' }))
      assert.equal(first.coreReleaseIdentity, `core@1.2.3+${CORE_COMMIT.slice(0, 12)}`)
      assert.equal(first.uiReleaseIdentity, `ui@4.5.6+${UI_COMMIT.slice(0, 12)}`)
      assert.equal(validateProductReleaseIdentity(first).ok, true)
    })
  })

  it('hashes the same git tree identically and ignores unrelated files', () => {
    withFixture(({ root, head }) => {
      const first = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: head,
        dockerfile: 'apps/demo/Dockerfile',
      })

      write(root, 'docs/unrelated.md', 'not a build input\n')
      const docsCommit = commit(root, 'docs only')
      const afterDocs = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: docsCommit,
        dockerfile: 'apps/demo/Dockerfile',
      })

      assert.equal(afterDocs, first)

      write(root, 'apps/extra/src/main.js', 'console.log("changed sibling")\n')
      const siblingCommit = commit(root, 'another product')
      const afterSibling = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: siblingCommit,
        dockerfile: 'apps/demo/Dockerfile',
      })

      assert.equal(afterSibling, first)
    })
  })

  it('changes when the product Dockerfile changes', () => {
    withFixture(({ root, head }) => {
      const before = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: head,
        dockerfile: 'apps/demo/Dockerfile',
      })

      write(root, 'apps/demo/Dockerfile', 'FROM alpine:3.20\n')
      const changed = commit(root, 'dockerfile change')
      const after = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: changed,
        dockerfile: 'apps/demo/Dockerfile',
      })

      assert.notEqual(after, before)
    })
  })

  it('covers the vite config closure and the workspace contract', () => {
    withFixture(({ root, head }) => {
      const digest = () =>
        sourceInputsSha256({
          root,
          productId: 'demo',
          sourceCommit: head,
          dockerfile: 'apps/demo/Dockerfile',
        })
      const before = digest()

      write(root, 'scripts/release/build-info.mjs', 'export const identity = 2\n')
      const buildInfoCommit = commit(root, 'build-info change')
      const afterBuildInfo = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: buildInfoCommit,
        dockerfile: 'apps/demo/Dockerfile',
      })
      assert.notEqual(afterBuildInfo, before, 'the vite config reaches build-info.mjs')

      write(root, 'pnpm-workspace.yaml', 'packages: ["apps/*"]\n')
      const workspaceCommit = commit(root, 'workspace change')
      const afterWorkspace = sourceInputsSha256({
        root,
        productId: 'demo',
        sourceCommit: workspaceCommit,
        dockerfile: 'apps/demo/Dockerfile',
      })
      assert.notEqual(afterWorkspace, afterBuildInfo, 'pnpm-workspace.yaml is a build input')
    })
  })

  it('refuses to hash when git has no such commit', () => {
    withFixture(({ root }) => {
      assert.throws(
        () =>
          sourceInputsSha256({
            root,
            productId: 'demo',
            sourceCommit: 'f'.repeat(40),
            dockerfile: 'apps/demo/Dockerfile',
          }),
        /git has no commit/,
      )
    })
  })

  it('refuses a product whose required git blobs are absent', () => {
    withFixture(({ root, head }) => {
      assert.throws(
        () =>
          sourceInputsSha256({
            root,
            productId: 'missing',
            sourceCommit: head,
            dockerfile: 'apps/missing/Dockerfile',
          }),
        /git has no blobs/,
      )
    })
  })
})

describe('product identity validation', () => {
  it('names every missing or malformed field', () => {
    withFixture(({ root, head }) => {
      const identity = buildDemoIdentity(root, head)
      const fields = [
        'schema',
        'productId',
        'sourceCommit',
        'sourceInputsSha256',
        'lockfileSha256',
        'platform',
        'manifestDigest',
        'configDigest',
        'buildArgsSha256',
        'coreReleaseIdentity',
        'uiReleaseIdentity',
      ]

      for (const field of fields) {
        const copy = { ...identity }
        delete copy[field]
        const problems = validateProductReleaseIdentity(copy).problems
        assert.ok(
          problems.some(problem => problem.includes(field)),
          `deleting ${field} should produce a problem naming it, got ${problems.join('; ')}`,
        )
      }

      for (const [field, value] of [
        ['sourceCommit', 'not-a-commit'],
        ['sourceInputsSha256', 'sha256:abc'],
        ['lockfileSha256', 'abc'],
        ['manifestDigest', 'sha256:abc'],
        ['configDigest', 'sha256:abc'],
        ['buildArgsSha256', 'abc'],
        ['coreReleaseIdentity', 'core@1.2.3+abc'],
        ['uiReleaseIdentity', 'ui@4.5.6+abc'],
      ]) {
        assert.ok(
          validateProductReleaseIdentity({ ...identity, [field]: value }).problems.some(problem =>
            problem.includes(field),
          ),
          `${field} should reject ${JSON.stringify(value)}`,
        )
      }
    })
  })

  it('treats build arguments as an unordered map and hashes the empty map', () => {
    assert.match(buildArgsSha256({}), /^sha256:[0-9a-f]{64}$/)
    assert.equal(buildArgsSha256({}), buildArgsSha256({}))
    assert.equal(buildArgsSha256({ A: '1', B: '2' }), buildArgsSha256({ B: '2', A: '1' }))
    assert.notEqual(buildArgsSha256({ A: '1' }), buildArgsSha256({ A: '2' }))
  })
})

describe('publication scope', () => {
  it('derives a unit from the product contract, and ai-host only by name', () => {
    withFixture(({ root }) => {
      assert.deepEqual(productsForDeploymentUnit(root, 'ai'), ['demo'])
      assert.deepEqual(productsForDeploymentUnit(root, 'admin'), ['extra'])
      assert.deepEqual(productsForDeploymentUnit(root, 'ai-host'), ['ai-host'])
      assert.throws(() => productsForDeploymentUnit(root, 'typo'), /unknown deployment unit/)
    })
  })

  it('reduces --unit ai to its own product set', () => {
    withFixture(({ root }) => {
      const scope = releaseScope(root, ['demo'])
      assert.deepEqual(scope.deploymentUnits, ['ai'])
      assert.deepEqual(scope.requiredProducts, ['demo'])
      assert.deepEqual(
        scope.requiredEvidence.map(requirement => requirement.id),
        requiredEvidenceForUnit('ai').map(requirement => requirement.id),
      )
    })
  })

  it('keeps a product outside every unit independent', () => {
    withFixture(({ root }) => {
      const scope = releaseScope(root, ['reference'])
      assert.deepEqual(scope.deploymentUnits, [])
      assert.deepEqual(scope.requiredProducts, ['reference'])
      assert.deepEqual(scope.requiredEvidence, [])
    })
  })

  it('refuses an unknown product', () => {
    withFixture(({ root }) => {
      assert.throws(() => releaseScope(root, ['typo']), /unknown product/)
    })
  })
})

describe('release candidate identity', () => {
  it('binds one selected unit without requiring another unit\'s products', () => {
    withFixture(({ root, head }) => {
      const demo = buildDemoIdentity(root, head)
      const candidate = buildReleaseCandidateIdentity({
        root,
        requestedProducts: ['demo'],
        products: [demo],
        toolingCommit: head,
      })

      assert.equal(candidate.schema, RELEASE_CANDIDATE_IDENTITY_SCHEMA)
      assert.deepEqual(candidate.deploymentUnits, ['ai'])
      assert.deepEqual(candidate.requestedProducts, ['demo'])
      assert.deepEqual(candidate.requiredProducts, ['demo'])
      assert.deepEqual(candidate.products.map(product => product.productId), ['demo'])
      assert.deepEqual(Object.keys(candidate.composeSha256), ['ai'])
      assert.ok(!candidate.requiredProducts.includes('extra'))
      assert.ok(!candidate.requiredProducts.includes('reference'))
      assert.equal(validateReleaseCandidateIdentity(candidate).ok, true)
    })
  })

  it('refuses a candidate that is missing a required product identity', () => {
    withFixture(({ root, head }) => {
      assert.throws(
        () =>
          buildReleaseCandidateIdentity({
            root,
            requestedProducts: ['demo'],
            products: [],
            toolingCommit: head,
          }),
        /missing product identity for demo/,
      )
    })
  })

  it('derives per-unit evidence from the contract', () => {
    withFixture(({ root }) => {
      const ids = requiredEvidenceForUnit('ai', { root }).map(requirement => requirement.id)
      assert.deepEqual(ids, [
        'browser',
        'vault',
        'byok-fixture',
        'browser-storage',
        'current-version-restore',
        'isolation',
        'recovery',
        'image-delivery',
      ])
    })
  })
})

describe('candidate and delivery agreement', () => {
  it('refuses publication when delivery evidence carries no product identity', () => {
    withFixture(({ root, head }) => {
      const identity = buildDemoIdentity(root, head)
      const preflight = {
        products: [
          {
            product: 'demo',
            evidence: { appCommit: head },
            platform: 'linux/amd64',
            imageId: null,
          },
        ],
        pair: {
          coreVersion: '1.2.3',
          coreCommit: CORE_COMMIT,
          uiVersion: '4.5.6',
          uiCommit: UI_COMMIT,
        },
      }

      assert.throws(
        () =>
          collectProductIdentities({
            root,
            preflight,
            products: ['demo'],
            lockfileSha256: identity.lockfileSha256,
          }),
        /carries no productReleaseIdentity/,
      )
    })
  })

  it('recomputes the source-inputs and build-args digests instead of trusting them', () => {
    withFixture(({ root, head }) => {
      const identity = buildDemoIdentity(root, head, { buildArgs: { A: '1' } })
      const preflight = buildArgs => ({
        products: [
          {
            product: 'demo',
            evidence: {
              productReleaseIdentity: identity,
              appCommit: head,
              buildArgs,
            },
            platform: 'linux/amd64',
            imageId: null,
          },
        ],
        pair: {
          coreVersion: '1.2.3',
          coreCommit: CORE_COMMIT,
          uiVersion: '4.5.6',
          uiCommit: UI_COMMIT,
        },
      })

      assert.doesNotThrow(() =>
        collectProductIdentities({
          root,
          preflight: preflight({ A: '1' }),
          products: ['demo'],
          lockfileSha256: identity.lockfileSha256,
        }),
      )

      const zero = `sha256:${'0'.repeat(64)}`
      for (const field of ['sourceInputsSha256', 'buildArgsSha256']) {
        const tampered = {
          ...identity,
          [field]: zero,
        }
        assert.throws(
          () =>
            collectProductIdentities({
              root,
              preflight: {
                ...preflight({ A: '1' }),
                products: [
                  {
                    ...preflight({ A: '1' }).products[0],
                    evidence: { ...preflight({ A: '1' }).products[0].evidence, productReleaseIdentity: tampered },
                  },
                ],
              },
              products: ['demo'],
              lockfileSha256: identity.lockfileSha256,
            }),
          new RegExp(field),
        )
      }
    })
  })

  it('attaches report digests and refuses two targets that disagree', () => {
    withFixture(({ root, head }) => {
      const identity = buildDemoIdentity(root, head)
      const preflight = {
        products: [
          {
            product: 'demo',
            evidence: { productReleaseIdentity: identity, appCommit: head },
            platform: 'linux/amd64',
            imageId: null,
          },
        ],
        pair: {
          coreVersion: '1.2.3',
          coreCommit: CORE_COMMIT,
          uiVersion: '4.5.6',
          uiCommit: UI_COMMIT,
        },
      }
      const identities = collectProductIdentities({
        root,
        preflight,
        products: ['demo'],
        lockfileSha256: identity.lockfileSha256,
      })
      const manifest = `sha256:${'1'.repeat(64)}`
      const config = `sha256:${'2'.repeat(64)}`
      const attached = identityWithReportEntries(identities.get('demo'), [
        { manifestDigest: manifest, configDigest: config },
      ])

      assert.equal(attached.manifestDigest, manifest)
      assert.equal(attached.configDigest, config)
      assert.throws(
        () =>
          identityWithReportEntries(attached, [
            { manifestDigest: `sha256:${'3'.repeat(64)}`, configDigest: config },
          ]),
        /disagrees with the delivery/,
      )
    })
  })

  it('refuses a product whose identity disagrees with its evidence', () => {
    withFixture(({ root, head }) => {
      const identity = buildDemoIdentity(root, head)
      const problems = productIdentityProblemsAgainstEvidence(
        { ...identity, productId: 'extra' },
        {
          productId: 'demo',
          appCommit: head,
          lockfileSha256: identity.lockfileSha256,
          platform: 'linux/amd64',
          imageId: null,
          pair: {
            coreVersion: '1.2.3',
            coreCommit: CORE_COMMIT,
            uiVersion: '4.5.6',
            uiCommit: UI_COMMIT,
          },
        },
      )

      assert.match(problems.join(' '), /identity names product/)
    })
  })

  it('refuses a delivery row whose reference or digest disagrees with the candidate', () => {
    withFixture(({ root, head }) => {
      const demo = buildDemoIdentity(root, head)
      const candidate = buildReleaseCandidateIdentity({
        root,
        requestedProducts: ['demo'],
        products: [demo],
        toolingCommit: head,
      })
      const entry = {
        product: 'demo',
        reference: 'ghcr.io/example/demo',
        tag: 'ghcr.io/example/demo:abc123',
        manifestDigest: null,
        configDigest: null,
      }

      assert.deepEqual(candidateReportProblems({ candidateIdentity: candidate, entries: [entry] }), [])

      const wrongManifest = candidateReportProblems({
        candidateIdentity: candidate,
        entries: [{ ...entry, manifestDigest: `sha256:${'c'.repeat(64)}` }],
      })
      assert.match(wrongManifest.join(' '), /manifestDigest/)

      const wrongReference = candidateReportProblems({
        candidateIdentity: candidate,
        entries: [{ ...entry, tag: 'ghcr.io/other/demo:abc123' }],
      })
      assert.match(wrongReference.join(' '), /does not belong to/)
    })
  })
})
