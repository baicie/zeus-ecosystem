import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import {
  DEPENDENT_MANIFESTS,
  checkContractStructure,
  checkTagIdentity,
  readJson,
} from '../checks/check-published-pair-contract.mjs'
import {
  createBuildInfo,
  lockfileSha256,
  readProducts,
  readContract,
} from '../release/build-info.mjs'

const CONTRACT = 'infra/contracts/published-pair.json'
const MATRIX = 'docs/compatibility-matrix.json'
const PLAYGROUND = 'apps/playground/package.json'
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]

const root = process.cwd()

function baseContract() {
  return structuredClone(readJson(root, CONTRACT))
}

function writeFile(directory, relative, value) {
  const target = join(directory, relative)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  )
}

/**
 * A throwaway repository holding a copy of the committed contract, root
 * manifest, every covered manifest and the matrix.
 *
 * `checkContractStructure` reads fixed relative paths, so a modified input
 * needs its own tree rather than a mutated copy of the real file.
 */
function writeFixture({
  contract = baseContract(),
  matrix = readJson(root, MATRIX),
  rootManifest = readJson(root, 'package.json'),
  manifests = {},
} = {}) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'zeus-contract-'))
  writeFile(fixtureRoot, CONTRACT, contract)
  writeFile(fixtureRoot, MATRIX, matrix)
  writeFile(fixtureRoot, 'package.json', rootManifest)

  for (const file of DEPENDENT_MANIFESTS) {
    writeFile(fixtureRoot, file, manifests[file] ?? readJson(root, file))
  }

  return fixtureRoot
}

function cleanup(fixtureRoot) {
  rmSync(fixtureRoot, { recursive: true, force: true })
}

function withFixture(options, run) {
  const fixtureRoot = writeFixture(options)
  try {
    return run(fixtureRoot)
  } finally {
    cleanup(fixtureRoot)
  }
}

const ok = data => ({ ok: true, status: 200, json: async () => data })

/**
 * A GitHub stub that agrees with the contract it is given.
 *
 * A per-side hook may return a response (to model a drifted remote) or
 * `undefined` to fall through to the consistent default. Throwing models a
 * transport failure.
 */
function remoteFetch(contract, mutate = {}) {
  return async (url, init) => {
    const side = url.includes('/repos/baicie/zeus-ui/') ? 'ui' : 'core'
    const entry = contract[side]
    const hook = mutate[side]

    if (hook) {
      const result = await hook(url, entry, init)
      if (result !== undefined) return result
    }

    if (url.includes('/git/tags/')) {
      return ok({ object: { sha: entry.commit, type: 'commit' } })
    }

    return ok({
      object: entry.annotated
        ? { sha: entry.tagObject, type: 'tag' }
        : { sha: entry.commit, type: 'commit' },
    })
  }
}

test('the committed contract is internally consistent', () => {
  /*
   * This is the check that keeps the contract from drifting away from the
   * manifests. It runs offline, so a PR that bumps one app's dependency
   * without recording it fails without needing a token.
   */
  assert.deepEqual(checkContractStructure(root), [])
})

test('the contract keeps the tag object and the commit apart', () => {
  const contract = readJson(root, CONTRACT)

  // `0.2.0-rc.15` is annotated: its ref points at a tag object, and the commit
  // is the peeled object. Confusing the two records a SHA that built nothing.
  assert.equal(contract.core.annotated, true)
  assert.match(contract.core.tagObject, /^[0-9a-f]{40}$/)
  assert.notEqual(contract.core.tagObject, contract.core.commit)

  // The UI tag is lightweight, so it resolves straight to a commit.
  assert.equal(contract.ui.annotated, false)
  assert.equal(contract.ui.tagObject, null)
})

test('the contract records the independent compiler-wasm line', () => {
  const contract = readJson(root, CONTRACT)

  // Playground consumes the browser compiler, which publishes on its own
  // `0.1.1-beta.x` line; it must not be forced onto the Core version.
  assert.equal(contract.independent['@zeus-js/compiler-wasm'], '0.1.1-beta.20')
  assert.notEqual(
    contract.independent['@zeus-js/compiler-wasm'],
    contract.core.version,
  )
})

