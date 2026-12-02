/**
 * A release preflight judges each product against its own build inputs.
 *
 * ## The two defects this pins
 *
 * `sourceVerdict` compared every `apps/*` path for every product, so an AI
 * Workbench edit marked the Playground and Admin images stale. And
 * `preflightRelease` required every selected product's evidence to name one
 * source commit, although the four products have independent release
 * histories. Both made `--all` and single-unit publication refuse a state
 * that was actually complete.
 *
 * The fixture builds a real git history and a fake `docker` daemon: preflight
 * reads both, and stubbing either one would remove the thing under test.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { preflightRelease } from '../release/publish-preflight.mjs'

const PLAYGROUND_ID = `sha256:${'1'.repeat(64)}`
const ADMIN_ID = `sha256:${'2'.repeat(64)}`

const cleanups = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function write(root, relativePath, content) {
  const file = join(root, relativePath)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function git(root, args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

function commit(root, message) {
  git(root, ['add', '-A'])
  git(root, ['commit', '--quiet', '--message', message])
  return git(root, ['rev-parse', 'HEAD'])
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'zeus-publish-preflight-'))
  const bin = mkdtempSync(join(tmpdir(), 'zeus-publish-preflight-bin-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  cleanups.push(() => rmSync(bin, { recursive: true, force: true }))
  git(root, ['init', '--quiet'])

  write(root, 'package.json', '{"name":"fixture","private":true}\n')
  write(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n')
  write(root, 'pnpm-workspace.yaml', 'packages: []\n')
  write(
    root,
    'infra/contracts/products.json',
    JSON.stringify(
      {
        schema: 'zeus.ecosystem.products/v1',
        products: [
          {
            productId: 'playground',
            appPath: 'apps/playground',
            dockerfile: 'apps/playground/Dockerfile',
            deploymentUnit: 'playground',
          },
          {
            productId: 'admin',
            appPath: 'apps/admin',
            dockerfile: 'apps/admin/Dockerfile',
            deploymentUnit: 'admin',
          },
        ],
        deploymentUnits: {
          playground: { products: ['playground'], order: ['playground'] },
          admin: { products: ['admin'], order: ['admin'] },
        },
      },
      null,
      2,
    ),
  )
  write(
    root,
    'infra/contracts/published-pair.json',
    JSON.stringify({
      core: { version: '1.0.0', commit: 'a'.repeat(40) },
      ui: { version: '1.0.0', commit: 'b'.repeat(40) },
    }),
  )

  for (const product of ['playground', 'admin']) {
    write(root, `apps/${product}/Dockerfile`, 'FROM scratch\n')
    write(root, `apps/${product}/src/main.ts`, `export const product = ${JSON.stringify(product)}\n`)
  }
  write(root, 'docs/notes.md', 'base\n')
  const base = commit(root, 'base')

  write(root, 'docs/notes.md', 'release one\n')
  const first = commit(root, 'docs one')
  write(root, 'docs/notes.md', 'release two\n')
  const second = commit(root, 'docs two')
  write(root, 'docs/notes.md', 'release three\n')
  const head = commit(root, 'docs three')

  const lockfileSha256 = createHash('sha256').update(execFileSync('cat', [join(root, 'pnpm-lock.yaml')])).digest('hex')

  const evidence = (product, appCommit, imageId) =>
    JSON.stringify(
      {
        schema: 'zeus.ecosystem.delivery-evidence/v1',
        product,
        appCommit,
        lockfileSha256,
        imageId,
        platform: 'linux/amd64',
        dimensions: { BUILD_PASS: 'PASS' },
        platformValidation: [{ platform: 'linux/amd64', build: 'PASS' }],
      },
      null,
      2,
    )

  write(root, 'temp/deploy/local/image-playground.json', evidence('playground', first, PLAYGROUND_ID))
  write(root, 'temp/deploy/local/image-admin.json', evidence('admin', second, ADMIN_ID))

  const docker = join(bin, 'docker')
  writeFileSync(
    docker,
    `#!/bin/sh
case "$*" in
  *zeus-playground:publish*) id="${PLAYGROUND_ID}"; rev="${first}" ;;
  *zeus-admin:publish*) id="${ADMIN_ID}"; rev="${second}" ;;
  *) exit 1 ;;
esac
printf '{"Id":"%s","Os":"linux","Architecture":"amd64","Config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}\\n' "$id" "$rev"
`,
  )
  chmodSync(docker, 0o755)

  return { root, bin, base, first, second, head, lockfileSha256 }
}

function withFixture(body) {
  const repo = fixture()
  const previous = process.env.PATH
  process.env.PATH = `${repo.bin}:${previous}`
  try {
    return body(repo)
  } finally {
    process.env.PATH = previous
  }
}

describe('preflight scope', () => {
  it('accepts products whose evidence names different equivalent commits', () => {
    withFixture(repo => {
      const result = preflightRelease({
        root: repo.root,
        commit: repo.head,
        lockfileSha256: repo.lockfileSha256,
        products: ['playground', 'admin'],
        dirtyPaths: [' M apps/ai-workbench/src/main.ts'],
      })

      assert.equal(result.ok, true, result.problems.concat(result.products.flatMap(entry => entry.problems)).join('; '))
      assert.ok(!result.problems.some(problem => /disagree about the source commit/.test(problem)))
      assert.equal(result.products[0].evidence.appCommit, repo.first)
      assert.equal(result.products[1].evidence.appCommit, repo.second)
    })
  })

  it('refuses only the product whose own build input changed', () => {
    withFixture(repo => {
      write(repo.root, 'apps/playground/src/main.ts', 'export const product = "changed"\n')
      const changed = commit(repo.root, 'playground source')

      const result = preflightRelease({
        root: repo.root,
        commit: changed,
        lockfileSha256: repo.lockfileSha256,
        products: ['playground', 'admin'],
      })
      const playground = result.products.find(entry => entry.product === 'playground')
      const admin = result.products.find(entry => entry.product === 'admin')

      assert.equal(result.ok, false)
      assert.equal(playground.ok, false)
      assert.ok(playground.problems.some(problem => /build input/.test(problem)), playground.problems.join('; '))
      assert.equal(admin.ok, true, admin.problems.join('; '))
    })
  })
})
