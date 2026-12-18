/**
 * 证据索引生成器测试。
 *
 * 覆盖：输出字段与设计一致、路径逃逸（含符号链接）、摘要篡改、跨提交报告拒绝、
 * 缺失报告 not_run、旧成功不覆盖新失败、产物去重与冲突、缺席审批不伪造、verify
 * 复核全部报告元数据与必需报告、owner/repo 规范化、以及 CLI 在临时目录生成索引
 * 且不修改输入、不把索引写到输入文件上、错误信息不含根绝对路径。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'

import {
  assertOutputIsNotInput,
  buildEvidenceIndex,
  EVIDENCE_INDEX_SCHEMA,
  EvidenceIndexError,
  verifyEvidenceIndex,
} from '../release/evidence-index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = resolve(HERE, '../release/evidence-index.mjs')

const CORE_COMMIT = 'a'.repeat(40)
const UI_COMMIT = 'b'.repeat(40)
const UI_CANDIDATE = 'c'.repeat(40)
const ECO_COMMIT = 'd'.repeat(40)
const CLI_COMMIT = 'e'.repeat(40)
const OTHER_COMMIT = 'f'.repeat(40)
const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const REPORT_TIME = '2026-12-07T11:00:00.000Z'

const sha = text => createHash('sha256').update(text).digest('hex')

function identities() {
  return {
    core: {
      version: '0.2.0-rc.9',
      repository: 'baicie/zeus',
      commit: CORE_COMMIT,
      treeSha256: sha('core-tree'),
      lockfileSha256: sha('core-lock'),
    },
    ui: {
      version: '0.2.0-rc.9',
      repository: 'baicie/zeus-ui',
      commit: UI_COMMIT,
      candidateCommit: UI_CANDIDATE,
      treeSha256: sha('ui-tree'),
      lockfileSha256: sha('ui-lock'),
    },
    ecosystem: { commit: ECO_COMMIT, lockfileSha256: sha('eco-lock') },
    cli: { version: '0.2.0-rc.9', commit: CLI_COMMIT, packageSha256: sha('cli-package'), published: false },
  }
}

function manifest(overrides = {}) {
  return { stage: 'candidate', ...identities(), artifacts: [], reports: [], ...overrides }
}

function reportDoc(overrides = {}) {
  return JSON.stringify({ conclusion: 'success', commit: ECO_COMMIT, generatedAt: REPORT_TIME, ...overrides })
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'zeus-evidence-index-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (relativePath, content) => {
    const file = join(root, relativePath)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  return { root, write }
}

function reportEntry(type, path, overrides = {}) {
  return {
    type,
    product: 'admin',
    sourceRepo: 'zeus-ecosystem',
    commit: ECO_COMMIT,
    workflow: 'ci',
    runId: 10,
    attempt: 1,
    path,
    ...overrides,
  }
}

describe('evidence index generator', () => {
  test('输出字段与设计一致，摘要来自文件字节', t => {
    const { root, write } = workspace(t)
    const coreBytes = 'core-tarball-bytes'
    const uiBytes = 'ui-tarball-bytes'
    write('artifacts/core.tgz', coreBytes)
    write('artifacts/ui.tgz', uiBytes)
    const reportText = reportDoc({ runId: 100, attempt: 2, workflow: 'release', type: 'unit', product: 'ecosystem', sourceRepo: 'zeus-ecosystem' })
    write('reports/unit.json', reportText)
    const input = manifest({
      artifacts: [
        {
          name: '@zeus/core',
          version: '0.2.0-rc.9',
          source: 'npm',
          path: 'artifacts/core.tgz',
          sha256: sha(coreBytes),
          integrity: 'sha512-AAAA',
        },
        {
          name: '@zeus/ui',
          version: '0.2.0-rc.9',
          source: 'registry',
          path: 'artifacts/ui.tgz',
          attestation: { kind: 'sigstore', bundle: 'attestations/ui.json' },
        },
      ],
      reports: [
        {
          type: 'unit',
          product: 'ecosystem',
          sourceRepo: 'zeus-ecosystem',
          commit: ECO_COMMIT,
          workflow: 'release',
          runId: 100,
          attempt: 2,
          path: 'reports/unit.json',
        },
      ],
    })

    const index = buildEvidenceIndex(input, { root, now: NOW })

    assert.deepEqual(Object.keys(index), ['schema', 'stage', 'core', 'ui', 'ecosystem', 'cli', 'artifacts', 'reports'])
    assert.equal(index.schema, EVIDENCE_INDEX_SCHEMA)
    assert.equal(index.schema, 'zeus.release-evidence-index/v1')
    assert.equal(index.stage, 'candidate')
    assert.deepEqual(Object.keys(index.core), ['version', 'repository', 'commit', 'treeSha256', 'lockfileSha256'])
    assert.deepEqual(Object.keys(index.ui), ['version', 'repository', 'commit', 'candidateCommit', 'treeSha256', 'lockfileSha256'])
    assert.deepEqual(Object.keys(index.ecosystem), ['commit', 'lockfileSha256'])
    assert.deepEqual(Object.keys(index.cli), ['version', 'commit', 'packageSha256', 'published'])
    assert.equal(index.core.commit.length, 40)
    assert.equal(index.ui.commit.length, 40)
    assert.equal(index.ui.candidateCommit, UI_CANDIDATE)
    assert.equal(index.cli.published, false)
    assert.equal('approval' in index, false)

    assert.equal(index.artifacts.length, 2)
    const coreArtifact = index.artifacts.find(artifact => artifact.name === '@zeus/core')
    assert.deepEqual(coreArtifact, {
      name: '@zeus/core',
      version: '0.2.0-rc.9',
      source: 'npm',
      sha256: sha(coreBytes),
      integrity: 'sha512-AAAA',
    })
    const uiArtifact = index.artifacts.find(artifact => artifact.name === '@zeus/ui')
    assert.equal(uiArtifact.sha256, sha(uiBytes))
    assert.deepEqual(uiArtifact.attestation, { kind: 'sigstore', bundle: 'attestations/ui.json' })
    assert.equal('path' in uiArtifact, false)

    const [report] = index.reports
    assert.deepEqual(Object.keys(report), [
      'type',
      'product',
      'sourceRepo',
      'commit',
      'workflow',
      'runId',
      'attempt',
      'path',
      'sha256',
      'generatedAt',
      'status',
    ])
    assert.equal(report.status, 'pass')
    assert.equal(report.sha256, sha(reportText))
    assert.equal(report.path, 'reports/unit.json')
    assert.equal(report.generatedAt, REPORT_TIME)

    assert.deepEqual(verifyEvidenceIndex(index, { root, now: NOW }), { ok: true, problems: [] })
  })

  test('绝对路径与 .. 逃逸在读取前被拒绝', () => {
    const calls = []
    const readFile = file => {
      calls.push(file)
      throw new Error('readFile must not be called for rejected paths')
    }
    const expectEscape = (input, pattern) =>
      assert.throws(
        () => buildEvidenceIndex(input, { root: '/virtual/root', readFile }),
        error => error instanceof EvidenceIndexError && error.code === 'PATH_ESCAPE' && pattern.test(error.message),
      )

    expectEscape(
      manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: '/etc/passwd' }] }),
      /absolute/,
    )
    expectEscape(
      manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: '../outside.tgz' }] }),
      /escapes the root/,
    )
    expectEscape(
      manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'a/../../outside.tgz' }] }),
      /escapes the root/,
    )
    expectEscape(
      manifest({
        reports: [
          {
            type: 'unit',
            product: 'admin',
            sourceRepo: 'zeus-ecosystem',
            commit: ECO_COMMIT,
            workflow: 'ci',
            runId: 1,
            attempt: 1,
            path: 'reports/../../outside.json',
          },
        ],
      }),
      /escapes the root/,
    )
    expectEscape(manifest({ cli: { ...identities().cli, path: '/tmp/cli.tgz' } }), /absolute/)
    expectEscape(manifest({ approval: { kind: 'design-review', path: '../approval.json' } }), /escapes the root/)
    assert.equal(calls.length, 0, 'escape paths must be rejected before any read')
  })

  test('符号链接逃逸根目录被拒绝，根内符号链接可用，错误信息不泄露根路径', t => {
    const { root, write } = workspace(t)
    const outsideDir = mkdtempSync(join(tmpdir(), 'zeus-evidence-outside-'))
    t.after(() => rmSync(outsideDir, { recursive: true, force: true }))
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 'outside-secret')
    write('artifacts/real.tgz', 'inside-bytes')
    write('manifest.json', JSON.stringify(manifest()))
    symlinkSync(outsideFile, join(root, 'artifacts', 'escape.tgz'))
    symlinkSync(join(root, 'artifacts', 'real.tgz'), join(root, 'artifacts', 'alias.tgz'))
    symlinkSync(outsideDir, join(root, 'linked-reports'))
    symlinkSync(outsideFile, join(root, 'approval-escape.json'))
    symlinkSync(join(root, 'artifacts', 'real.tgz'), join(root, 'out-link.json'))
    symlinkSync(outsideFile, join(root, 'out-escape.json'))

    const expectEscape = (action, pattern) => {
      try {
        action()
        assert.fail('expected a path escape error')
      } catch (error) {
        assert.ok(error instanceof EvidenceIndexError, String(error))
        assert.equal(error.code, 'PATH_ESCAPE')
        assert.match(error.message, pattern)
        assert.equal(error.message.includes(root), false, 'error must not contain the workspace root')
        assert.equal(error.message.includes(outsideDir), false, 'error must not contain the outside directory')
      }
    }

    expectEscape(
      () =>
        buildEvidenceIndex(
          manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/escape.tgz' }] }),
          { root, now: NOW },
        ),
      /symbolic link or path alias/,
    )
    expectEscape(
      () => buildEvidenceIndex(manifest({ reports: [reportEntry('unit', 'linked-reports/unit.json')] }), { root, now: NOW }),
      /symbolic link or path alias/,
    )
    expectEscape(
      () => buildEvidenceIndex(manifest({ approval: { kind: 'design', path: 'approval-escape.json' } }), { root, now: NOW }),
      /symbolic link or path alias/,
    )
    expectEscape(
      () =>
        assertOutputIsNotInput(
          manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/real.tgz' }] }),
          join(root, 'out-escape.json'),
          { root },
        ),
      /symbolic link or path alias/,
    )

    const linkedArtifact = buildEvidenceIndex(
      manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/alias.tgz' }] }),
      { root, now: NOW },
    )
    assert.equal(linkedArtifact.artifacts[0].sha256, sha('inside-bytes'))

    try {
      assertOutputIsNotInput(
        manifest({ artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/real.tgz' }] }),
        join(root, 'out-link.json'),
        { root, manifestPath: join(root, 'manifest.json') },
      )
      assert.fail('expected a self-reference error')
    } catch (error) {
      assert.ok(error instanceof EvidenceIndexError, String(error))
      assert.equal(error.code, 'SELF_REFERENCE')
      assert.equal(error.message.includes(root), false, 'error must not contain the workspace root')
    }
  })

  test('摘要篡改不会被记成通过', t => {
    const { root, write } = workspace(t)
    write('artifacts/core.tgz', 'real-artifact-bytes')
    write('cli.tgz', 'real-cli-bytes')
    write('approval.json', '{"approved":true}')

    const badArtifact = manifest({
      artifacts: [
        {
          name: '@zeus/core',
          version: '0.2.0-rc.9',
          source: 'npm',
          path: 'artifacts/core.tgz',
          sha256: sha('claimed-bytes'),
        },
      ],
    })
    assert.throws(
      () => buildEvidenceIndex(badArtifact, { root, now: NOW }),
      error =>
        error instanceof EvidenceIndexError &&
        error.code === 'DIGEST_MISMATCH' &&
        /does not match/.test(error.message) &&
        !error.message.includes(root),
    )

    const badCli = manifest({ cli: { ...identities().cli, path: 'cli.tgz', packageSha256: sha('other-cli') } })
    assert.throws(
      () => buildEvidenceIndex(badCli, { root, now: NOW }),
      error => error.code === 'DIGEST_MISMATCH' && !error.message.includes(root),
    )

    const badApproval = manifest({ approval: { kind: 'design-review', path: 'approval.json', sha256: sha('other') } })
    assert.throws(
      () => buildEvidenceIndex(badApproval, { root, now: NOW }),
      error => error.code === 'DIGEST_MISMATCH' && !error.message.includes(root),
    )

    write('reports/unit.json', reportDoc({ runId: 7, attempt: 1, workflow: 'ci' }))
    const wrongDeclared = manifest({
      reports: [
        {
          type: 'unit',
          product: 'ecosystem',
          sourceRepo: 'zeus-ecosystem',
          commit: ECO_COMMIT,
          workflow: 'ci',
          runId: 7,
          attempt: 1,
          path: 'reports/unit.json',
          sha256: sha('different-report'),
        },
      ],
    })
    const failed = buildEvidenceIndex(wrongDeclared, { root, now: NOW })
    assert.equal(failed.reports[0].status, 'fail')
    assert.match(failed.reports[0].problems.join(';'), /digest/)

    const good = manifest({
      reports: [
        {
          type: 'unit',
          product: 'ecosystem',
          sourceRepo: 'zeus-ecosystem',
          commit: ECO_COMMIT,
          workflow: 'ci',
          runId: 7,
          attempt: 1,
          path: 'reports/unit.json',
        },
      ],
    })
    const index = buildEvidenceIndex(good, { root, now: NOW })
    assert.equal(index.reports[0].status, 'pass')
    write('reports/unit.json', reportDoc({ runId: 7, attempt: 1, workflow: 'ci', tampered: true }))
    const verified = verifyEvidenceIndex(index, { root, now: NOW })
    assert.equal(verified.ok, false)
    assert.ok(verified.problems.some(problem => /digest/.test(problem)))
  })

  test('跨提交报告被拒绝（按 stage 绑定 core/ui/ecosystem/cli 提交）', t => {
    const { root, write } = workspace(t)
    write('reports/eco-wrong.json', reportDoc({ commit: OTHER_COMMIT }))
    write('reports/ui-candidate.json', reportDoc({ commit: UI_CANDIDATE }))
    write('reports/ui-release.json', reportDoc({ commit: UI_COMMIT }))
    write('reports/unknown.json', reportDoc({ commit: OTHER_COMMIT }))
    write('reports/file-conflict.json', reportDoc({ commit: UI_COMMIT }))
    write('reports/eco-ok.json', reportDoc({ commit: ECO_COMMIT }))

    const entry = (type, sourceRepo, commit, path) => reportEntry(type, path, { sourceRepo, commit })

    const input = manifest({
      reports: [
        entry('eco-wrong', 'zeus-ecosystem', OTHER_COMMIT, 'reports/eco-wrong.json'),
        entry('ui-candidate', 'baicie/zeus-ui', UI_CANDIDATE, 'reports/ui-candidate.json'),
        entry('ui-release', 'baicie/zeus-ui', UI_COMMIT, 'reports/ui-release.json'),
        entry('unknown', 'some-other-repo', OTHER_COMMIT, 'reports/unknown.json'),
        entry('file-conflict', 'zeus-ecosystem', ECO_COMMIT, 'reports/file-conflict.json'),
        entry('eco-ok', 'zeus-ecosystem', ECO_COMMIT, 'reports/eco-ok.json'),
      ],
    })

    const candidate = buildEvidenceIndex(input, { root, now: NOW })
    const candidateByType = Object.fromEntries(candidate.reports.map(report => [report.type, report]))
    assert.equal(candidateByType['eco-wrong'].status, 'fail')
    assert.match(candidateByType['eco-wrong'].problems.join(';'), /does not match the ecosystem commit/)
    assert.equal(candidateByType['ui-candidate'].status, 'pass')
    assert.equal(candidateByType['ui-release'].status, 'fail')
    assert.match(candidateByType['ui-release'].problems.join(';'), /does not match the ui commit/)
    assert.equal(candidateByType.unknown.status, 'fail')
    assert.match(candidateByType.unknown.problems.join(';'), /does not name a known source repository/)
    assert.equal(candidateByType['file-conflict'].status, 'fail')
    assert.match(candidateByType['file-conflict'].problems.join(';'), /records commit/)
    assert.equal(candidateByType['eco-ok'].status, 'pass')
    assert.equal(verifyEvidenceIndex(candidate, { root, now: NOW }).ok, false)

    const registry = buildEvidenceIndex({ ...input, stage: 'registry' }, { root, now: NOW })
    const registryByType = Object.fromEntries(registry.reports.map(report => [report.type, report]))
    assert.equal(registryByType['ui-release'].status, 'pass')
    assert.equal(registryByType['ui-candidate'].status, 'fail')
  })

  test('repo 标识按 owner/repo 规范化匹配，basename 不能冒充', t => {
    const { root, write } = workspace(t)
    write('reports/core.json', reportDoc({ commit: CORE_COMMIT }))
    write('reports/ui.json', reportDoc({ commit: UI_CANDIDATE }))

    const matched = buildEvidenceIndex(
      manifest({
        reports: [
          reportEntry('core-pkg', 'reports/core.json', { sourceRepo: 'baicie/zeus', commit: CORE_COMMIT }),
          reportEntry('ui-pkg', 'reports/ui.json', { sourceRepo: 'baicie/zeus-ui', commit: UI_CANDIDATE }),
        ],
      }),
      { root, now: NOW },
    )
    assert.deepEqual(matched.reports.map(report => report.status), ['pass', 'pass'])

    const impostors = buildEvidenceIndex(
      manifest({
        reports: [
          reportEntry('evil-core', 'reports/core.json', { sourceRepo: 'evil/zeus', commit: CORE_COMMIT }),
          reportEntry('bare-core', 'reports/core.json', { sourceRepo: 'zeus', commit: CORE_COMMIT }),
          reportEntry('evil-ui', 'reports/ui.json', { sourceRepo: 'evil/zeus-ui', commit: UI_CANDIDATE }),
          reportEntry('bare-ui', 'reports/ui.json', { sourceRepo: 'zeus-ui', commit: UI_CANDIDATE }),
        ],
      }),
      { root, now: NOW },
    )
    assert.equal(impostors.reports.length, 4)
    for (const report of impostors.reports) {
      assert.equal(report.status, 'fail', `${report.type} must not bind to a basename-only match`)
      assert.match(report.problems.join(';'), /does not name a known source repository/)
    }

    const normalized = buildEvidenceIndex(
      manifest({
        core: { ...identities().core, repository: 'https://github.com/baicie/zeus.git' },
        ui: { ...identities().ui, repository: ['git', '@', 'github.com:baicie/zeus-ui.git'].join('') },
        reports: [
          reportEntry('core-url', 'reports/core.json', {
            sourceRepo: ['git', '@', 'github.com:baicie/zeus.git'].join(''),
            commit: CORE_COMMIT,
          }),
          reportEntry('ui-url', 'reports/ui.json', {
            sourceRepo: 'https://github.com/baicie/zeus-ui',
            commit: UI_CANDIDATE,
          }),
        ],
      }),
      { root, now: NOW },
    )
    assert.deepEqual(normalized.reports.map(report => report.status), ['pass', 'pass'])
  })

  test('缺失报告记 not_run，损坏、过期、冲突、失败记 fail', t => {
    const { root, write } = workspace(t)
    write('reports/corrupt.json', '{not json')
    write('reports/expired.json', reportDoc({ generatedAt: '2026-11-01T00:00:00.000Z' }))
    write('reports/failed.json', reportDoc({ conclusion: 'failure' }))
    write('reports/conflict.json', reportDoc({ runId: 999 }))
    write('reports/future.json', reportDoc({ generatedAt: '2026-12-08T00:00:00.000Z' }))

    const input = manifest({
      reports: [
        reportEntry('corrupt', 'reports/corrupt.json'),
        reportEntry('expired', 'reports/expired.json'),
        reportEntry('failed', 'reports/failed.json'),
        reportEntry('conflict', 'reports/conflict.json'),
        reportEntry('future', 'reports/future.json'),
        reportEntry('missing', 'reports/missing.json'),
      ],
      requiredReports: [{ type: 'visual', product: 'admin', sourceRepo: 'zeus-ecosystem' }],
    })

    const index = buildEvidenceIndex(input, { root, now: NOW })
    const byType = Object.fromEntries(index.reports.map(report => [report.type, report]))

    assert.equal(byType.corrupt.status, 'fail')
    assert.match(byType.corrupt.problems.join(';'), /valid JSON/)
    assert.equal(byType.corrupt.sha256, sha('{not json'))

    assert.equal(byType.expired.status, 'fail')
    assert.match(byType.expired.problems.join(';'), /expired/)

    assert.equal(byType.failed.status, 'fail')
    assert.match(byType.failed.problems.join(';'), /conclusion is failure/)

    assert.equal(byType.conflict.status, 'fail')
    assert.match(byType.conflict.problems.join(';'), /conflicts with manifest runId/)

    assert.equal(byType.future.status, 'fail')
    assert.match(byType.future.problems.join(';'), /future/)

    assert.equal(byType.missing.status, 'not_run')
    assert.equal(byType.missing.sha256, null)
    assert.equal(byType.missing.generatedAt, null)
    assert.match(byType.missing.problems.join(';'), /missing/)

    assert.equal(byType.visual.status, 'not_run')
    assert.equal(byType.visual.path, null)
    assert.equal(byType.visual.commit, null)
    assert.equal(byType.visual.sha256, null)
    assert.equal(byType.visual.generatedAt, null)

    const verified = verifyEvidenceIndex(index, { root, now: NOW })
    assert.equal(verified.ok, false)
    assert.ok(verified.problems.some(problem => /is fail/.test(problem)))
    assert.ok(verified.problems.some(problem => /is not_run/.test(problem)))
  })

  test('同一 run 取最新 attempt，较旧的成功不能覆盖较新的失败', t => {
    const { root, write } = workspace(t)
    write('reports/a1.json', reportDoc({ conclusion: 'success', runId: 100, attempt: 1 }))
    write('reports/a2.json', reportDoc({ conclusion: 'failure', runId: 100, attempt: 2 }))
    write('reports/b1.json', reportDoc({ conclusion: 'failure', runId: 200, attempt: 1 }))
    write('reports/b2.json', reportDoc({ conclusion: 'success', runId: 200, attempt: 2 }))
    write('reports/c1.json', reportDoc({ conclusion: 'success', runId: 300, attempt: 1 }))
    write('reports/c2.json', reportDoc({ conclusion: 'failure', runId: 301, attempt: 1 }))
    write('reports/tie.json', reportDoc({ conclusion: 'success', runId: 400, attempt: 1 }))
    write('reports/tie2.json', reportDoc({ conclusion: 'failure', runId: 400, attempt: 1 }))

    const entry = (type, runId, attempt, path) => reportEntry(type, path, { runId, attempt })
    const input = manifest({
      reports: [
        entry('unit-a', 100, 1, 'reports/a1.json'),
        entry('unit-a', 100, 2, 'reports/a2.json'),
        entry('unit-b', 200, 1, 'reports/b1.json'),
        entry('unit-b', 200, 2, 'reports/b2.json'),
        entry('unit-c', 300, 1, 'reports/c1.json'),
        entry('unit-c', 301, 1, 'reports/c2.json'),
        entry('unit-tie', 400, 1, 'reports/tie.json'),
        entry('unit-tie', 400, 1, 'reports/tie2.json'),
      ],
    })

    const index = buildEvidenceIndex(input, { root, now: NOW })
    const byType = Object.fromEntries(index.reports.map(report => [report.type, report]))
    assert.equal(index.reports.length, 4)

    assert.equal(byType['unit-a'].attempt, 2)
    assert.equal(byType['unit-a'].status, 'fail')
    assert.match(byType['unit-a'].problems.join(';'), /conclusion is failure/)

    assert.equal(byType['unit-b'].attempt, 2)
    assert.equal(byType['unit-b'].status, 'pass')

    assert.equal(byType['unit-c'].runId, 301)
    assert.equal(byType['unit-c'].status, 'fail')

    assert.equal(byType['unit-tie'].status, 'fail')
    assert.match(byType['unit-tie'].problems.join(';'), /conflicting report records/)
  })

  test('产物按 name+version 去重，冲突摘要报错', t => {
    const { root, write } = workspace(t)
    write('artifacts/a.tgz', 'same-bytes')
    write('artifacts/a-copy.tgz', 'same-bytes')
    write('artifacts/b.tgz', 'other-bytes')

    const input = manifest({
      artifacts: [
        { name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/a.tgz' },
        { name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/a-copy.tgz' },
        { name: '@zeus/core', version: '1.0.1', source: 'npm', path: 'artifacts/a.tgz' },
      ],
    })
    const index = buildEvidenceIndex(input, { root, now: NOW })
    assert.equal(index.artifacts.length, 2)
    assert.deepEqual(
      index.artifacts.map(artifact => `${artifact.name}@${artifact.version}`),
      ['@zeus/core@1.0.0', '@zeus/core@1.0.1'],
    )
    assert.equal(index.artifacts[0].sha256, sha('same-bytes'))

    const conflict = manifest({
      artifacts: [
        { name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/a.tgz' },
        { name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/b.tgz' },
      ],
    })
    assert.throws(
      () => buildEvidenceIndex(conflict, { root, now: NOW }),
      error =>
        error instanceof EvidenceIndexError &&
        error.code === 'ARTIFACT_CONFLICT' &&
        error.message.includes(sha('same-bytes')) &&
        error.message.includes(sha('other-bytes')) &&
        !error.message.includes(root),
    )
  })

  test('缺席审批不伪造，存在时原样引用并校验摘要', t => {
    const { root, write } = workspace(t)
    const without = buildEvidenceIndex(manifest(), { root, now: NOW })
    assert.equal('approval' in without, false)
    assert.equal(JSON.stringify(without).includes('approval'), false)

    const nullApproval = buildEvidenceIndex(manifest({ approval: null }), { root, now: NOW })
    assert.equal('approval' in nullApproval, false)

    write('approval.json', '{"approved":true,"by":"release-owner"}')
    const withFile = buildEvidenceIndex(
      manifest({ approval: { kind: 'design-review', id: 'APR-1', path: 'approval.json' } }),
      { root, now: NOW },
    )
    assert.deepEqual(withFile.approval, {
      kind: 'design-review',
      id: 'APR-1',
      path: 'approval.json',
      sha256: sha('{"approved":true,"by":"release-owner"}'),
    })

    const referenceOnly = buildEvidenceIndex(
      manifest({ approval: { kind: 'design-review', id: 'APR-2' } }),
      { root, now: NOW },
    )
    assert.deepEqual(referenceOnly.approval, { kind: 'design-review', id: 'APR-2' })
    assert.equal('sha256' in referenceOnly.approval, false)

    assert.deepEqual(verifyEvidenceIndex(withFile, { root, now: NOW }), { ok: true, problems: [] })
    write('approval.json', '{"approved":false}')
    const tampered = verifyEvidenceIndex(withFile, { root, now: NOW })
    assert.equal(tampered.ok, false)
    assert.ok(tampered.problems.some(problem => /approval/.test(problem)))
  })

  test('verifyEvidenceIndex 校验 schema、自身摘要、跨提交与非 pass 报告', t => {
    const { root, write } = workspace(t)
    write('reports/eco.json', reportDoc({ runId: 9, attempt: 1, workflow: 'ci' }))
    const input = manifest({
      reports: [reportEntry('unit', 'reports/eco.json', { runId: 9, attempt: 1, workflow: 'ci' })],
    })
    const index = buildEvidenceIndex(input, { root, now: NOW })
    assert.deepEqual(verifyEvidenceIndex(index, { root, now: NOW }), { ok: true, problems: [] })

    const wrongSchema = { ...index, schema: 'zeus.release-evidence-index/v2' }
    assert.equal(verifyEvidenceIndex(wrongSchema, { root, now: NOW }).ok, false)

    const selfDigest = { ...index, sha256: sha('index') }
    const selfResult = verifyEvidenceIndex(selfDigest)
    assert.equal(selfResult.ok, false)
    assert.ok(selfResult.problems.some(problem => /digest of itself/.test(problem)))

    const crossCommit = structuredClone(index)
    crossCommit.reports[0].commit = OTHER_COMMIT
    const crossResult = verifyEvidenceIndex(crossCommit, { root, now: NOW })
    assert.equal(crossResult.ok, false)
    assert.ok(crossResult.problems.some(problem => /does not match/.test(problem)))

    const nonPass = structuredClone(index)
    nonPass.reports[0].status = 'fail'
    nonPass.reports[0].problems = ['conclusion is failure']
    const nonPassResult = verifyEvidenceIndex(nonPass, { root, now: NOW })
    assert.equal(nonPassResult.ok, false)
    assert.ok(nonPassResult.problems.some(problem => /is fail/.test(problem)))

    const stale = structuredClone(index)
    stale.reports[0].generatedAt = '2026-11-01T00:00:00.000Z'
    const staleResult = verifyEvidenceIndex(stale, { root, now: NOW })
    assert.equal(staleResult.ok, false)
    assert.ok(staleResult.problems.some(problem => /expired/.test(problem)))

    const duplicate = structuredClone(index)
    duplicate.artifacts = [
      { name: '@zeus/core', version: '1.0.0', source: 'npm', sha256: sha('a') },
      { name: '@zeus/core', version: '1.0.0', source: 'npm', sha256: sha('b') },
    ]
    const duplicateResult = verifyEvidenceIndex(duplicate, { root, now: NOW })
    assert.equal(duplicateResult.ok, false)
    assert.ok(duplicateResult.problems.some(problem => /duplicate artifact/.test(problem)))
  })

  test('verifyEvidenceIndex 复核报告文件全部元数据字段', t => {
    const { root, write } = workspace(t)
    const doc = {
      conclusion: 'success',
      commit: ECO_COMMIT,
      generatedAt: REPORT_TIME,
      runId: 10,
      attempt: 1,
      type: 'unit',
      product: 'admin',
      sourceRepo: 'zeus-ecosystem',
      workflow: 'ci',
    }
    write('reports/unit.json', JSON.stringify(doc))
    const input = manifest({ reports: [reportEntry('unit', 'reports/unit.json')] })
    const index = buildEvidenceIndex(input, { root, now: NOW })
    assert.deepEqual(verifyEvidenceIndex(index, { root, now: NOW }), { ok: true, problems: [] })

    const tamperings = {
      runId: { runId: 11 },
      attempt: { attempt: 2 },
      type: { type: 'other' },
      product: { product: 'other' },
      sourceRepo: { sourceRepo: 'zeus-cli' },
      workflow: { workflow: 'other' },
    }
    for (const [field, change] of Object.entries(tamperings)) {
      const text = JSON.stringify({ ...doc, ...change })
      write('reports/unit.json', text)
      const forged = structuredClone(index)
      forged.reports[0].sha256 = sha(text)
      const result = verifyEvidenceIndex(forged, { root, now: NOW })
      assert.equal(result.ok, false, `tampered ${field} must be detected`)
      assert.ok(
        result.problems.some(problem => problem.includes(`${field} `) && /conflicts with index/.test(problem)),
        `problems should report ${field}: ${result.problems.join('; ')}`,
      )
    }
  })

  test('verifyEvidenceIndex 发现必需报告记录被整行删除', t => {
    const { root, write } = workspace(t)
    write('reports/unit.json', reportDoc({ runId: 10, attempt: 1, workflow: 'ci' }))
    const requiredReports = [
      { type: 'unit', product: 'admin', sourceRepo: 'zeus-ecosystem' },
      { type: 'visual', product: 'admin', sourceRepo: 'zeus-ecosystem' },
    ]
    const input = manifest({ reports: [reportEntry('unit', 'reports/unit.json')], requiredReports })
    const index = buildEvidenceIndex(input, { root, now: NOW })
    assert.equal(index.reports.find(report => report.type === 'visual').status, 'not_run')

    const before = verifyEvidenceIndex(index, { root, now: NOW, requiredReports })
    assert.equal(before.ok, false)
    assert.ok(before.problems.some(problem => /is not_run/.test(problem)))
    assert.equal(before.problems.some(problem => /missing from the index/.test(problem)), false)

    const deleted = structuredClone(index)
    deleted.reports = deleted.reports.filter(report => report.type !== 'visual')
    const result = verifyEvidenceIndex(deleted, { root, now: NOW, requiredReports })
    assert.equal(result.ok, false)
    assert.ok(
      result.problems.some(problem => /required report visual\/admin .* is missing from the index/.test(problem)),
      result.problems.join('; '),
    )

    const satisfied = verifyEvidenceIndex(deleted, {
      root,
      now: NOW,
      requiredReports: [{ type: 'unit', product: 'admin', sourceRepo: 'zeus-ecosystem' }],
    })
    assert.deepEqual(satisfied, { ok: true, problems: [] })
  })

  test('buildEvidenceIndex 可注入 readFile/realpath/lstat，不触碰文件系统', () => {
    const root = '/virtual/release-root'
    const reportText = reportDoc({ runId: 1, attempt: 1, workflow: 'ci' })
    const artifactPath = resolve(root, 'artifacts/core.tgz')
    const reportPath = resolve(root, 'reports/unit.json')
    const files = new Map([
      [artifactPath, Buffer.from('core-bytes')],
      [reportPath, reportText],
    ])
    const existing = new Set([root])
    for (const key of files.keys()) {
      let current = key
      while (current !== root && current !== dirname(current)) {
        existing.add(current)
        current = dirname(current)
      }
    }
    const readFile = file => {
      if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return files.get(file)
    }
    const realpath = target => target
    const lstat = target => {
      if (existing.has(target)) return { isSymbolicLink: () => false }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }
    const input = manifest({
      artifacts: [{ name: '@zeus/core', version: '1.0.0', source: 'npm', path: 'artifacts/core.tgz' }],
      reports: [
        {
          type: 'unit',
          product: 'ecosystem',
          sourceRepo: 'zeus-ecosystem',
          commit: ECO_COMMIT,
          workflow: 'ci',
          runId: 1,
          attempt: 1,
          path: 'reports/unit.json',
        },
      ],
    })
    const index = buildEvidenceIndex(input, { root, readFile, realpath, lstat, now: NOW })
    assert.equal(index.artifacts[0].sha256, sha('core-bytes'))
    assert.equal(index.reports[0].status, 'pass')
    assert.equal(index.reports[0].sha256, sha(reportText))

    assert.throws(
      () =>
        buildEvidenceIndex(
          manifest({ reports: [reportEntry('unit', 'linked/../../unit.json')] }),
          { root, readFile, realpath, lstat, now: NOW },
        ),
      error => error instanceof EvidenceIndexError && error.code === 'PATH_ESCAPE',
    )
  })

  test('CLI 在临时目录生成索引且不修改输入，拒绝写到输入文件或符号链接输出', t => {
    const { root, write } = workspace(t)
    const outsideDir = mkdtempSync(join(tmpdir(), 'zeus-evidence-outside-'))
    t.after(() => rmSync(outsideDir, { recursive: true, force: true }))
    write('artifacts/core.tgz', 'core-bytes')
    const reportText = reportDoc({ runId: 55, attempt: 1, workflow: 'release', type: 'unit', product: 'ecosystem', sourceRepo: 'zeus-ecosystem' })
    write('reports/unit.json', reportText)
    const input = manifest({
      artifacts: [
        {
          name: '@zeus/core',
          version: '0.2.0-rc.9',
          source: 'npm',
          path: 'artifacts/core.tgz',
          sha256: sha('core-bytes'),
        },
      ],
      reports: [
        {
          type: 'unit',
          product: 'ecosystem',
          sourceRepo: 'zeus-ecosystem',
          commit: ECO_COMMIT,
          workflow: 'release',
          runId: 55,
          attempt: 1,
          path: 'reports/unit.json',
        },
      ],
    })
    const inputFile = write('manifest.json', JSON.stringify(input))
    const inputPaths = ['manifest.json', 'artifacts/core.tgz', 'reports/unit.json']
    const snapshots = new Map(inputPaths.map(path => [path, readFileSync(join(root, path))]))
    const outFile = join(root, 'out', 'evidence-index.json')
    const run = (out = outFile) =>
      spawnSync(process.execPath, [CLI, '--input', inputFile, '--out', out, '--root', root, '--now', String(NOW)], {
        encoding: 'utf8',
      })

    const first = run()
    assert.equal(first.status, 0, first.stderr)
    const summary = JSON.parse(first.stdout)
    assert.equal(summary.out, outFile)
    assert.equal(summary.schema, EVIDENCE_INDEX_SCHEMA)
    assert.deepEqual(summary.reports, { pass: 1, fail: 0, not_run: 0 })

    const indexBytes = readFileSync(outFile, 'utf8')
    const index = JSON.parse(indexBytes)
    assert.equal(index.schema, 'zeus.release-evidence-index/v1')
    assert.equal(index.reports[0].status, 'pass')
    assert.equal('sha256' in index, false)
    assert.deepEqual(verifyEvidenceIndex(index, { root, now: NOW }), { ok: true, problems: [] })
    for (const path of inputPaths) {
      assert.deepEqual(readFileSync(join(root, path)), snapshots.get(path), `${path} must not be modified`)
    }

    const second = run()
    assert.equal(second.status, 0, second.stderr)
    assert.equal(readFileSync(outFile, 'utf8'), indexBytes, 'index must not embed a digest of itself')

    const overArtifact = run(join(root, 'artifacts/core.tgz'))
    assert.equal(overArtifact.status, 2)
    assert.match(overArtifact.stderr, /refusing to write/)
    assert.equal(overArtifact.stderr.includes(root), false, 'error output must not contain the workspace root')
    assert.deepEqual(readFileSync(join(root, 'artifacts/core.tgz')), snapshots.get('artifacts/core.tgz'))

    const overManifest = run(inputFile)
    assert.equal(overManifest.status, 2)
    assert.match(overManifest.stderr, /input manifest/)
    assert.equal(overManifest.stderr.includes(root), false, 'error output must not contain the workspace root')
    assert.equal(readFileSync(inputFile, 'utf8'), snapshots.get('manifest.json').toString('utf8'))

    const linkedOut = join(root, 'out', 'linked-index.json')
    symlinkSync(join(root, 'artifacts/core.tgz'), linkedOut)
    const overLink = run(linkedOut)
    assert.equal(overLink.status, 2)
    assert.match(overLink.stderr, /refusing to write/)
    assert.equal(overLink.stderr.includes(root), false, 'error output must not contain the workspace root')
    assert.deepEqual(readFileSync(join(root, 'artifacts/core.tgz')), snapshots.get('artifacts/core.tgz'))

    const escapedTarget = join(outsideDir, 'escaped.json')
    const escapedLink = join(root, 'out', 'escaped-link.json')
    symlinkSync(escapedTarget, escapedLink)
    const overEscape = run(escapedLink)
    assert.equal(overEscape.status, 2)
    assert.equal(overEscape.stderr.includes(root), false, 'error output must not contain the workspace root')
    assert.equal(overEscape.stderr.includes(outsideDir), false, 'error output must not contain the outside directory')
    assert.equal(existsSync(escapedTarget), false, 'escaped output must not be created')

    write(
      'reports/unit.json',
      reportDoc({
        runId: 55,
        attempt: 1,
        workflow: 'release',
        type: 'unit',
        product: 'ecosystem',
        sourceRepo: 'zeus-ecosystem',
        conclusion: 'failure',
      }),
    )
    const failedOut = join(root, 'out', 'failed-index.json')
    const failed = run(failedOut)
    assert.equal(failed.status, 1, failed.stderr)
    const failedIndex = JSON.parse(readFileSync(failedOut, 'utf8'))
    assert.equal(failedIndex.reports[0].status, 'fail')
  })
})
