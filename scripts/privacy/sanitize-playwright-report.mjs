#!/usr/bin/env node
/**
 * Redacts absolute filesystem paths from a Playwright JSON report before it is
 * scanned and uploaded.
 *
 * Playwright records absolute rootDir and file paths, which are useful for a
 * local trace but are also local machine facts. Paths under --root become
 * relative paths; home-directory paths become <home>/...; other absolute paths
 * keep only their basename under <abs>/... . The raw report and every removed
 * path are never printed or written to metadata; only SHA-256 digests and a
 * redaction count are recorded.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_REPORT_BYTES = 64 * 1024 * 1024
const MAX_DEPTH = 256
const META_SCHEMA = 'zeus.ecosystem.privacy-sanitized-report/v1'

class SanitizeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SanitizeError'
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function rootPosix(root) {
  return resolve(root).split(sep).join('/').replace(/\/+$/u, '')
}

function sanitizeSinglePath(token, root) {
  const normalized = token.replace(/\\/gu, '/')
  const windows = /^[A-Za-z]:\//u.test(normalized)
  const segments = normalized.split('/').filter(Boolean)

  if (!windows && root) {
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      if (normalized === root) return '.'
      return normalized.slice(root.length + 1) || '.'
    }
  }

  if (windows) {
    if (segments.length >= 2 && segments[1].toLowerCase() === 'users') {
      return ['<home>', ...segments.slice(3)].join('/')
    }
    return `<abs>/${segments.at(-1) ?? ''}`
  }

  if (segments.length >= 2 && (segments[0] === 'Users' || segments[0] === 'home')) {
    return ['<home>', ...segments.slice(2)].join('/')
  }
  if (segments.length >= 1 && segments[0] === 'root') {
    return ['<home>', ...segments.slice(1)].join('/')
  }
  return `<abs>/${segments.at(-1) ?? ''}`
}

export function sanitizeString(text, root) {
  let count = 0
  let result = text.replace(/file:\/\/[^\s"'`<>()]+/gu, match => {
    count++
    return sanitizeSinglePath(match.slice('file://'.length), root)
  })
  result = result.replace(
    /(?<![\w./:-])(?:[A-Za-z]:[\\/][^\s"'`<>()]+|\/[^\s"'`<>()]+)/gu,
    match => {
      count++
      return sanitizeSinglePath(match, root)
    },
  )
  return { text: result, count }
}

function sanitizeValue(value, root, state, depth) {
  if (depth > MAX_DEPTH) {
    throw new SanitizeError('报告嵌套超过上限')
  }
  if (typeof value === 'string') {
    const { text, count } = sanitizeString(value, root)
    state.redactedPaths += count
    return text
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeValue(item, root, state, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    const output = {}
    for (const [key, child] of Object.entries(value)) {
      const { text: sanitizedKey, count: keyCount } = sanitizeString(key, root)
      state.redactedPaths += keyCount
      output[sanitizedKey] = sanitizeValue(child, root, state, depth + 1)
    }
    return output
  }
  return value
}

export function sanitizePlaywrightReport(text, options = {}) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SanitizeError('报告 JSON 解析失败')
  }
  const root = rootPosix(options.root ?? process.cwd())
  const state = { redactedPaths: 0 }
  const sanitized = sanitizeValue(parsed, root, state, 0)
  const outputText = `${JSON.stringify(sanitized, null, 2)}\n`
  return {
    text: outputText,
    redactedPaths: state.redactedPaths,
  }
}

function parseArgs(argv) {
  const positional = []
  let metadata
  let root = process.cwd()
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--metadata' || argument === '--root') {
      index++
      const value = argv[index]
      if (!value) throw new SanitizeError('缺少参数值')
      if (argument === '--metadata') metadata = value
      else root = value
      continue
    }
    if (argument === '--help' || argument === '-h') {
      return { help: true }
    }
    if (argument.startsWith('-')) {
      throw new SanitizeError('未知参数')
    }
    positional.push(argument)
  }
  if (positional.length !== 2) {
    throw new SanitizeError('需要输入与输出路径')
  }
  if (resolve(positional[0]) === resolve(positional[1])) {
    throw new SanitizeError('输入与输出路径不能相同')
  }
  return { input: positional[0], output: positional[1], metadata, root }
}

export function run(argv, io = { stdout: console.log, stderr: console.error }) {
  try {
    const options = parseArgs(argv)
    if (options.help) {
      io.stdout('用法: node scripts/privacy/sanitize-playwright-report.mjs <输入.json> <输出.json> [--metadata <元数据.json>] [--root <根目录>]\n')
      return 0
    }
    let buffer
    try {
      buffer = readFileSync(options.input)
    } catch {
      throw new SanitizeError('无法读取报告')
    }
    if (buffer.length > MAX_REPORT_BYTES) {
      throw new SanitizeError('报告超过大小上限')
    }
    const sourceText = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    const result = sanitizePlaywrightReport(sourceText, { root: options.root })
    const outputBuffer = Buffer.from(result.text, 'utf8')
    try {
      writeFileSync(options.output, outputBuffer)
    } catch {
      throw new SanitizeError('无法写入报告')
    }
    const sourceSha256 = sha256(buffer)
    const sanitizedSha256 = sha256(outputBuffer)
    if (options.metadata) {
      const metadata = {
        schema: META_SCHEMA,
        sourceSha256,
        sanitizedSha256,
        sanitizedBytes: outputBuffer.length,
        redactedPaths: result.redactedPaths,
      }
      try {
        writeFileSync(options.metadata, `${JSON.stringify(metadata, null, 2)}\n`)
      } catch {
        throw new SanitizeError('无法写入元数据')
      }
    }
    io.stdout(
      `[privacy] 报告已脱敏: ${result.redactedPaths} 处绝对路径，sha256 ${sanitizedSha256}\n`,
    )
    return 0
  } catch (error) {
    const message =
      error instanceof SanitizeError && !/[\r\n]/u.test(error.message)
        ? error.message
        : '报告脱敏失败'
    io.stderr(`[privacy] 拒绝: ${message}\n`)
    return 1
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = run(process.argv.slice(2))
}
