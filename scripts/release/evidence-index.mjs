/**
 * 发布证据索引生成器（只读）。
 *
 * 本脚本只读取清单引用的产物与报告文件，按字节计算 sha256，并把结果整理成
 * `zeus.release-evidence-index/v1` 索引。它不持有任何凭据、不联网、不发布、
 * 不写回任何输入文件，也绝不把索引自身的摘要写进索引。
 *
 * ## 路径限定
 *
 * 清单内所有 `path` 都是**相对于根目录**（CLI `--root`，默认当前目录）的相对路径：
 * 禁止绝对路径（含盘符）、NUL 字节和任何 `..` 路径段。除词法检查外，还会用
 * `lstat` + `realpath` 校验最终解析结果仍在根目录真实路径之内：指向根目录外的
 * 符号链接、悬空符号链接、经符号链接目录逃逸的路径都会抛出 `EvidenceIndexError`
 * （code = PATH_ESCAPE）。不存在的目标（例如缺失的报告文件）会检查最近的已存在
 * 祖先目录仍位于根目录内。输出路径同样必须解析在根目录内，且不得指向任何输入。
 * 错误信息只带相对标签（如 `artifacts[0].path`），不拼接本机绝对路径或根路径。
 *
 * ## 输入约定（--input manifest.json）
 *
 * ```
 * {
 *   "stage": "candidate" | "registry",
 *   "core":      { "version", "repository", "commit"(40 位小写 hex), "treeSha256", "lockfileSha256" },
 *   "ui":        { "version", "repository", "commit", "candidateCommit", "treeSha256", "lockfileSha256" },
 *   "ecosystem": { "commit", "lockfileSha256" },
 *   "cli":       { "version", "commit", "packageSha256", "published": boolean, "path"?: "相对路径" },
 *   "artifacts": [ { "name", "version", "source", "path", "sha256"?, "integrity"?, "attestation"? } ],
 *   "reports":   [ { "type", "product", "sourceRepo", "commit", "workflow", "runId", "attempt",
 *                    "path", "sha256"?, "generatedAt"? } ],
 *   "requiredReports": [ { "type", "product", "sourceRepo"? } ],   // 可选
 *   "approval": { ... }                                            // 可选，仅引用
 * }
 * ```
 *
 * - `core.repository` / `ui.repository` 与报告 `sourceRepo` 按 **owner/repo** 规范化
 *   匹配（`https://github.com/baicie/zeus.git`、`ssh://github.com/baicie/zeus` 与
 *   `baicie/zeus` 等价；仅 basename 相同的 `evil/zeus` 或 `zeus` 不会命中
 *   `baicie/zeus`）。命中 `core.repository` 时预期 `core.commit`；命中
 *   `ui.repository` 时 `candidate` 阶段预期 `ui.candidateCommit`、`registry`
 *   阶段预期 `ui.commit`。`zeus-ecosystem`（或带 owner 前缀的同名仓库）预期
 *   `ecosystem.commit`；`zeus-cli`（或带 owner 前缀的同名仓库）预期 `cli.commit`；其他来源
 *   视为无法绑定的未知仓库，报告记 `fail`。
 * - `artifacts[].sha256`（可选）是外部声明的期望摘要：与文件字节不符即抛
 *   `DIGEST_MISMATCH`；输出里的 `sha256` 一律由文件字节计算。同一 `name+version`
 *   只保留一条，摘要相同去重、摘要不同抛 `ARTIFACT_CONFLICT`。
 * - `cli.path`（可选）存在时读取该文件计算 `packageSha256`，并与声明的
 *   `packageSha256`（若有）比对；不存在时必须有 64 位 hex 的 `packageSha256`。
 * - `reports[].sha256`（可选）是报告文件的期望摘要，不一致记 `fail`。
 * - 报告文件必须是 JSON 对象：`{ "conclusion": "success" | "failure" | "cancelled" |
 *   "timed_out" | "skipped" | "neutral" | "stale" | "action_required" |
 *   "startup_failure", "commit": 40 位 hex, "generatedAt": ISO-8601, ... }`；
 *   若文件里出现 `runId`/`attempt`/`workflow`/`type`/`product`/`sourceRepo` 或
 *   `generatedAt`，必须与清单条目一致，否则视为冲突记 `fail`。
 * - `approval` 是可选引用：输入缺席（或为 null）时输出不出现该字段，绝不伪造；
 *   带 `path` 时读取该文件计算并记录 `sha256`（已声明则比对），否则原样引用。
 *
 * ## 报告状态规则
 *
 * - `pass`：结论为 `success`、元数据一致、提交等于预期提交、未过期（相对 `now`
 *   不超过 `maxAgeMs`，默认 7 天，且不在未来超过 5 分钟）、摘要校验一致。
 * - `not_run`：报告条目引用的文件不存在（ENOENT），或 `requiredReports` 里的报告
 *   没有任何提交；缺失报告一律记 `not_run`，不会拿更早的成功来补。
 * - `fail`：损坏（无法读取/非 JSON/非对象/字段非法）、过期、与清单或文件元数据
 *   冲突、提交与索引身份不符、摘要篡改、或 `conclusion` 不是 `success`。
 *
 * 同一分组（type+product+sourceRepo+workflow）内先取 `runId` 最大的运行，再取其中
 * `attempt` 最大的尝试；只评估这个最新尝试，**不让较旧的成功覆盖较新的失败**。
 * 最新尝试并列但内容不同视为冲突记 `fail`。`requiredReports` 中未被任何条目覆盖
 * 的报告会生成一条全空字段的 `not_run` 记录。
 *
 * ## 输出约定（`zeus.release-evidence-index/v1`）
 *
 * ```
 * {
 *   "schema": "zeus.release-evidence-index/v1",
 *   "stage": "candidate" | "registry",
 *   "core":      { "version", "repository", "commit", "treeSha256", "lockfileSha256" },
 *   "ui":        { "version", "repository", "commit", "candidateCommit", "treeSha256", "lockfileSha256" },
 *   "ecosystem": { "commit", "lockfileSha256" },
 *   "cli":       { "version", "commit", "packageSha256", "published" },
 *   "artifacts": [ { "name", "version", "source", "sha256", "integrity"?, "attestation"? } ],
 *   "reports":   [ { "type", "product", "sourceRepo", "commit", "workflow", "runId", "attempt",
 *                    "path", "sha256", "generatedAt", "status", "problems"? } ],
 *   "approval"?: { ... }
 * }
 * ```
 *
 * 输出不包含任何自引用摘要（顶层 `sha256`/`digest` 等），`verifyEvidenceIndex`
 * 会拒绝这类字段。
 *
 * ## API
 *
 * - `buildEvidenceIndex(input, { readFile, root, now, maxReportAgeMs, realpath, lstat })`：
 *   输入清单 → 索引对象（`readFile` 接收解析后的绝对路径并返回 Buffer/string，
 *   默认 `fs.readFileSync`；`realpath`/`lstat` 默认 `fs.realpathSync`/`fs.lstatSync`，
 *   供纯函数测试注入）。输入非法、路径逃逸、产物摘要不符/冲突时抛出
 *   `EvidenceIndexError`；报告类问题写入 `reports[].status/problems`。
 * - `verifyEvidenceIndex(index, { root, readFile, now, maxReportAgeMs, requiredReports,
 *   realpath, lstat })`：校验索引结构、摘要格式、产物去重、报告状态与提交绑定；
 *   当传入 `root` 或 `readFile` 时重新读取报告/审批文件重算摘要，并按与 build
 *   相同的规则复核 `conclusion/commit/generatedAt/runId/attempt/type/product/
 *   sourceRepo/workflow`。传入 `requiredReports` 时还会检查每条必需报告仍存在于
 *   `reports[]`（被整行删除的 `not_run` 记录会被发现）。返回 `{ ok, problems }`；
 *   任何 `fail`/`not_run` 报告、过期或损坏证据都会让 `ok` 为 false。
 * - `assertOutputIsNotInput(input, outPath, { root, manifestPath, realpath, lstat })`：
 *   校验输出解析后位于根目录内，且其真实路径不指向清单/产物/报告/cli/审批任一输入
 *   （防止符号链接把索引写到输入上，或自摘要回写）。
 *
 * ## CLI
 *
 * `node scripts/release/evidence-index.mjs --input <manifest.json> --out <evidence-index.json>
 *  [--root <dir>] [--now <ISO|epoch-ms>] [--max-age-ms <ms>]`
 *
 * 退出码：0 = 索引已写出且所有报告 `pass`；1 = 索引已写出但存在 `fail`/`not_run`；
 * 2 = 输入非法、路径逃逸、摘要冲突或写盘失败（不产生索引）。
 */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const EVIDENCE_INDEX_SCHEMA = 'zeus.release-evidence-index/v1'