test('rejects a contract whose annotated tag was never peeled', () => {
  /*
   * The structural check catches this without any network: an annotated entry
   * whose commit equals its tag object means the ref was read without peeling,
   * and the recorded SHA built nothing.
   */
  const contract = baseContract()
  contract.core.commit = contract.core.tagObject

  withFixture({ contract }, fixtureRoot => {
    assert.match(checkContractStructure(fixtureRoot).join('\n'), /was not peeled/)
  })
})

test('rejects a moved tag', async () => {
  const contract = baseContract()
  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({ object: { sha: 'f'.repeat(40), type: 'commit' } }),
  })

  const errors = await checkTagIdentity(contract, fakeFetch)

  assert.equal(errors.length, 2)
  assert.match(errors.join('\n'), /resolves to f{40}/)
})

test('peels an annotated tag by asking for the tag object', async () => {
  const contract = baseContract()
  const seen = []
  const fakeFetch = async url => {
    seen.push(url)

    if (url.includes('/git/tags/')) {
      return {
        ok: true,
        json: async () => ({
          object: {
            sha: url.includes('zeus-ui') ? contract.ui.commit : contract.core.commit,
            type: 'commit',
          },
        }),
      }
    }

    const isUi = url.includes('zeus-ui')

    return {
      ok: true,
      json: async () => ({
        object: isUi
          ? { sha: contract.ui.commit, type: 'commit' }
          : { sha: contract.core.tagObject, type: 'tag' },
      }),
    }
  }

  assert.deepEqual(await checkTagIdentity(contract, fakeFetch), [])
  // The Core tag needed a second request; the UI tag did not.
  assert.equal(seen.filter(url => url.includes('/git/tags/')).length, 1)
})

test('accepts a remote whose tag identities match the contract', async () => {
  const contract = baseContract()
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push(url)
    return remoteFetch(contract)(url, init)
  }

  assert.deepEqual(await checkTagIdentity(contract, fetchImpl), [])
  assert.equal(seen.filter(url => url.includes('/git/tags/')).length, 1)
})

test('rejects the same commit behind a different annotated tag object', async () => {
  /*
   * The peeled commit matches, so comparing commits alone passes. The tag
   * object is the other half of the identity: a re-pointed tag keeps the tree
   * but not the object the record names.
   */
  const contract = baseContract()
  const differentTagObject = 'a'.repeat(40)

  const errors = await checkTagIdentity(
    contract,
    remoteFetch(contract, {
      core: async url => {
        if (url.includes('/git/tags/')) {
          return ok({ object: { sha: contract.core.commit, type: 'commit' } })
        }
        return ok({ object: { sha: differentTagObject, type: 'tag' } })
      },
    }),
  )

  assert.equal(errors.length, 1)
  assert.match(errors[0], /tag object is a{40}, the contract records/)
  assert.match(errors[0], /recorded tag identity does not match the remote/)
})

test('rejects a ref whose type disagrees with the recorded annotation', async () => {
  // A contract that records an annotated tag must not accept a lightweight
  // ref, even if the commit it points at happens to be the recorded one.
  const annotated = await checkTagIdentity(
    baseContract(),
    remoteFetch(baseContract(), {
      core: async url =>
        url.includes('/git/tags/')
          ? undefined
          : ok({ object: { sha: baseContract().core.commit, type: 'commit' } }),
    }),
  )

  assert.equal(annotated.length, 1)
  assert.match(annotated[0], /lightweight on the remote .*records an annotated tag/)

  // And a contract that records a lightweight tag must not accept a ref that
  // points at a tag object.
  const lightweight = await checkTagIdentity(
    baseContract(),
    remoteFetch(baseContract(), {
      ui: async url =>
        url.includes('/git/tags/')
          ? undefined
          : ok({ object: { sha: baseContract().ui.commit, type: 'tag' } }),
    }),
  )

  assert.equal(lightweight.length, 1)
  assert.match(lightweight[0], /annotated tag on the remote, the contract records a lightweight tag/)

  // A blob or tree ref is neither shape and is never an identity.
  const other = await checkTagIdentity(
    baseContract(),
    remoteFetch(baseContract(), {
      core: async url =>
        url.includes('/git/tags/')
          ? undefined
          : ok({ object: { sha: baseContract().core.commit, type: 'blob' } }),
    }),
  )

  assert.equal(other.length, 1)
  assert.match(other[0], /type blob, which is neither a tag nor a commit/)
})

