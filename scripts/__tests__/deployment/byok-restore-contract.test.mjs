/**
 * The BYOK restore must run the deployment, not a lookalike, and must say what
 * it measured.
 *
 * These are source checks rather than a Docker rehearsal: the rehearsal needs a
 * daemon, the baseline image, a browser and a Linux AMD64 host for E3. What is
 * checked here is the contract that makes such a run meaningful — production
 * compose, an isolated project, the three read assertions, the fresh negative
 * control and the report fields that keep local mechanism and E3 separate.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { checkReport } from '../../deployment/release-evidence.mjs'

const root = process.cwd()
const read = file => readFileSync(join(root, file), 'utf8')

const restore = read('scripts/deployment/restore-byok-baseline.mjs')
const verify = read('apps/ai-workbench/scripts/checks/verify-byok-restore.ts')
const byok = read('apps/ai-workbench/scripts/checks/check-ai-workbench-byok.ts')

describe('the BYOK restore runs through the production compose', () => {
  test('starts, stops and recreates the workbench with docker compose', () => {
    assert.match(
      restore,
      /sh\(\s*'docker'\s*,\s*\[\s*'compose',\s*'--project-name',\s*projectName,\s*'-f',\s*composeFile,\s*\.\.\.args\s*\]/,
    )
    assert.match(restore, /compose\(\s*\['up',\s*'-d',\s*'--wait',\s*'--wait-timeout',\s*'120'\s*\]\s*\)/)
    assert.match(restore, /compose\(\s*\['down',\s*'--remove-orphans'\s*\]\s*\)/)
  })

  test('does not launch the workbench with docker run', () => {
    assert.doesNotMatch(restore, /['"]docker['"]\s*,\s*\[\s*['"]run['"]/)
  })

  test('uses an isolated project and does not borrow the production port or project name', () => {
    assert.match(restore, /const projectName = `zeus-byok-restore-\$\{process\.pid\}`/)
    assert.match(
      restore,
      /const port = Number\(process\.env\.ZEUS_BYOK_RESTORE_PORT \?\? 18193\)/,
    )
    assert.match(restore, /ZEUS_AI_WORKBENCH_PORT: String\(port\)/)
    assert.match(restore, /ZEUS_AI_WORKBENCH_ENV_FILE: '\/dev\/null'/)
    assert.doesNotMatch(restore, /\b8083\b/)
    assert.doesNotMatch(restore, /\bzeus-ai-workbench\b/)
  })
})

describe('the restore report keeps mechanism and E3 separate', () => {
  test('contains the environment, qualification, E3, fresh and mechanism fields', () => {
    assert.match(restore, /kind:\s*'CURRENT_VERSION_RESTORE'/)
    assert.match(restore, /notA:\s*'cross-version rehearsal'/)
    assert.match(restore, /\benvironment:\s*runtime\.environment/)
    assert.match(restore, /\blinuxAmd64Qualified:\s*runtime\.linuxAmd64Qualified/)
    assert.match(restore, /^\s*e3Status,\s*$/m)
    assert.match(restore, /\bfreshProfile:\s*persistenceResults\.fresh/)
    assert.match(restore, /mechanism:\s*'production-compose'/)
  })

  test('qualifies E3 only on linux/amd64 after the local mechanism passes', () => {
    assert.match(
      restore,
      /runtime\.linuxAmd64Qualified\s*&&\s*passed\s*\?\s*'QUALIFIED'\s*:\s*'ENVIRONMENT_BLOCKED'/,
    )
  })
})

describe('the browser restore check', () => {
  test('read requires vault, thread and providerProfile together', () => {
    assert.match(
      verify,
      /ok:\s*checked\.vault\s*&&\s*checked\.thread\s*&&\s*checked\.providerProfile/,
    )
    assert.match(verify, /const checked = \{ vault, thread, providerProfile \}/)
  })

  test('fresh is a conclusive negative control for all three facts', () => {
    assert.match(
      verify,
      /ok:\s*conclusive\s*&&\s*!checked\.vault\s*&&\s*!checked\.thread\s*&&\s*!checked\.providerProfile/,
    )
  })
})

describe('the BYOK storage leak check', () => {
  test('includes document.cookie in the scan', () => {
    assert.match(byok, /checked\.add\('document\.cookie'\)/)
    assert.match(byok, /document\.cookie\.includes\(needle\)/)
  })
})

describe('the current-version restore evidence gate', () => {
  const report = overrides => ({
    schema: 'zeus.ecosystem.byok-restore/v1',
    kind: 'CURRENT_VERSION_RESTORE',
    passed: true,
    browserPersistence: { ran: true },
    environment: { platform: 'linux', arch: 'x64', docker: { platform: 'linux', arch: 'amd64' } },
    linuxAmd64Qualified: true,
    e3Status: 'QUALIFIED',
    ...overrides,
  })

  const check = content => {
    const root = mkdtempSync(join(tmpdir(), 'zeus-byok-evidence-'))
    try {
      writeFileSync(join(root, 'restore.json'), JSON.stringify(content))
      return checkReport({
        id: 'current-version-restore',
        path: 'restore.json',
        root,
        entry: { verdict: 'PASS' },
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  test('accepts the qualification where the restore writes it', () => {
    assert.deepEqual(check(report()), [])
  })

  test('refuses a local run that only claims E3 in the environment block', () => {
    const local = report({
      linuxAmd64Qualified: false,
      e3Status: 'ENVIRONMENT_BLOCKED',
      environment: {
        platform: 'darwin',
        arch: 'arm64',
        docker: { platform: 'linux', arch: 'arm64' },
        linuxAmd64Qualified: true,
      },
    })
    const problems = check(local)
    assert.ok(problems.some(problem => /Linux AMD64/.test(problem)), problems.join('; '))
  })
})