export const EVIDENCE_INDEX_STAGES = Object.freeze(['candidate', 'registry'])
export const DEFAULT_MAX_REPORT_AGE_MS = 7 * 24 * 60 * 60 * 1000

const FUTURE_SKEW_MS = 5 * 60 * 1000
const FULL_SHA = /^[0-9a-f]{40}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const KNOWN_CONCLUSIONS = new Set([
  'success',
  'failure',
  'cancelled',
  'timed_out',
  'skipped',
  'neutral',
  'stale',
  'action_required',
  'startup_failure',
])
const SELF_DIGEST_KEYS = Object.freeze(['sha256', 'digest', 'selfSha256', 'indexSha256'])
const REPORT_METADATA_FIELDS = Object.freeze(['runId', 'attempt', 'type', 'product', 'sourceRepo', 'workflow'])
const USAGE = [
  '用法: node scripts/release/evidence-index.mjs --input <manifest.json> --out <evidence-index.json> [--root <dir>] [--now <ISO|epoch-ms>] [--max-age-ms <ms>]',
  '',
  '  --input       证据清单（JSON，只读，必填）',
  '  --out         索引输出路径；默认 temp/release/evidence-index.json；不得指向任一输入文件',
  '  --root        清单内相对路径的根目录；默认当前目录',
  '  --now         判定报告是否过期的当前时间（ISO 或 epoch 毫秒）；默认当前时间',
  '  --max-age-ms  报告自 generatedAt 起的最长有效时长（毫秒）；默认 7 天',
  '',
  '退出码: 0 索引已写出且所有报告 status=pass；1 索引已写出但存在 fail/not_run；2 输入非法或写出失败',
].join('\n')

export class EvidenceIndexError extends Error {
  constructor(message, code = 'EVIDENCE_INDEX') {
    super(message)
    this.name = 'EvidenceIndexError'
    this.code = code
  }
}

function fail(message, code = 'INVALID_INPUT') {
  throw new EvidenceIndexError(message, code)
}

function ioCode(error) {
  return typeof error?.code === 'string' ? error.code : 'I/O_FAILURE'
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isReference(value) {
  return isObject(value) || (typeof value === 'string' && value.trim() !== '')
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string`)
  }
  return value
}

function fullCommit(value, label) {
  nonEmptyString(value, label)
  if (!FULL_SHA.test(value)) {
    fail(`${label} must be a full 40-character lowercase hex commit, got ${JSON.stringify(value)}`)
  }
  return value
}

function sha256Value(value, label) {
  nonEmptyString(value, label)
  if (!SHA256_HEX.test(value)) {
    fail(`${label} must be 64 lowercase hex characters, got ${JSON.stringify(value)}`)
  }
  return value
}

function isoTimestamp(value, label) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) {
    fail(`${label} must be an ISO-8601 timestamp with timezone, got ${JSON.stringify(value)}`)
  }
  return value
}

function positiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive integer, got ${JSON.stringify(value)}`)
  }
  return value
}

function normalizeNow(value) {
  const now = value instanceof Date ? value.getTime() : value ?? Date.now()
  if (!Number.isFinite(now)) fail('now must be a finite epoch millisecond timestamp')
  return now
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 词法限定：把清单里的相对路径限定在 root 内，返回绝对路径候选。拒绝绝对路径、
 * 盘符、NUL 与任何 `..` 段。错误信息不包含根路径或本机绝对路径。
 */
export function resolveInsideRoot(root, relativePath, label = 'path') {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    fail(`${label} must be a non-empty relative path inside the root`)
  }
  if (relativePath.includes('\0')) {
    fail(`${label} contains a NUL byte`, 'PATH_ESCAPE')
  }
  if (isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath) || relativePath.startsWith('\\')) {
    fail(`${label} must be a relative path inside the root; absolute paths are not allowed`, 'PATH_ESCAPE')
  }
  if (relativePath.split(/[\\/]+/).includes('..')) {
    fail(`${label} escapes the root via ".."; only paths inside the root are allowed`, 'PATH_ESCAPE')
  }
  const rootAbs = resolve(root)
  const absolute = resolve(rootAbs, relativePath)
  const rel = relative(rootAbs, absolute)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail(`${label} escapes the root`, 'PATH_ESCAPE')
  }
  return absolute
}