test('rejects a tag object that peels to something other than a commit', async () => {
  const contract = baseContract()

  const errors = await checkTagIdentity(
    contract,
    remoteFetch(contract, {
      core: async url =>
        url.includes('/git/tags/')
          ? ok({ object: { sha: contract.core.commit, type: 'tree' } })
          : undefined,
    }),
  )

  assert.equal(errors.length, 1)
  assert.match(errors[0], /tag object peels to type tree, not a commit/)
})

test('rejects a tag name that does not encode the recorded version', async () => {
  const contract = baseContract()
  contract.core.tag = 'v0.2.0-rc.7'
  const seen = []

  const errors = await checkTagIdentity(contract, async (url, init) => {
    seen.push(url)
    return remoteFetch(contract)(url, init)
  })

  assert.equal(errors.length, 1)
  assert.ok(
    errors[0].includes(
      `v0.2.0-rc.7 does not name the recorded version ${contract.core.version}`,
    ),
  )
  // The mismatched tag is not queried at all.
  assert.ok(!seen.some(url => url.includes('/repos/baicie/zeus/')))
})

test('reports an HTTP failure as unread rather than as a mismatch', async () => {
  const contract = baseContract()

  const refFailure = await checkTagIdentity(
    contract,
    remoteFetch(contract, {
      core: async url =>
        url.includes('/git/tags/') ? undefined : { ok: false, status: 503 },
    }),
  )

  assert.equal(refFailure.length, 1)
  assert.ok(
    refFailure[0].includes(`core: ${contract.core.tag} could not be read (HTTP 503)`),
  )
  assert.doesNotMatch(refFailure[0], /resolves to|does not match/)

  // The peel request is a read too; its failure is the same category.
  const peelFailure = await checkTagIdentity(
    contract,
    remoteFetch(contract, {
      core: async url =>
        url.includes('/git/tags/') ? { ok: false, status: 500 } : undefined,
    }),
  )

  assert.equal(peelFailure.length, 1)
  assert.match(peelFailure[0], /could not be read \(HTTP 500\)/)
  assert.doesNotMatch(peelFailure[0], /resolves to|does not match/)
})

test('reports a network failure as unverified rather than as a mismatch', async () => {
  const contract = baseContract()

  const errors = await checkTagIdentity(
    contract,
    remoteFetch(contract, {
      core: async () => {
        throw new Error('getaddrinfo ENOTFOUND api.github.com')
      },
    }),
  )

  assert.equal(errors.length, 1)
  assert.match(errors[0], /could not be verified — network error: getaddrinfo ENOTFOUND/)
  assert.doesNotMatch(errors[0], /resolves to|does not match/)
})

test('reports a timeout as unverified and still fails closed', async () => {
  const contract = baseContract()
  // Ignores the abort signal entirely: the checker's own race must settle.
  const hangingFetch = () => new Promise(() => {})

  const errors = await checkTagIdentity(contract, hangingFetch, { timeoutMs: 20 })

  assert.equal(errors.length, 2)
  for (const error of errors) {
    assert.match(error, /could not be verified — the request timed out after 20 ms/)
    assert.doesNotMatch(error, /resolves to|does not match/)
  }
})

test('the fixture tree passes when every manifest matches the contract', () => {
  withFixture({}, fixtureRoot => {
    assert.deepEqual(checkContractStructure(fixtureRoot), [])
  })
})

test('rejects a Playground manifest that dropped the compiler-wasm pin', () => {
  const playground = structuredClone(readJson(root, PLAYGROUND))
  delete playground.dependencies['@zeus-js/compiler-wasm']

  withFixture({ manifests: { [PLAYGROUND]: playground } }, fixtureRoot => {
    const text = checkContractStructure(fixtureRoot).join('\n')

    assert.match(text, /apps\/playground\/package\.json: does not declare @zeus-js\/compiler-wasm/)
    assert.match(
      text,
      /independent package @zeus-js\/compiler-wasm is not pinned by any covered manifest/,
    )
  })
})

test('rejects Playground compiler-wasm drifting to the Core version', () => {
  const playground = structuredClone(readJson(root, PLAYGROUND))
  const contract = baseContract()
  playground.dependencies['@zeus-js/compiler-wasm'] = contract.core.version

  withFixture({ manifests: { [PLAYGROUND]: playground } }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.ok(
      errors[0].includes(
        `@zeus-js/compiler-wasm is ${contract.core.version}, the contract records 0.1.1-beta.20`,
      ),
    )
  })
})

test('accepts the independent compiler-wasm version in another dependency field', () => {
  const playground = structuredClone(readJson(root, PLAYGROUND))
  const version = playground.dependencies['@zeus-js/compiler-wasm']
  delete playground.dependencies['@zeus-js/compiler-wasm']
  playground.devDependencies['@zeus-js/compiler-wasm'] = version

  withFixture({ manifests: { [PLAYGROUND]: playground } }, fixtureRoot => {
    // The independent line is pinned to itself, not to the Core version.
    assert.deepEqual(checkContractStructure(fixtureRoot), [])
  })
})

test('rejects ranges, protocols and local paths in every dependency field', () => {
  const admin = structuredClone(readJson(root, 'apps/admin/package.json'))

  withFixture({}, fixtureRoot => {
    for (const field of DEPENDENCY_FIELDS) {
      for (const spec of [
        '^0.2.0-rc.8',
        '~0.2.0-rc.8',
        '>=0.2.0-rc.8',
        'latest',
        'workspace:*',
        'file:../../zeus',
        'link:../../zeus',
      ]) {
        const manifest = structuredClone(admin)
        for (const other of DEPENDENCY_FIELDS) {
          if (other !== field && manifest[other]) delete manifest[other]['@zeus-js/query']
        }
        manifest[field] = { ...(manifest[field] ?? {}), '@zeus-js/query': spec }
        writeFile(fixtureRoot, 'apps/admin/package.json', manifest)

        const errors = checkContractStructure(fixtureRoot)
        const expected = spec.includes(':') ? /local specifier/ : /range or tag; an exact version/

        assert.ok(
          errors.some(error => error.startsWith(`apps/admin/package.json: @zeus-js/query`) && expected.test(error)),
          `${field} ${spec}: ${errors.join('; ')}`,
        )
      }
    }
  })
})

test('rejects the same Zeus package declared in two dependency fields', () => {
  const playground = structuredClone(readJson(root, PLAYGROUND))
  playground.devDependencies['@zeus-js/zeus'] = playground.dependencies['@zeus-js/zeus']

  withFixture({ manifests: { [PLAYGROUND]: playground } }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.match(errors[0], /@zeus-js\/zeus is declared in both dependencies and devDependencies/)
  })
})

test('rejects a local override of a Zeus package in the root manifest', () => {
  const cases = [
    [
      'overrides',
      manifest => {
        manifest.overrides = { '@zeus-js/zeus': 'file:../zeus' }
      },
      /package\.json: overrides overrides @zeus-js\/zeus with the local specifier file:\.\.\/zeus/,
    ],
    [
      'pnpm.overrides',
      manifest => {
        manifest.pnpm = { overrides: { 'some-parent>@zeus-js/zeus': 'link:../zeus' } }
      },
      /package\.json: pnpm\.overrides overrides @zeus-js\/zeus with the local specifier link:\.\.\/zeus/,
    ],
    [
      'resolutions',
      manifest => {
        manifest.resolutions = { '@zeus-js/zeus': 'workspace:*' }
      },
      /package\.json: resolutions overrides @zeus-js\/zeus with the local specifier workspace:\*/,
    ],
  ]

  for (const [label, patch, pattern] of cases) {
    const rootManifest = structuredClone(readJson(root, 'package.json'))
    patch(rootManifest)

    withFixture({ rootManifest }, fixtureRoot => {
      const errors = checkContractStructure(fixtureRoot)

      assert.equal(errors.length, 1, label)
      assert.match(errors[0], pattern, label)
    })
  }
})

test('rejects a local override of a Zeus package in an app manifest', () => {
  const playground = structuredClone(readJson(root, PLAYGROUND))
  playground.pnpm = {
    overrides: { '@zeus-js/signal': 'file:../../../zeus/packages/core/signal' },
  }

  withFixture({ manifests: { [PLAYGROUND]: playground } }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.match(
      errors[0],
      /apps\/playground\/package\.json: pnpm\.overrides overrides @zeus-js\/signal with the local specifier/,
    )
  })
})