function isInsideRealRoot(realRoot, target) {
  const rel = relative(realRoot, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * 真实路径限定：用 lstat + realpath 校验目标最终位于根目录真实路径之内。
 * 目标不存在时向上找到最近存在的祖先目录并校验；悬空符号链接与越界符号链接
 * 一律拒绝。返回读取时使用的已解析路径；错误信息只带相对标签。
 */
function confirmInsideRoot(root, absolute, label, fsOptions = {}) {
  const realpath = fsOptions.realpath ?? realpathSync
  const lstat = fsOptions.lstat ?? lstatSync
  let realRoot
  try {
    realRoot = realpath(resolve(root))
  } catch {
    fail('the root directory is not accessible', 'PATH_ESCAPE')
  }

  const inspect = target => {
    try {
      lstat(target)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
      fail(`${label} could not be inspected (${ioCode(error)})`, 'PATH_ESCAPE')
    }
  }

  if (inspect(absolute)) {
    let realTarget
    try {
      realTarget = realpath(absolute)
    } catch (error) {
      fail(`${label} resolves to an inaccessible or dangling target (${ioCode(error)})`, 'PATH_ESCAPE')
    }
    if (realTarget === realRoot) {
      fail(`${label} must resolve to a path inside the root, not the root directory itself`, 'PATH_ESCAPE')
    }
    if (!isInsideRealRoot(realRoot, realTarget)) {
      fail(`${label} resolves outside the root through a symbolic link or path alias`, 'PATH_ESCAPE')
    }
    return realTarget
  }

  let ancestor = dirname(absolute)
  for (;;) {
    if (inspect(ancestor)) {
      let realAncestor
      try {
        realAncestor = realpath(ancestor)
      } catch (error) {
        fail(`${label} resolves through an inaccessible or dangling ancestor (${ioCode(error)})`, 'PATH_ESCAPE')
      }
      if (!isInsideRealRoot(realRoot, realAncestor)) {
        fail(`${label} resolves outside the root through a symbolic link or path alias`, 'PATH_ESCAPE')
      }
      return resolve(realAncestor, relative(ancestor, absolute))
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) {
      fail(`${label} could not be located inside the root`, 'PATH_ESCAPE')
    }
    ancestor = parent
  }
}

function relativeFromRoot(root, absolute) {
  return relative(resolve(root), absolute).split(sep).join('/')
}

function readBytes(readFile, absolute, label) {
  let value
  try {
    value = readFile(absolute)
  } catch (error) {
    fail(`${label} could not be read (${ioCode(error)})`, 'MISSING_FILE')
  }
  if (value == null) fail(`${label} could not be read (missing)`, 'MISSING_FILE')
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
}

/**
 * 规范化仓库标识为 `owner/repo`（小写）。URL、scp 形式、带 `.git` 后缀都归一，
 * 裸名字保持裸名字；不再退化为仅 basename 匹配。
 */
function repoKey(value) {
  let text = String(value ?? '')
    .trim()
    .replace(/^git\+/, '')
    .replace(/\.git$/i, '')
  const scp = text.match(/^[^@/\s]+@[^:/\s]+:(.+)$/)
  if (scp) {
    text = scp[1]
  } else {
    const url = text.match(/^[a-z][a-z0-9+.-]*:\/\/(.+)$/i)
    if (url) {
      text = url[1].replace(/^[^/]*@/, '')
      const segments = text.split('/').filter(Boolean)
      if (segments.length >= 3) segments.shift()
      text = segments.join('/')
    } else if (/^[^/]+\.[^/]+\//.test(text)) {
      const segments = text.split('/').filter(Boolean)
      if (segments.length >= 3) segments.shift()
      text = segments.join('/')
    }
  }
  const parts = text.split(/[\\/]+/).filter(Boolean)
  return parts.slice(-2).join('/').toLowerCase()
}

function expectedCommitFor(sourceRepo, identity, stage) {
  const key = repoKey(sourceRepo)
  if (key === repoKey(identity.core.repository)) return { role: 'core', commit: identity.core.commit }
  if (key === repoKey(identity.ui.repository)) {
    return { role: 'ui', commit: stage === 'candidate' ? identity.ui.candidateCommit : identity.ui.commit }
  }
  if (key === 'zeus-ecosystem' || key.endsWith('/zeus-ecosystem')) {
    return { role: 'ecosystem', commit: identity.ecosystem.commit }
  }
  if (key === 'zeus-cli' || key.endsWith('/zeus-cli')) {
    return { role: 'cli', commit: identity.cli.commit }
  }
  return null
}

function validateStage(value) {
  if (!EVIDENCE_INDEX_STAGES.includes(value)) {
    fail(`stage must be one of ${EVIDENCE_INDEX_STAGES.join(', ')}, got ${JSON.stringify(value)}`)
  }
  return value
}

function validateCoreUiEcosystem(source) {
  if (!isObject(source)) fail('input manifest must be a JSON object')
  const core = isObject(source.core) ? source.core : fail('core identity is required')
  const ui = isObject(source.ui) ? source.ui : fail('ui identity is required')
  const ecosystem = isObject(source.ecosystem) ? source.ecosystem : fail('ecosystem identity is required')
  return {
    core: {
      version: nonEmptyString(core.version, 'core.version'),
      repository: nonEmptyString(core.repository, 'core.repository'),
      commit: fullCommit(core.commit, 'core.commit'),
      treeSha256: sha256Value(core.treeSha256, 'core.treeSha256'),
      lockfileSha256: sha256Value(core.lockfileSha256, 'core.lockfileSha256'),
    },
    ui: {
      version: nonEmptyString(ui.version, 'ui.version'),
      repository: nonEmptyString(ui.repository, 'ui.repository'),
      commit: fullCommit(ui.commit, 'ui.commit'),
      candidateCommit: fullCommit(ui.candidateCommit, 'ui.candidateCommit'),
      treeSha256: sha256Value(ui.treeSha256, 'ui.treeSha256'),
      lockfileSha256: sha256Value(ui.lockfileSha256, 'ui.lockfileSha256'),
    },
    ecosystem: {
      commit: fullCommit(ecosystem.commit, 'ecosystem.commit'),
      lockfileSha256: sha256Value(ecosystem.lockfileSha256, 'ecosystem.lockfileSha256'),
    },
  }
}

function validateCli(cli) {
  if (!isObject(cli)) fail('cli identity is required')
  if (typeof cli.published !== 'boolean') fail('cli.published must be a boolean')
  return {
    version: nonEmptyString(cli.version, 'cli.version'),
    commit: fullCommit(cli.commit, 'cli.commit'),
    packageSha256: sha256Value(cli.packageSha256, 'cli.packageSha256'),
    published: cli.published,
  }
}

function normalizeCli(input, { root, readFile, fsOptions }) {
  if (!isObject(input)) fail('cli identity is required')
  if (typeof input.published !== 'boolean') fail('cli.published must be a boolean')
  const version = nonEmptyString(input.version, 'cli.version')
  const commit = fullCommit(input.commit, 'cli.commit')
  let packageSha256
  if (input.path !== undefined) {
    const lexical = resolveInsideRoot(root, input.path, 'cli.path')
    const absolute = confirmInsideRoot(root, lexical, 'cli.path', fsOptions)
    const bytes = readBytes(readFile, absolute, 'cli package')
    packageSha256 = sha256Hex(bytes)
    if (input.packageSha256 !== undefined) {
      const declared = sha256Value(input.packageSha256, 'cli.packageSha256')
      if (declared !== packageSha256) {
        fail(
          `cli.packageSha256 ${declared} does not match the digest of cli.path (${packageSha256})`,
          'DIGEST_MISMATCH',
        )
      }
    }
  } else {
    packageSha256 = sha256Value(input.packageSha256, 'cli.packageSha256')
  }
  return { version, commit, packageSha256, published: input.published }
}

function buildArtifacts(list, { root, readFile, fsOptions }) {
  if (list === undefined) return []
  if (!Array.isArray(list)) fail('artifacts must be an array')
  const byKey = new Map()
  list.forEach((entry, index) => {
    const label = `artifacts[${index}]`
    if (!isObject(entry)) fail(`${label} must be an object`)
    const name = nonEmptyString(entry.name, `${label}.name`)
    const version = nonEmptyString(entry.version, `${label}.version`)
    const source = nonEmptyString(entry.source, `${label}.source`)
    const lexical = resolveInsideRoot(root, entry.path, `${label}.path`)
    const absolute = confirmInsideRoot(root, lexical, `${label}.path`, fsOptions)
    const bytes = readBytes(readFile, absolute, `${label} (${name}@${version})`)
    const computed = sha256Hex(bytes)
    if (entry.sha256 !== undefined) {
      const declared = sha256Value(entry.sha256, `${label}.sha256`)
      if (declared !== computed) {
        fail(
          `${name}@${version} declared sha256 ${declared} does not match the artifact bytes (${computed})`,
          'DIGEST_MISMATCH',
        )
      }
    }
    let integrity
    if (entry.integrity !== undefined) integrity = nonEmptyString(entry.integrity, `${label}.integrity`)
    let attestation
    if (entry.attestation !== undefined) {
      if (!isReference(entry.attestation)) {
        fail(`${label}.attestation must be an object or non-empty string`)
      }
      attestation = entry.attestation
    }
    const key = `${name}\u0000${version}`
    const existing = byKey.get(key)
    if (existing) {
      if (existing.sha256 !== computed) {
        fail(
          `conflicting digests for artifact ${name}@${version}: ${existing.sha256} vs ${computed}`,
          'ARTIFACT_CONFLICT',
        )
      }
      return
    }
    byKey.set(key, {
      name,
      version,
      source,
      sha256: computed,
      ...(integrity !== undefined ? { integrity } : {}),
      ...(attestation !== undefined ? { attestation } : {}),
    })
  })
  return [...byKey.values()].sort(
    (left, right) => compareText(left.name, right.name) || compareText(left.version, right.version),
  )
}

function normalizeReportEntries(list, root, fsOptions) {
  if (list === undefined) return []
  if (!Array.isArray(list)) fail('reports must be an array')
  return list.map((entry, index) => {
    const label = `reports[${index}]`
    if (!isObject(entry)) fail(`${label} must be an object`)
    const relativePath = nonEmptyString(entry.path, `${label}.path`)
    const lexical = resolveInsideRoot(root, relativePath, `${label}.path`)
    const absolutePath = confirmInsideRoot(root, lexical, `${label}.path`, fsOptions)
    return {
      type: nonEmptyString(entry.type, `${label}.type`),
      product: nonEmptyString(entry.product, `${label}.product`),
      sourceRepo: nonEmptyString(entry.sourceRepo, `${label}.sourceRepo`),
      commit: fullCommit(entry.commit, `${label}.commit`),
      workflow: nonEmptyString(entry.workflow, `${label}.workflow`),
      runId: positiveInt(entry.runId, `${label}.runId`),
      attempt: positiveInt(entry.attempt, `${label}.attempt`),
      relativePath: relativeFromRoot(root, lexical),
      absolutePath,
      expectedSha256: entry.sha256 === undefined ? null : sha256Value(entry.sha256, `${label}.sha256`),
      declaredGeneratedAt: entry.generatedAt === undefined ? null : isoTimestamp(entry.generatedAt, `${label}.generatedAt`),
    }
  })
}

function normalizeRequiredReports(list) {
  if (list === undefined) return []
  if (!Array.isArray(list)) fail('requiredReports must be an array')
  return list.map((entry, index) => {
    const label = `requiredReports[${index}]`
    if (!isObject(entry)) fail(`${label} must be an object`)
    return {
      type: nonEmptyString(entry.type, `${label}.type`),
      product: nonEmptyString(entry.product, `${label}.product`),
      sourceRepo: entry.sourceRepo === undefined ? null : nonEmptyString(entry.sourceRepo, `${label}.sourceRepo`),
    }
  })
}

function buildApproval(input, { root, readFile, fsOptions }) {
  if (input === undefined || input === null) return null
  if (!isObject(input)) fail('approval must be an object when present')
  const approval = { ...input }
  if (approval.path !== undefined) {
    const lexical = resolveInsideRoot(root, approval.path, 'approval.path')
    const absolute = confirmInsideRoot(root, lexical, 'approval.path', fsOptions)
    const bytes = readBytes(readFile, absolute, 'approval reference')
    const computed = sha256Hex(bytes)
    if (approval.sha256 !== undefined) {
      const declared = sha256Value(approval.sha256, 'approval.sha256')
      if (declared !== computed) {
        fail(`approval.sha256 ${declared} does not match approval.path (${computed})`, 'DIGEST_MISMATCH')
      }
    }
    approval.sha256 = computed
  } else if (approval.sha256 !== undefined) {
    sha256Value(approval.sha256, 'approval.sha256')
  }
  return approval
}

function selectLatestAttempt(bucket) {
  const maxRunId = Math.max(...bucket.map(entry => entry.runId))
  const inRun = bucket.filter(entry => entry.runId === maxRunId)
  const maxAttempt = Math.max(...inRun.map(entry => entry.attempt))
  const latest = inRun.filter(entry => entry.attempt === maxAttempt)
  const first = latest[0]
  const conflicting = latest.find(
    entry =>
      entry.relativePath !== first.relativePath ||
      entry.commit !== first.commit ||
      entry.expectedSha256 !== first.expectedSha256 ||
      entry.declaredGeneratedAt !== first.declaredGeneratedAt,
  )
  return {
    entry: first,
    conflict: conflicting
      ? `conflicting report records for run ${maxRunId} attempt ${maxAttempt} (${latest.map(entry => entry.relativePath).join(', ')})`
      : null,
  }
}

function evaluateReport({ entry, conflict }, ctx) {
  const problems = []
  const base = {
    type: entry.type,
    product: entry.product,
    sourceRepo: entry.sourceRepo,
    commit: entry.commit,
    workflow: entry.workflow,
    runId: entry.runId,
    attempt: entry.attempt,
    path: entry.relativePath,
  }
  if (conflict) problems.push(conflict)
  const expected = expectedCommitFor(entry.sourceRepo, ctx.identity, ctx.stage)
  if (!expected) {
    problems.push(
      `sourceRepo ${JSON.stringify(entry.sourceRepo)} does not name a known source repository (${ctx.identity.core.repository}, ${ctx.identity.ui.repository}, zeus-ecosystem, zeus-cli)`,
    )
  } else if (entry.commit !== expected.commit) {
    problems.push(
      `report commit ${entry.commit} does not match the ${expected.role} commit ${expected.commit} for stage ${ctx.stage}`,
    )
  }

  let bytes
  let missing = false
  let readFailure = null
  try {
    bytes = ctx.readFile(entry.absolutePath)
    if (bytes == null) missing = true
  } catch (error) {
    if (error?.code === 'ENOENT') missing = true
    else readFailure = error
  }
  if (readFailure) {
    problems.push(`report file could not be read (${ioCode(readFailure)})`)
    return { ...base, sha256: null, generatedAt: null, status: 'fail', problems }
  }
  if (missing) {
    if (problems.length > 0) return { ...base, sha256: null, generatedAt: null, status: 'fail', problems }
    return { ...base, sha256: null, generatedAt: null, status: 'not_run', problems: ['report file is missing'] }
  }

  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8')
  const computed = sha256Hex(buffer)
  if (problems.length > 0) {
    return { ...base, sha256: computed, generatedAt: entry.declaredGeneratedAt, status: 'fail', problems }
  }
  if (entry.expectedSha256 && entry.expectedSha256 !== computed) {
    return {
      ...base,
      sha256: computed,
      generatedAt: entry.declaredGeneratedAt,
      status: 'fail',
      problems: [`report digest ${computed} does not match the declared sha256 ${entry.expectedSha256}`],
    }
  }

  let doc
  try {
    doc = JSON.parse(buffer.toString('utf8'))
  } catch {
    return {
      ...base,
      sha256: computed,
      generatedAt: entry.declaredGeneratedAt,
      status: 'fail',
      problems: ['report is not valid JSON'],
    }
  }
  if (!isObject(doc)) {
    return { ...base, sha256: computed, generatedAt: entry.declaredGeneratedAt, status: 'fail', problems: ['report must be a JSON object'] }
  }

  const docProblems = []
  let generatedAt = null
  if (typeof doc.commit !== 'string' || !FULL_SHA.test(doc.commit)) {
    docProblems.push('report file commit must be a full 40-character lowercase hex commit')
  } else if (doc.commit !== entry.commit) {
    docProblems.push(`report file records commit ${doc.commit}, but the manifest entry names ${entry.commit}`)
  }
  if (typeof doc.generatedAt !== 'string' || !ISO_TIMESTAMP.test(doc.generatedAt) || !Number.isFinite(Date.parse(doc.generatedAt))) {
    docProblems.push('report file generatedAt must be an ISO-8601 timestamp with timezone')
  } else {
    generatedAt = doc.generatedAt
    if (entry.declaredGeneratedAt && Date.parse(entry.declaredGeneratedAt) !== Date.parse(doc.generatedAt)) {
      docProblems.push(`report file generatedAt ${doc.generatedAt} conflicts with manifest generatedAt ${entry.declaredGeneratedAt}`)
    }
  }
  if (typeof doc.conclusion !== 'string') {
    docProblems.push('report file conclusion must be a string')
  } else if (!KNOWN_CONCLUSIONS.has(doc.conclusion)) {
    docProblems.push(`report file conclusion ${JSON.stringify(doc.conclusion)} is not a recognized conclusion`)
  }
  for (const field of REPORT_METADATA_FIELDS) {
    if (doc[field] !== undefined && doc[field] !== entry[field]) {
      docProblems.push(`report file ${field} ${JSON.stringify(doc[field])} conflicts with manifest ${field} ${JSON.stringify(entry[field])}`)
    }
  }
  if (docProblems.length > 0) {
    return {
      ...base,
      sha256: computed,
      generatedAt: generatedAt ?? entry.declaredGeneratedAt,
      status: 'fail',
      problems: docProblems,
    }
  }

  if (doc.conclusion !== 'success') {
    return { ...base, sha256: computed, generatedAt, status: 'fail', problems: [`report conclusion is ${doc.conclusion}`] }
  }
  const generatedMs = Date.parse(generatedAt)
  if (generatedMs > ctx.now + FUTURE_SKEW_MS) {
    return { ...base, sha256: computed, generatedAt, status: 'fail', problems: [`report generatedAt ${generatedAt} is in the future`] }
  }
  if (ctx.now - generatedMs > ctx.maxReportAgeMs) {
    return {
      ...base,
      sha256: computed,
      generatedAt,
      status: 'fail',
      problems: [`report generatedAt ${generatedAt} is expired (older than ${ctx.maxReportAgeMs} ms)`],
    }
  }
  return { ...base, sha256: computed, generatedAt, status: 'pass' }
}

function buildReports(entries, requirements, ctx) {
  const groups = new Map()
  for (const entry of entries) {
    const key = [entry.type, entry.product, entry.sourceRepo, entry.workflow].join('\u0000')
    const bucket = groups.get(key)
    if (bucket) bucket.push(entry)
    else groups.set(key, [entry])
  }
  const reports = []
  for (const bucket of groups.values()) {
    reports.push(evaluateReport(selectLatestAttempt(bucket), ctx))
  }
  for (const requirement of requirements) {
    const matched = entries.some(
      entry =>
        entry.type === requirement.type &&
        entry.product === requirement.product &&
        (requirement.sourceRepo === null || entry.sourceRepo === requirement.sourceRepo),
    )
    if (matched) continue
    reports.push({
      type: requirement.type,
      product: requirement.product,
      sourceRepo: requirement.sourceRepo,
      commit: null,
      workflow: null,
      runId: null,
      attempt: null,
      path: null,
      sha256: null,
      generatedAt: null,
      status: 'not_run',
      problems: [`no report was submitted for ${requirement.type}/${requirement.product}`],
    })
  }
  return reports.sort(
    (left, right) =>
      compareText(left.type, right.type) ||
      compareText(left.product, right.product) ||
      compareText(left.sourceRepo ?? '', right.sourceRepo ?? '') ||
      compareText(left.workflow ?? '', right.workflow ?? ''),
  )
}

/**
 * 由输入清单生成证据索引。只读取清单引用的文件，不写盘、不联网。
 */
export function buildEvidenceIndex(input, options = {}) {
  const root = resolve(options.root ?? process.cwd())
  const readFile = options.readFile ?? (file => readFileSync(file))
  const fsOptions = { realpath: options.realpath, lstat: options.lstat }
  const now = normalizeNow(options.now)
  const maxReportAgeMs = options.maxReportAgeMs ?? DEFAULT_MAX_REPORT_AGE_MS
  if (!Number.isFinite(maxReportAgeMs) || maxReportAgeMs <= 0) {
    fail('maxReportAgeMs must be a positive number')
  }
  if (!isObject(input)) fail('input manifest must be a JSON object')
  const stage = validateStage(input.stage)
  const identity = validateCoreUiEcosystem(input)
  const cli = normalizeCli(input.cli, { root, readFile, fsOptions })
  const artifacts = buildArtifacts(input.artifacts, { root, readFile, fsOptions })
  const entries = normalizeReportEntries(input.reports, root, fsOptions)
  const requirements = normalizeRequiredReports(input.requiredReports)
  const approval = buildApproval(input.approval, { root, readFile, fsOptions })
  const reports = buildReports(entries, requirements, {
    identity: { ...identity, cli },
    stage,
    readFile,
    now,
    maxReportAgeMs,
  })
  return {
    schema: EVIDENCE_INDEX_SCHEMA,
    stage,
    core: identity.core,
    ui: identity.ui,
    ecosystem: identity.ecosystem,
    cli,
    artifacts,
    reports,
    ...(approval ? { approval } : {}),
  }
}

/**
 * 校验一个证据索引：字段形状、摘要格式、产物去重、报告状态、提交绑定与新鲜度；
 * 传入 `root` 或 `readFile` 时重新读取报告/审批文件并重算摘要，并按与 build 相同
 * 的规则复核全部报告元数据字段；传入 `requiredReports` 时检查必需报告是否仍存在。
 * 返回 `{ ok, problems }`，不抛异常。
 */
export function verifyEvidenceIndex(index, options = {}) {
  const root = resolve(options.root ?? process.cwd())
  const readFile = options.readFile ?? (file => readFileSync(file))
  const fsOptions = { realpath: options.realpath, lstat: options.lstat }
  const nowValue = options.now ?? Date.now()
  const now = nowValue instanceof Date ? nowValue.getTime() : nowValue
  const maxReportAgeMs = options.maxReportAgeMs ?? DEFAULT_MAX_REPORT_AGE_MS
  const recheckFiles = options.readFile !== undefined || options.root !== undefined
  const problems = []
  const report = message => problems.push(message)

  if (!isObject(index)) return { ok: false, problems: ['index must be a JSON object'] }
  if (index.schema !== EVIDENCE_INDEX_SCHEMA) {
    report(`schema must be ${JSON.stringify(EVIDENCE_INDEX_SCHEMA)}, got ${JSON.stringify(index.schema)}`)
  }
  if (!EVIDENCE_INDEX_STAGES.includes(index.stage)) {
    report(`stage must be one of ${EVIDENCE_INDEX_STAGES.join(', ')}, got ${JSON.stringify(index.stage)}`)
  }
  for (const key of SELF_DIGEST_KEYS) {
    if (key in index) report(`index must not carry a digest of itself (top-level ${key})`)
  }
  if (!Number.isFinite(now)) report('now must be a finite epoch millisecond timestamp')
  if (!Number.isFinite(maxReportAgeMs) || maxReportAgeMs <= 0) report('maxReportAgeMs must be a positive number')

  let identity = null
  try {
    const parts = validateCoreUiEcosystem(index)
    identity = { ...parts, cli: validateCli(index.cli) }
  } catch (error) {
    report(error.message)
  }

  if (!Array.isArray(index.artifacts)) {
    report('artifacts must be an array')
  } else {
    const seen = new Map()
    index.artifacts.forEach((artifact, position) => {
      const label = `artifacts[${position}]`
      if (!isObject(artifact)) {
        report(`${label} must be an object`)
        return
      }
      try {
        nonEmptyString(artifact.name, `${label}.name`)
        nonEmptyString(artifact.version, `${label}.version`)
        nonEmptyString(artifact.source, `${label}.source`)
        sha256Value(artifact.sha256, `${label}.sha256`)
        if (artifact.integrity !== undefined) nonEmptyString(artifact.integrity, `${label}.integrity`)
        if (artifact.attestation !== undefined && !isReference(artifact.attestation)) {
          fail(`${label}.attestation must be an object or non-empty string`)
        }
      } catch (error) {
        report(error.message)
        return
      }
      const key = `${artifact.name}\u0000${artifact.version}`
      const previous = seen.get(key)
      if (previous !== undefined) {
        report(
          `duplicate artifact ${artifact.name}@${artifact.version}` +
            (previous !== artifact.sha256 ? ` with conflicting digests ${previous} and ${artifact.sha256}` : ''),
        )
      } else {
        seen.set(key, artifact.sha256)
      }
    })
  }

  if (!Array.isArray(index.reports)) {
    report('reports must be an array')
  } else {
    const groups = new Set()
    index.reports.forEach((entry, position) => {
      const label = `reports[${position}]`
      if (!isObject(entry)) {
        report(`${label} must be an object`)
        return
      }
      try {
        nonEmptyString(entry.type, `${label}.type`)
        nonEmptyString(entry.product, `${label}.product`)
        nonEmptyString(entry.sourceRepo, `${label}.sourceRepo`)
      } catch (error) {
        report(error.message)
        return
      }
      if (!['pass', 'fail', 'not_run'].includes(entry.status)) {
        report(`${label}.status must be "pass", "fail" or "not_run"`)
        return
      }
      if (entry.status !== 'pass') {
        const detail = Array.isArray(entry.problems) && entry.problems.length > 0 ? `: ${entry.problems.join('; ')}` : ''
        report(`report ${entry.type}/${entry.product} (${entry.sourceRepo}) is ${entry.status}${detail}`)
        return
      }
      const key = [entry.type, entry.product, entry.sourceRepo, entry.workflow].join('\u0000')
      if (groups.has(key)) {
        report(`duplicate report record for ${entry.type}/${entry.product} (${entry.sourceRepo}, ${entry.workflow})`)
      }
      groups.add(key)
      try {
        fullCommit(entry.commit, `${label}.commit`)
        nonEmptyString(entry.workflow, `${label}.workflow`)
        positiveInt(entry.runId, `${label}.runId`)
        positiveInt(entry.attempt, `${label}.attempt`)
        sha256Value(entry.sha256, `${label}.sha256`)
        isoTimestamp(entry.generatedAt, `${label}.generatedAt`)
      } catch (error) {
        report(error.message)
        return
      }
      if (identity) {
        const expected = expectedCommitFor(entry.sourceRepo, identity, index.stage)
        if (!expected) {
          report(`${label}: sourceRepo ${JSON.stringify(entry.sourceRepo)} does not name a known source repository`)
        } else if (entry.commit !== expected.commit) {
          report(
            `${label}: commit ${entry.commit} does not match the expected ${expected.role} commit ${expected.commit} for stage ${index.stage}`,
          )
        }
      }
      const generatedMs = Date.parse(entry.generatedAt)
      if (generatedMs > now + FUTURE_SKEW_MS) {
        report(`${label}: generatedAt is in the future`)
      } else if (now - generatedMs > maxReportAgeMs) {
        report(`${label}: generatedAt is expired (older than ${maxReportAgeMs} ms)`)
      }
      let absolutePath
      try {
        const lexical = resolveInsideRoot(root, entry.path, `${label}.path`)
        absolutePath = recheckFiles ? confirmInsideRoot(root, lexical, `${label}.path`, fsOptions) : lexical
      } catch (error) {
        report(error.message)
        return
      }
      if (!recheckFiles) return
      let bytes
      try {
        bytes = readBytes(readFile, absolutePath, `${label} report file`)
      } catch (error) {
        report(error.message)
        return
      }
      const computed = sha256Hex(bytes)
      if (computed !== entry.sha256) {
        report(`${label}: report file digest ${computed} does not match the index sha256 ${entry.sha256}`)
      }
      let doc
      try {
        doc = JSON.parse(bytes.toString('utf8'))
      } catch {
        report(`${label}: report file is not valid JSON`)
        return
      }
      if (!isObject(doc)) {
        report(`${label}: report file must be a JSON object`)
        return
      }
      if (doc.conclusion !== 'success') {
        report(`${label}: report file conclusion is ${JSON.stringify(doc.conclusion)}, not "success"`)
      }
      if (doc.commit !== entry.commit) {
        report(`${label}: report file commit ${JSON.stringify(doc.commit)} does not match index commit ${entry.commit}`)
      }
      if (doc.generatedAt !== entry.generatedAt) {
        report(`${label}: report file generatedAt ${JSON.stringify(doc.generatedAt)} does not match index generatedAt ${entry.generatedAt}`)
      }
      for (const field of REPORT_METADATA_FIELDS) {
        if (doc[field] !== undefined && doc[field] !== entry[field]) {
          report(`${label}: report file ${field} ${JSON.stringify(doc[field])} conflicts with index ${field} ${JSON.stringify(entry[field])}`)
        }
      }
    })
  }

  if (options.requiredReports !== undefined) {
    let requirements = []
    try {
      requirements = normalizeRequiredReports(options.requiredReports)
    } catch (error) {
      report(error.message)
    }
    const present = Array.isArray(index.reports) ? index.reports : []
    for (const requirement of requirements) {
      const satisfied = present.some(
        entry =>
          isObject(entry) &&
          entry.type === requirement.type &&
          entry.product === requirement.product &&
          (requirement.sourceRepo === null || entry.sourceRepo === requirement.sourceRepo),
      )
      if (!satisfied) {
        report(
          `required report ${requirement.type}/${requirement.product}${requirement.sourceRepo ? ` (${requirement.sourceRepo})` : ''} is missing from the index`,
        )
      }
    }
  }

  if (index.approval !== undefined) {
    if (!isObject(index.approval)) {
      report('approval must be an object when present')
    } else {
      const approval = index.approval
      try {
        if (approval.sha256 !== undefined) sha256Value(approval.sha256, 'approval.sha256')
        if (approval.path !== undefined) {
          const lexical = resolveInsideRoot(root, approval.path, 'approval.path')
          if (approval.sha256 === undefined) {
            report('approval.path requires approval.sha256')
          } else if (recheckFiles) {
            const absolute = confirmInsideRoot(root, lexical, 'approval.path', fsOptions)
            let bytes
            try {
              bytes = readBytes(readFile, absolute, 'approval reference')
            } catch (error) {
              report(error.message)
              return { ok: false, problems }
            }
            const computed = sha256Hex(bytes)
            if (computed !== approval.sha256) {
              report(`approval.path digest ${computed} does not match approval.sha256 ${approval.sha256}`)
            }
          }
        }
      } catch (error) {
        report(error.message)
      }
    }
  }

  return { ok: problems.length === 0, problems }
}

/**
 * 拒绝把索引写回任一输入文件（清单、产物、报告、cli 包、审批引用）。
 * 输出路径与所有输入都经真实路径校验必须位于根目录内；已存在的输出若是符号链接，
 * 其真实目标指向输入或根目录外都会被拒绝。
 */
export function assertOutputIsNotInput(input, outPath, { root = process.cwd(), manifestPath, realpath, lstat } = {}) {
  const rootAbs = resolve(root)
  const fsOptions = { realpath, lstat }
  const outLexical = resolve(outPath)
  const candidates = []
  const addCandidate = (label, relativeOrAbsolute, fromRoot) => {
    const lexical = fromRoot ? resolveInsideRoot(rootAbs, relativeOrAbsolute, label) : resolve(relativeOrAbsolute)
    const confirmed = confirmInsideRoot(rootAbs, lexical, label, fsOptions)
    candidates.push({ label, lexical, confirmed })
  }
  if (manifestPath) addCandidate('input manifest', manifestPath, false)
  if (isObject(input)) {
    if (Array.isArray(input.artifacts)) {
      input.artifacts.forEach((entry, index) => {
        if (isObject(entry) && typeof entry.path === 'string') {
          addCandidate(`artifacts[${index}].path`, entry.path, true)
        }
      })
    }
    if (Array.isArray(input.reports)) {
      input.reports.forEach((entry, index) => {
        if (isObject(entry) && typeof entry.path === 'string') {
          addCandidate(`reports[${index}].path`, entry.path, true)
        }
      })
    }
    if (isObject(input.cli) && typeof input.cli.path === 'string') {
      addCandidate('cli.path', input.cli.path, true)
    }
    if (isObject(input.approval) && typeof input.approval.path === 'string') {
      addCandidate('approval.path', input.approval.path, true)
    }
  }
  const outConfirmed = confirmInsideRoot(rootAbs, outLexical, 'output path', fsOptions)
  const match = candidates.find(candidate => candidate.lexical === outLexical || candidate.confirmed === outConfirmed)
  if (match) {
    throw new EvidenceIndexError(
      `output path is also ${match.label}; refusing to write the index over one of its own inputs`,
      'SELF_REFERENCE',
    )
  }
}

function parseArguments(argv) {
  const args = { input: null, out: null, root: null, now: null, maxAgeMs: null, help: false }
  for (let position = 0; position < argv.length; position += 1) {
    const argument = argv[position]
    if (argument === '--help' || argument === '-h') {
      args.help = true
      continue
    }
    const equals = argument.indexOf('=')
    const flag = equals === -1 ? argument : argument.slice(0, equals)
    const inline = equals === -1 ? null : argument.slice(equals + 1)
    const takeValue = () => {
      if (inline !== null) return inline
      position += 1
      if (position >= argv.length) throw new EvidenceIndexError(`missing value for ${flag}`, 'CLI_USAGE')
      return argv[position]
    }
    switch (flag) {
      case '--input':
        args.input = takeValue()
        break
      case '--out':
        args.out = takeValue()
        break
      case '--root':
        args.root = takeValue()
        break
      case '--now':
        args.now = takeValue()
        break
      case '--max-age-ms':
        args.maxAgeMs = takeValue()
        break
      default:
        throw new EvidenceIndexError('unrecognized argument; use --help for usage', 'CLI_USAGE')
    }
  }
  return args
}

/**
 * CLI 入口。返回退出码：0 全部报告 pass；1 索引已写但存在 fail/not_run；2 失败。
 */
export function main(argv = process.argv.slice(2)) {
  const args = parseArguments(argv)
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!args.input) throw new EvidenceIndexError('--input <manifest.json> is required', 'CLI_USAGE')
  const root = resolve(args.root ?? process.cwd())
  const inputPath = resolve(args.input)
  const outPath = resolve(args.out ?? 'temp/release/evidence-index.json')
  let now = Date.now()
  if (args.now !== null) {
    now = /^-?\d+$/.test(args.now) ? Number(args.now) : Date.parse(args.now)
    if (!Number.isFinite(now)) {
      throw new EvidenceIndexError('--now is not an epoch millisecond or ISO timestamp', 'CLI_USAGE')
    }
  }
  const maxReportAgeMs = args.maxAgeMs === null ? DEFAULT_MAX_REPORT_AGE_MS : Number(args.maxAgeMs)
  if (!Number.isFinite(maxReportAgeMs) || maxReportAgeMs <= 0) {
    throw new EvidenceIndexError('--max-age-ms must be a positive number', 'CLI_USAGE')
  }
  if (outPath === inputPath) {
    throw new EvidenceIndexError(
      '--out must not point at the input manifest: the index cannot replace its own input',
      'SELF_REFERENCE',
    )
  }
  let manifestBytes
  try {
    manifestBytes = readFileSync(inputPath)
  } catch (error) {
    throw new EvidenceIndexError(`input manifest could not be read (${ioCode(error)})`, 'MISSING_FILE')
  }
  let manifest
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new EvidenceIndexError('input manifest is not valid JSON', 'INVALID_INPUT')
  }
  assertOutputIsNotInput(manifest, outPath, { root, manifestPath: inputPath })
  const index = buildEvidenceIndex(manifest, { root, readFile: file => readFileSync(file), now, maxReportAgeMs })
  try {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(index, null, 2)}\n`)
  } catch (error) {
    throw new EvidenceIndexError(`the evidence index could not be written (${ioCode(error)})`, 'MISSING_FILE')
  }
  const counts = { pass: 0, fail: 0, not_run: 0 }
  for (const entry of index.reports) counts[entry.status] += 1
  const summary = {
    out: outPath,
    schema: index.schema,
    stage: index.stage,
    artifacts: index.artifacts.length,
    reports: counts,
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  return counts.fail + counts.not_run === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`evidence-index: ${error?.message ?? error}\n`)
    process.exitCode = 2
  }
}