test('rejects an override that moves a Zeus package off the contract version', () => {
  const rootManifest = structuredClone(readJson(root, 'package.json'))
  const contract = baseContract()
  rootManifest.overrides = { '@zeus-js/zeus': '0.2.0-rc.5' }

  withFixture({ rootManifest }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.ok(
      errors[0].includes(
        `overrides @zeus-js/zeus to 0.2.0-rc.5, the contract records ${contract.core.version}`,
      ),
    )
  })
})

test('rejects a manifest that pins Zeus packages but is not in DEPENDENT_MANIFESTS', () => {
  withFixture({}, fixtureRoot => {
    writeFile(fixtureRoot, 'apps/new-app/package.json', {
      name: '@zeus-ecosystem/new-app',
      private: true,
      dependencies: { '@zeus-js/zeus': '0.2.0-rc.8' },
    })

    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.match(
      errors[0],
      /apps\/new-app\/package\.json pins Zeus packages but is not listed in DEPENDENT_MANIFESTS/,
    )
  })
})

test('accepts a contract pair recorded under several scopes when one matches', () => {
  const matrix = structuredClone(readJson(root, MATRIX))
  const contract = baseContract()
  const index = matrix.entries.findIndex(
    row => row.core === contract.core.version && row.ui === contract.ui.version,
  )
  assert.notEqual(index, -1)
  matrix.entries.push({
    ...structuredClone(matrix.entries[index]),
    scope: 'playground',
    status: 'validated',
  })

  withFixture({ matrix }, fixtureRoot => {
    // `all` stays candidate (the contract's status); the extra scope may say
    // something narrower without making the pair disagree with the contract.
    assert.deepEqual(checkContractStructure(fixtureRoot), [])
  })
})

test('rejects a matrix that leaves the contract pair at a conflicting status', () => {
  const matrix = structuredClone(readJson(root, MATRIX))
  const contract = baseContract()
  const row = matrix.entries.find(
    entry => entry.core === contract.core.version && entry.ui === contract.ui.version,
  )
  row.status = 'validated'

  withFixture({ matrix }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.ok(
      errors[0].includes(
        `entries for ${contract.core.version} + ${contract.ui.version} record validated, the contract records candidate`,
      ),
    )
  })
})

test('rejects matrix entries whose version fields are not exact versions', () => {
  const badCore = structuredClone(readJson(root, MATRIX))
  badCore.entries[0].core = '^0.2.0-rc.5'

  withFixture({ matrix: badCore }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.match(errors[0], /entries\[0\]: core version \^0\.2\.0-rc\.5 is not an exact version/)
  })

  const badUi = structuredClone(readJson(root, MATRIX))
  badUi.entries[1].ui = 'latest'

  withFixture({ matrix: badUi }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.match(errors[0], /entries\[1\]: ui version latest is not an exact version/)
  })
})

test('rejects a matrix with no entry for the contract pair', () => {
  const matrix = structuredClone(readJson(root, MATRIX))
  const contract = baseContract()
  matrix.entries = matrix.entries.filter(
    row => !(row.core === contract.core.version && row.ui === contract.ui.version),
  )

  withFixture({ matrix }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.ok(
      errors[0].includes(
        `no entry records ${contract.core.version} + ${contract.ui.version}`,
      ),
    )
  })
})

test('rejects two conflicting statuses for the same pair and scope', () => {
  const matrix = structuredClone(readJson(root, MATRIX))
  const contract = baseContract()
  const index = matrix.entries.findIndex(
    entry => entry.core === contract.core.version && entry.ui === contract.ui.version,
  )
  assert.notEqual(index, -1)
  matrix.entries.push({ ...structuredClone(matrix.entries[index]), status: 'validated' })

  withFixture({ matrix }, fixtureRoot => {
    const errors = checkContractStructure(fixtureRoot)

    assert.equal(errors.length, 1)
    assert.match(errors[0], /is recorded with status candidate and validated under the same scope/)
  })
})

test('the workflow keeps the offline check credential-free and the online check trusted-only', () => {
  const workflow = readFileSync(
    join(root, '.github/workflows/published-consumer.yml'),
    'utf8',
  )
  const scripts = readJson(root, 'package.json').scripts

  assert.match(
    scripts['check:pair-contract'],
    /check-published-pair-contract\.mjs --offline/,
  )
  assert.match(workflow, /check-published-pair-contract\.mjs --offline/)
  assert.doesNotMatch(workflow, /pull_request_target/)
  assert.doesNotMatch(workflow, /secrets\./)

  const onlineStart = workflow.indexOf('pair-contract-online:')
  assert.ok(onlineStart > 0, 'expected an online pair-contract job')

  const offline = workflow.slice(
    workflow.indexOf('pair-contract-offline:'),
    onlineStart,
  )
  const online = workflow.slice(onlineStart)

  assert.match(offline, /permissions:\n\s+contents: read/)
  assert.match(online, /permissions:\n\s+contents: read/)
  assert.match(
    online,
    /if: github\.event_name == 'workflow_dispatch' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\)/,
  )
  // The online job must be the credentialed-network-free variant: the plain
  // command, not the `--offline` one, and never a pull_request run.
  assert.match(online, /run: node scripts\/checks\/check-published-pair-contract\.mjs(\s|$)/)
  assert.doesNotMatch(online, /--offline/)
})

test('build-info keeps the three identities distinct', () => {
  const info = createBuildInfo({ product: 'ai-workbench' })
  const appCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()

  /*
   * The deployed artifact's schema, which is what every reader verifies.
   *
   * It was `zeus.ecosystem.build-info/v1` for one release cycle. Every image
   * actually serving in the wild carries `zeus.build-info/v1`, and
   * `verifyDeployedBuildInfo` requires exactly that — so the rename made the
   * artifact and its verifier disagree while this assertion kept the build
   * green. The regression is pinned here: a future rename has to change this
   * line and the deployment verifier together.
   */
  assert.equal(info.schema, 'zeus.build-info/v1')
  assert.equal(info.app.commit, appCommit)
  assert.notEqual(info.core.commit, info.app.commit)
  assert.notEqual(info.ui.commit, info.app.commit)
  assert.notEqual(info.core.commit, info.ui.commit)
  assert.equal(info.synthetic, undefined)
})

test('build-info records the lockfile digest', () => {
  const info = createBuildInfo({ product: 'ai-workbench' })

  assert.match(info.lockfileSha256, /^[0-9a-f]{64}$/)
  assert.equal(info.lockfileSha256, lockfileSha256(root))
})

test('build-info fails closed without a contract', () => {
  assert.throws(
    () => createBuildInfo({ product: 'ai-workbench', contract: null }),
    /refusing to produce a release artifact/,
  )
})

test('a synthetic record is marked, and visibly substituted', () => {
  /*
   * The fallback exists for local runs. What makes it safe is that it cannot be
   * mistaken for release evidence: it is flagged, and all three identities
   * collapse to the same value, which no real pair ever does.
   */
  const info = createBuildInfo({ product: 'ai-workbench', contract: null, allowSynthetic: true })

  assert.equal(info.synthetic, true)
  assert.ok(info.syntheticReasons.length > 0)
  assert.equal(info.core.commit, info.app.commit)
  assert.equal(info.ui.commit, info.app.commit)
})

test('rejects an unknown product', () => {
  assert.throws(() => createBuildInfo({ product: 'nope' }), /unknown product/)
})

/*
 * Compares against the contract rather than a literal list. The literal went
 * stale when `playground` was registered, and the same staleness in
 * `build-info.mjs` is what failed that image build at its evidence step.
 */
test('knows exactly the products the contract declares', () => {
  const declaration = JSON.parse(
    readFileSync(join(root, 'infra/contracts/products.json'), 'utf8'),
  )
  const declared = declaration.products
    .map(product => product.productId)
    .sort()

  assert.deepEqual(Object.keys(readProducts(root)).sort(), declared)
  assert.ok(
    declared.length >= 4,
    `expected at least four products, found ${declared.length}`,
  )
})

test('the recorded contract matches what is installed', () => {
  const contract = readContract(root)
  const manifest = readJson(root, 'apps/ai-workbench/package.json')

  for (const [name, version] of Object.entries(manifest.dependencies)) {
    if (name.startsWith('@zeus-web/')) assert.equal(version, contract.ui.version, name)
    if (name.startsWith('@zeus-js/')) {
      assert.equal(version, contract.independent[name] ?? contract.core.version, name)
    }
  }
})
