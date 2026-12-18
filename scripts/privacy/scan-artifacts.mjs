#!/usr/bin/env node
/**
 * Scans uploadable artifacts for privacy leaks.
 *
 * The Git hook in check.mjs only sees tracked diffs. This scanner looks at the
 * bytes that are about to be uploaded: npm tarballs, source maps, static site
 * text, JSON/text reports, log tails and PNG/JPEG text metadata.
 *
 * It never prints, returns or embeds a matched value. Findings carry only a
 * category and a location. Every input is SHA-256 hashed before scanning and
 * can be checked against expected digests; mismatches and conflicting
 * expectations abort before any content is inspected.
 *
 * Tar archives are parsed in memory. Nothing is extracted to disk, so no
 * temporary directory can be left behind inside the repository.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { crc32, inflateRawSync, inflateSync } from 'node:zlib'

import { classifySensitive, normalize, sanitizeText } from './rules.mjs'

export const DEFAULT_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxArchiveBytes: 256 * 1024 * 1024,
  maxMemberBytes: 64 * 1024 * 1024,
  maxMembers: 10_000,
  maxLogTailBytes: 1024 * 1024,
  maxMetadataBytes: 16 * 1024 * 1024,
  maxJsonDepth: 256,
  maxChunks: 100_000,
})

const ARCHIVE_EXT = /\.(?:tgz|tar\.gz)$/i
const TAR_EXT = /\.tar$/i
const LOG_EXT = /\.log$/i
const MAP_EXT = /\.map$/i
const JSON_EXT = /\.json$/i
const PNG_EXT = /\.png$/i
const JPEG_EXT = /\.jpe?g$/i
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const XMP_PREFIX = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1')
const XMP_EXT_PREFIX = Buffer.from(
  'http://ns.adobe.com/xmp/extension/\0',
  'latin1',
)
const EXIF_PREFIX = Buffer.from('Exif\0\0', 'latin1')
const PHOTOSHOP_PREFIX = Buffer.from('Photoshop 3.0\0', 'latin1')

export class ScanError extends Error {
  constructor(kind, category, location) {
    super(category)
    this.name = 'ScanError'
    this.kind = kind
    this.category = category
    this.location = location
  }
}

function safeLocation(location, terms) {
  if (typeof location !== 'string' || location.length === 0) {
    return '未知位置'
  }
  return classifySensitive(sanitizeText(location), terms)
    ? '位置已隐去'
    : location
}

function hit(ctx, category, location) {
  throw new ScanError('finding', category, safeLocation(location, ctx.terms))
}

function reject(ctx, reason, location) {
  throw new ScanError('rejection', reason, safeLocation(location, ctx.terms))
}

function gitLocalSetting(key, cwd) {
  const result = spawnSync(
    'git',
    ['config', '--local', '--default', '', '--get', `privacy.${key}`],
    { cwd, encoding: 'utf8' },
  )
  if (result.status !== 0 || typeof result.stdout !== 'string') return ''
  return result.stdout.trim()
}

function readTermsFile(file, cwd) {
  let text
  try {
    text = readFileSync(resolve(cwd, file), 'utf8')
  } catch {
    throw new ScanError('rejection', '本机敏感词表不可读取', '配置')
  }
  const terms = text.split(/\r?\n/).map(normalize).filter(Boolean)
  if (terms.length === 0) {
    throw new ScanError('rejection', '本机敏感词表为空', '配置')
  }
  return terms
}

function validateLimits(options) {
  const limits = { ...DEFAULT_LIMITS }
  for (const [key, value] of Object.entries(options.limits ?? {})) {
    if (!(key in DEFAULT_LIMITS)) {
      throw new ScanError('rejection', '未知的扫描上限', '参数')
    }
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ScanError('rejection', '扫描上限参数无效', '参数')
    }
    limits[key] = value
  }
  return limits
}

function createContext(options) {
  const cwd = options.cwd ?? process.cwd()
  const limits = validateLimits(options)
  let terms
  if (Array.isArray(options.terms)) {
    terms = options.terms.map(normalize).filter(Boolean)
  } else if (options.termsFile) {
    terms = readTermsFile(options.termsFile, cwd)
  } else {
    const configured = gitLocalSetting('termsFile', cwd)
    terms = configured ? readTermsFile(configured, cwd) : []
  }

  const gitleaks =
    options.gitleaks !== undefined
      ? options.gitleaks
      : gitLocalSetting('gitleaks', cwd)

  return {
    cwd,
    limits,
    terms,
    gitleaks: Boolean(gitleaks),
    gitleaksPath: gitleaks || '',
    pending: [],
    logTails: [],
  }
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function parseExpectedDigests(specs, cwd = process.cwd(), terms = []) {
  const expected = new Map()
  const list = specs instanceof Map ? [...specs.entries()] : specs ?? []
  for (const entry of list) {
    let rawPath
    let digest
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      rawPath = entry.path
      digest = entry.sha256
    } else if (typeof entry === 'string') {
      const separator = entry.lastIndexOf('=')
      if (separator <= 0) {
        throw new ScanError('rejection', '期望摘要格式无效', '参数')
      }
      rawPath = entry.slice(0, separator)
      digest = entry.slice(separator + 1)
    } else if (Array.isArray(entry) && entry.length === 2) {
      ;[rawPath, digest] = entry
    } else {
      throw new ScanError('rejection', '期望摘要格式无效', '参数')
    }
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      throw new ScanError('rejection', '期望摘要格式无效', '参数')
    }
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/i.test(digest)) {
      throw new ScanError('rejection', '期望摘要格式无效', '参数')
    }
    const absolute = resolve(cwd, rawPath)
    const normalized = digest.toLowerCase()
    if (expected.has(absolute) && expected.get(absolute) !== normalized) {
      throw new ScanError(
        'rejection',
        '期望摘要冲突',
        safeLocation(rawPath, terms),
      )
    }
    expected.set(absolute, normalized)
  }
  return expected
}

function displayPath(abs, cwd) {
  const rel = relative(cwd, abs)
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel.split(sep).join('/')
  }
  return basename(abs)
}

function discoverFiles(inputs, cwd, ctx) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    reject(ctx, '缺少扫描路径', '参数')
  }
  const files = []
  const seen = new Set()

  const addFile = (abs, display, size) => {
    if (seen.has(abs)) return
    seen.add(abs)
    files.push({ abs, display, size })
  }

  const walk = (dirAbs, dirDisplay) => {
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      reject(ctx, '无法读取目录', dirDisplay)
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name)
      const childDisplay = dirDisplay
        ? `${dirDisplay}/${entry.name}`
        : entry.name
      let stat
      try {
        stat = lstatSync(childAbs)
      } catch {
        reject(ctx, '无法读取', childDisplay)
      }
      if (stat.isSymbolicLink()) reject(ctx, '不支持符号链接', childDisplay)
      if (stat.isDirectory()) {
        walk(childAbs, childDisplay)
      } else if (stat.isFile()) {
        addFile(childAbs, childDisplay, stat.size)
      } else {
        reject(ctx, '不支持的文件类型', childDisplay)
      }
    }
  }

  for (const input of inputs) {
    if (typeof input !== 'string' || input.length === 0) {
      reject(ctx, '扫描路径无效', '参数')
    }
    const abs = resolve(cwd, input)
    const display = displayPath(abs, cwd)
    let stat
    try {
      stat = lstatSync(abs)
    } catch {
      reject(ctx, '无法读取', display)
    }
    if (stat.isSymbolicLink()) reject(ctx, '不支持符号链接', display)
    if (stat.isDirectory()) {
      walk(abs, display)
    } else if (stat.isFile()) {
      addFile(abs, display, stat.size)
    } else {
      reject(ctx, '不支持的文件类型', display)
    }
  }
  if (files.length === 0) reject(ctx, '没有可扫描的文件', '输入')
  return files
}

function hashFile(abs, ctx, display) {
  let stat
  try {
    stat = lstatSync(abs)
  } catch {
    reject(ctx, '无法读取', display)
  }
  if (stat.isSymbolicLink()) reject(ctx, '不支持符号链接', display)
  if (!stat.isFile()) reject(ctx, '不支持的文件类型', display)
  if (!LOG_EXT.test(abs) && stat.size > ctx.limits.maxFileBytes) {
    reject(ctx, '文件超过大小上限', display)
  }
  const hash = createHash('sha256')
  let fd
  try {
    fd = openSync(abs, 'r')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let total = 0
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null)
      if (count === 0) break
      hash.update(buffer.subarray(0, count))
      total += count
    }
    return { sha256: hash.digest('hex'), size: total }
  } catch {
    reject(ctx, '无法读取', display)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The read result is already decided; closing cannot change it.
      }
    }
  }
}

function readFileBytes(abs, ctx, display, limit = ctx.limits.maxFileBytes) {
  let stat
  try {
    stat = lstatSync(abs)
  } catch {
    reject(ctx, '无法读取', display)
  }
  if (stat.isSymbolicLink()) reject(ctx, '不支持符号链接', display)
  if (!stat.isFile()) reject(ctx, '不支持的文件类型', display)
  if (stat.size > limit) reject(ctx, '文件超过大小上限', display)
  let buffer
  try {
    buffer = readFileSync(abs)
  } catch {
    reject(ctx, '无法读取', display)
  }
  if (buffer.length > limit) reject(ctx, '文件超过大小上限', display)
  return buffer
}

function decodeUtf8Strict(buffer, ctx, location, reason = '不是有效的 UTF-8 文本，格式不受支持') {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    reject(ctx, reason, location)
  }
  if (text.includes('\0')) {
    reject(ctx, '包含 NUL 字节，格式不受支持', location)
  }
  return text.replace(/^\uFEFF/, '')
}

function decodeMetadataTexts(bytes) {
  const latin1 = bytes.toString('latin1')
  let utf8
  try {
    utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    utf8 = undefined
  }
  return utf8 && utf8 !== latin1 ? [latin1, utf8] : [latin1]
}

function scanText(text, location, ctx, options = {}) {
  if (options.pending !== false && ctx.gitleaks && text.length > 0) {
    ctx.pending.push(text)
  }
  const lines = text.split(/\r\n|\r|\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line) continue
    const category = classifySensitive(sanitizeText(line), ctx.terms)
    if (category) hit(ctx, category, `${location}:L${index + 1}`)
  }
  if (ctx.terms.length > 0) {
    const folded = normalize(sanitizeText(text))
    if (ctx.terms.some(term => folded.includes(term))) {
      hit(ctx, '本机禁止公开的标识', `${location}:文本`)
    }
  }
}

function scanMetadataBytes(bytes, location, ctx) {
  for (const text of decodeMetadataTexts(bytes)) {
    scanText(text, location, ctx)
  }
}

function scanMetadataText(text, location, ctx) {
  if (text) scanText(text, location, ctx)
}

function scanJsonBuffer(buffer, location, ctx, options = {}) {
  const text = decodeUtf8Strict(buffer, ctx, location)
  scanText(text, location, ctx)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    reject(
      ctx,
      options.map ? '源映射 JSON 解析失败' : 'JSON 解析失败',
      location,
    )
  }
  if (
    options.map &&
    (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
  ) {
    reject(ctx, '源映射格式无效', location)
  }

  const stack = [{ value: parsed, pointer: '$', depth: 0 }]
  while (stack.length > 0) {
    const { value, pointer, depth } = stack.pop()
    if (value === null || value === undefined) continue
    if (typeof value === 'object') {
      if (depth >= ctx.limits.maxJsonDepth) {
        reject(ctx, 'JSON 嵌套超过上限', location)
      }
      if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index--) {
          stack.push({
            value: value[index],
            pointer: `${pointer}[${index}]`,
            depth: depth + 1,
          })
        }
      } else {
        const keys = Object.keys(value)
        for (let index = keys.length - 1; index >= 0; index--) {
          const key = keys[index]
          const keyCategory = classifySensitive(
            sanitizeText(key),
            ctx.terms,
          )
          if (keyCategory) {
            hit(ctx, keyCategory, `${location}:${pointer}#字段名`)
          }
          const safeKey =
            /^[A-Za-z_$][A-Za-z0-9_$.-]{0,40}$/.test(key) &&
            !classifySensitive(sanitizeText(key), ctx.terms)
          stack.push({
            value: value[key],
            pointer: `${pointer}.${safeKey ? key : '<字段>'}`,
            depth: depth + 1,
          })
        }
      }
      continue
    }
    const primitive =
      typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : ''
    if (!primitive) continue
    const category = classifySensitive(sanitizeText(primitive), ctx.terms)
    if (category) hit(ctx, category, `${location}:${pointer}`)
  }
}

function scanPngTextChunk(type, data, chunkIndex, location, ctx) {
  const base = `${location}#PNG:${type}[${chunkIndex}]`
  if (type === 'tEXt') {
    const nul = data.indexOf(0)
    if (nul <= 0) reject(ctx, 'PNG tEXt 块格式无效', location)
    scanMetadataBytes(data.subarray(0, nul), `${base}:关键字`, ctx)
    scanMetadataBytes(data.subarray(nul + 1), base, ctx)
    return
  }
  if (type === 'zTXt') {
    const nul = data.indexOf(0)
    if (nul <= 0 || nul + 2 > data.length) {
      reject(ctx, 'PNG zTXt 块格式无效', location)
    }
    if (data[nul + 1] !== 0) {
      reject(ctx, 'PNG 文本压缩方式不受支持', location)
    }
    let inflated
    try {
      inflated = inflateSync(data.subarray(nul + 2), {
        maxOutputLength: ctx.limits.maxMetadataBytes,
      })
    } catch {
      reject(ctx, 'PNG 文本解压失败或超过大小上限', location)
    }
    scanMetadataBytes(data.subarray(0, nul), `${base}:关键字`, ctx)
    scanMetadataBytes(inflated, base, ctx)
    return
  }
  // iTXt
  const keywordEnd = data.indexOf(0)
  if (keywordEnd <= 0 || keywordEnd + 3 > data.length) {
    reject(ctx, 'PNG iTXt 块格式无效', location)
  }
  const flag = data[keywordEnd + 1]
  const method = data[keywordEnd + 2]
  if (method !== 0 || (flag !== 0 && flag !== 1)) {
    reject(ctx, 'PNG iTXt 块格式无效', location)
  }
  const languageEnd = data.indexOf(0, keywordEnd + 3)
  if (languageEnd === -1) reject(ctx, 'PNG iTXt 块格式无效', location)
  const translatedEnd = data.indexOf(0, languageEnd + 1)
  if (translatedEnd === -1) reject(ctx, 'PNG iTXt 块格式无效', location)
  let textBytes = data.subarray(translatedEnd + 1)
  if (flag === 1) {
    try {
      textBytes = inflateSync(textBytes, {
        maxOutputLength: ctx.limits.maxMetadataBytes,
      })
    } catch {
      reject(ctx, 'PNG 文本解压失败或超过大小上限', location)
    }
  }
  scanMetadataBytes(data.subarray(0, keywordEnd), `${base}:关键字`, ctx)
  scanMetadataBytes(
    data.subarray(keywordEnd + 3, languageEnd),
    `${base}:语言`,
    ctx,
  )
  scanMetadataBytes(
    data.subarray(languageEnd + 1, translatedEnd),
    `${base}:译名`,
    ctx,
  )
  scanMetadataBytes(textBytes, base, ctx)
}

export function scanPng(buffer, location, ctx) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    reject(ctx, 'PNG 格式无效', location)
  }
  let offset = 8
  let chunkIndex = 0
  let sawEnd = false
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    if (offset + 12 + length > buffer.length) {
      reject(ctx, 'PNG 数据截断', location)
    }
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    if (!/^[A-Za-z]{4}$/.test(type)) {
      reject(ctx, 'PNG 块类型无效', location)
    }
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const expectedCrc = buffer.readUInt32BE(dataEnd)
    const actualCrc = crc32(buffer.subarray(offset + 4, dataEnd)) >>> 0
    if (actualCrc !== expectedCrc) {
      reject(ctx, 'PNG 块校验失败', location)
    }
    const data = buffer.subarray(dataStart, dataEnd)
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      scanPngTextChunk(type, data, chunkIndex, location, ctx)
    }
    if (type === 'eXIf') {
      const tiffData =
        data.length >= EXIF_PREFIX.length &&
        data.subarray(0, EXIF_PREFIX.length).equals(EXIF_PREFIX)
          ? data.subarray(EXIF_PREFIX.length)
          : data
      scanExif(tiffData, `${location}#PNG:eXIf[${chunkIndex}]`, ctx)
    }
    chunkIndex++
    if (chunkIndex > ctx.limits.maxChunks) {
      reject(ctx, 'PNG 块数量超过上限', location)
    }
    offset = dataEnd + 4
    if (type === 'IEND') {
      sawEnd = true
      break
    }
  }
  if (!sawEnd) reject(ctx, 'PNG 缺少结束块', location)
  if (offset < buffer.length) {
    reject(ctx, 'PNG 结束块后存在数据', location)
  }
}

function readExifU16(tiff, offset, littleEndian) {
  return littleEndian
    ? tiff.readUInt16LE(offset)
    : tiff.readUInt16BE(offset)
}

function readExifU32(tiff, offset, littleEndian) {
  return littleEndian
    ? tiff.readUInt32LE(offset)
    : tiff.readUInt32BE(offset)
}

function decodeExifText(bytes, tag, type, littleEndian) {
  if (tag >= 0x9c9b && tag <= 0x9c9f) {
    const even = bytes.subarray(0, bytes.length - (bytes.length % 2))
    let text = ''
    for (let index = 0; index < even.length; index += 2) {
      text += String.fromCharCode(even.readUInt16LE(index))
    }
    return [text.replace(/\0+$/u, '')]
  }
  if (tag === 0x9286) {
    if (bytes.length < 8) return []
    const charset = bytes
      .subarray(0, 8)
      .toString('latin1')
      .replace(/\0+$/u, '')
    const body = bytes.subarray(8)
    if (charset === 'UNICODE') {
      try {
        return [
          new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be').decode(body),
        ]
      } catch {
        return []
      }
    }
    return decodeMetadataTexts(body)
  }
  if (type === 2) {
    let end = bytes.indexOf(0)
    if (end === -1) end = bytes.length
    return decodeMetadataTexts(bytes.subarray(0, end))
  }
  return []
}

function scanExif(tiff, baseLocation, ctx) {
  if (tiff.length < 8) reject(ctx, 'EXIF 数据截断', baseLocation)
  const order = tiff.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') {
    reject(ctx, 'EXIF 字节序无效', baseLocation)
  }
  const littleEndian = order === 'II'
  if (readExifU16(tiff, 2, littleEndian) !== 42) {
    reject(ctx, 'EXIF 头无效', baseLocation)
  }
  const ifd0 = readExifU32(tiff, 4, littleEndian)
  const queue = [{ offset: ifd0, name: 'IFD0' }]
  const visited = new Set()
  let totalEntries = 0
  const typeSizes = new Map([
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 4],
    [5, 8],
    [7, 1],
    [9, 4],
    [10, 8],
  ])

  while (queue.length > 0) {
    const { offset, name } = queue.shift()
    if (visited.has(offset)) continue
    visited.add(offset)
    if (visited.size > 64) reject(ctx, 'EXIF 目录数量超过上限', baseLocation)
    if (offset < 8 || offset + 2 > tiff.length) {
      reject(ctx, 'EXIF 目录越界', baseLocation)
    }
    const count = readExifU16(tiff, offset, littleEndian)
    if (offset + 2 + count * 12 + 4 > tiff.length) {
      reject(ctx, 'EXIF 数据截断', baseLocation)
    }
    if (count > 4096) reject(ctx, 'EXIF 条目数量超过上限', baseLocation)
    for (let index = 0; index < count; index++) {
      totalEntries++
      if (totalEntries > 10_000) {
        reject(ctx, 'EXIF 条目数量超过上限', baseLocation)
      }
      const entry = offset + 2 + index * 12
      const tag = readExifU16(tiff, entry, littleEndian)
      const type = readExifU16(tiff, entry + 2, littleEndian)
      const countValue = readExifU32(tiff, entry + 4, littleEndian)
      const unit = typeSizes.get(type)
      if (!unit) continue
      const byteLength = unit * countValue
      if (!Number.isSafeInteger(byteLength)) {
        reject(ctx, 'EXIF 值长度无效', baseLocation)
      }
      if (byteLength > ctx.limits.maxMetadataBytes) {
        reject(ctx, 'EXIF 值超过大小上限', baseLocation)
      }
      if (byteLength === 0) continue
      let valueOffset
      if (byteLength <= 4) {
        valueOffset = entry + 8
      } else {
        valueOffset = readExifU32(tiff, entry + 8, littleEndian)
      }
      if (valueOffset + byteLength > tiff.length) {
        reject(ctx, 'EXIF 值越界', baseLocation)
      }
      if (
        (tag === 0x8769 || tag === 0x8825 || tag === 0xa005) &&
        type === 4 &&
        countValue === 1
      ) {
        queue.push({
          offset: readExifU32(tiff, entry + 8, littleEndian),
          name:
            tag === 0x8769
              ? 'ExifIFD'
              : tag === 0x8825
                ? 'GPSIFD'
                : 'InteropIFD',
        })
        continue
      }
      const texts = decodeExifText(
        tiff.subarray(valueOffset, valueOffset + byteLength),
        tag,
        type,
        littleEndian,
      )
      for (const text of texts) {
        scanMetadataText(
          text,
          `${baseLocation}#${name}:0x${tag.toString(16)}`,
          ctx,
        )
      }
    }
  }
}

function scanIptcDatasets(data, baseLocation, ctx) {
  let offset = 0
  let datasets = 0
  while (offset < data.length) {
    if (data[offset] !== 0x1c) {
      reject(ctx, 'JPEG IPTC 数据集格式无效', baseLocation)
    }
    if (offset + 5 > data.length) {
      reject(ctx, 'JPEG IPTC 数据截断', baseLocation)
    }
    const record = data[offset + 1]
    const dataset = data[offset + 2]
    const length = data.readUInt16BE(offset + 3)
    if (length & 0x8000) {
      reject(ctx, 'JPEG IPTC 扩展长度不受支持', baseLocation)
    }
    offset += 5
    if (offset + length > data.length) {
      reject(ctx, 'JPEG IPTC 数据截断', baseLocation)
    }
    scanMetadataBytes(
      data.subarray(offset, offset + length),
      `${baseLocation}#IPTC:${record}:${dataset}`,
      ctx,
    )
    offset += length
    datasets++
    if (datasets > ctx.limits.maxChunks) {
      reject(ctx, 'JPEG IPTC 数据集数量超过上限', baseLocation)
    }
  }
}

function scanJpegApp13(data, segmentIndex, location, ctx) {
  const base = `${location}#JPEG:APP13[${segmentIndex}]`
  if (
    data.length >= PHOTOSHOP_PREFIX.length &&
    data.subarray(0, PHOTOSHOP_PREFIX.length).equals(PHOTOSHOP_PREFIX)
  ) {
    let offset = PHOTOSHOP_PREFIX.length
    let blocks = 0
    while (offset < data.length) {
      if (offset + 12 > data.length) {
        reject(ctx, 'JPEG APP13 数据截断', base)
      }
      if (data.toString('latin1', offset, offset + 4) !== '8BIM') {
        reject(ctx, 'JPEG APP13 格式无效', base)
      }
      const resourceId = data.readUInt16BE(offset + 4)
      let cursor = offset + 6
      const nameLength = data[cursor]
      cursor += 1
      const nameBytes = nameLength + ((1 + nameLength) % 2)
      if (cursor + nameBytes + 4 > data.length) {
        reject(ctx, 'JPEG APP13 数据截断', base)
      }
      cursor += nameBytes
      const size = data.readUInt32BE(cursor)
      cursor += 4
      const paddedSize = size + (size % 2)
      if (cursor + paddedSize > data.length) {
        reject(ctx, 'JPEG APP13 数据截断', base)
      }
      if (size > ctx.limits.maxMetadataBytes) {
        reject(ctx, 'JPEG APP13 资源超过大小上限', base)
      }
      const resource = data.subarray(cursor, cursor + size)
      if (resourceId === 0x0404) {
        scanIptcDatasets(resource, `${base}:资源0x0404`, ctx)
      } else if (resourceId === 0x0422) {
        const tiffData =
          resource.length >= EXIF_PREFIX.length &&
          resource.subarray(0, EXIF_PREFIX.length).equals(EXIF_PREFIX)
            ? resource.subarray(EXIF_PREFIX.length)
            : resource
        scanExif(tiffData, `${base}:Exif`, ctx)
      } else if (resourceId === 0x0424) {
        scanMetadataBytes(resource, `${base}:XMP`, ctx)
      } else {
        scanMetadataBytes(resource, `${base}:资源0x${resourceId.toString(16)}`, ctx)
      }
      offset = cursor + paddedSize
      blocks++
      if (blocks > ctx.limits.maxChunks) {
        reject(ctx, 'JPEG APP13 资源数量超过上限', base)
      }
    }
    return
  }
  if (data[0] === 0x1c) {
    scanIptcDatasets(data, base, ctx)
    return
  }
  scanMetadataBytes(data, base, ctx)
}

function scanJpegSegment(marker, data, segmentIndex, location, ctx) {
  if (marker === 0xfe) {
    scanMetadataBytes(data, `${location}#JPEG:COM[${segmentIndex}]`, ctx)
    return
  }
  if (marker === 0xed) {
    scanJpegApp13(data, segmentIndex, location, ctx)
    return
  }
  if (marker !== 0xe1) return
  if (
    data.length >= EXIF_PREFIX.length &&
    data.subarray(0, EXIF_PREFIX.length).equals(EXIF_PREFIX)
  ) {
    scanExif(
      data.subarray(EXIF_PREFIX.length),
      `${location}#JPEG:Exif[${segmentIndex}]`,
      ctx,
    )
    return
  }
  if (
    data.length >= XMP_PREFIX.length &&
    data.subarray(0, XMP_PREFIX.length).equals(XMP_PREFIX)
  ) {
    scanMetadataBytes(
      data.subarray(XMP_PREFIX.length),
      `${location}#JPEG:XMP[${segmentIndex}]`,
      ctx,
    )
    return
  }
  if (
    data.length >= XMP_EXT_PREFIX.length &&
    data.subarray(0, XMP_EXT_PREFIX.length).equals(XMP_EXT_PREFIX)
  ) {
    const headerLength = XMP_EXT_PREFIX.length + 32 + 4 + 4
    if (data.length < headerLength) {
      reject(ctx, 'JPEG 扩展 XMP 格式无效', location)
    }
    const fullLength = data.readUInt32BE(XMP_EXT_PREFIX.length + 32)
    const chunkOffset = data.readUInt32BE(XMP_EXT_PREFIX.length + 36)
    if (chunkOffset > fullLength) {
      reject(ctx, 'JPEG 扩展 XMP 偏移无效', location)
    }
    scanMetadataBytes(
      data.subarray(headerLength),
      `${location}#JPEG:APP1:ExtendedXMP[${segmentIndex}]`,
      ctx,
    )
  }
}

function scanJpegEntropy(buffer, offset, ctx, location) {
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset++
      continue
    }
    let next = offset + 1
    while (next < buffer.length && buffer[next] === 0xff) next++
    if (next >= buffer.length) reject(ctx, 'JPEG 数据截断', location)
    const marker = buffer[next]
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset = next + 1
      continue
    }
    return offset
  }
  reject(ctx, 'JPEG 缺少结束标记', location)
}

export function scanJpeg(buffer, location, ctx) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    reject(ctx, 'JPEG 格式无效', location)
  }
  let offset = 2
  let segmentIndex = 0
  for (;;) {
    if (offset >= buffer.length) {
      reject(ctx, 'JPEG 缺少结束标记', location)
    }
    if (buffer[offset] !== 0xff) {
      reject(ctx, 'JPEG 标记格式无效', location)
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset++
    if (offset >= buffer.length) reject(ctx, 'JPEG 数据截断', location)
    const marker = buffer[offset++]
    if (marker === 0x00) reject(ctx, 'JPEG 标记格式无效', location)
    if (marker === 0xd9) {
      if (offset < buffer.length) {
        reject(ctx, 'JPEG 结束标记后存在数据', location)
      }
      return
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segmentIndex++
      if (segmentIndex > ctx.limits.maxChunks) {
        reject(ctx, 'JPEG 段数量超过上限', location)
      }
      continue
    }
    if (marker === 0xd8) continue
    if (offset + 2 > buffer.length) reject(ctx, 'JPEG 数据截断', location)
    const length = buffer.readUInt16BE(offset)
    if (length < 2 || offset + length > buffer.length) {
      reject(ctx, 'JPEG 段长度无效', location)
    }
    const data = buffer.subarray(offset + 2, offset + length)
    scanJpegSegment(marker, data, segmentIndex, location, ctx)
    offset += length
    segmentIndex++
    if (segmentIndex > ctx.limits.maxChunks) {
      reject(ctx, 'JPEG 段数量超过上限', location)
    }
    if (marker === 0xda) {
      offset = scanJpegEntropy(buffer, offset, ctx, location)
    }
  }
}

function isZeroBlock(block) {
  for (let index = 0; index < block.length; index++) {
    if (block[index] !== 0) return false
  }
  return true
}

function parseTarNumber(block, offset, length) {
  if (block[offset] & 0x80) {
    if (block[offset] === 0xff) return null
    let value = BigInt(block[offset] & 0x7f)
    for (let index = 1; index < length; index++) {
      value = (value << 8n) | BigInt(block[offset + index])
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(value)
  }
  const text = block
    .toString('latin1', offset, offset + length)
    .replace(/^[ \0]+/, '')
    .replace(/[ \0]+$/, '')
  if (!/^[0-7]+$/.test(text)) return null
  const value = Number.parseInt(text, 8)
  return Number.isSafeInteger(value) ? value : null
}

function readTarString(block, offset, length) {
  let end = offset + length
  for (let index = offset; index < offset + length; index++) {
    if (block[index] === 0) {
      end = index
      break
    }
  }
  return block.toString('utf8', offset, end)
}

function verifyTarChecksum(header, ctx, location) {
  const stored = parseTarNumber(header, 148, 8)
  if (stored === null) reject(ctx, '归档头校验失败', location)
  let sum = 0
  for (let index = 0; index < 512; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index]
  }
  if (sum !== stored) reject(ctx, '归档头校验失败', location)
}

function parsePaxRecords(data, location, ctx) {
  const result = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) reject(ctx, 'PAX 记录格式无效', location)
    const lengthText = data.toString('latin1', offset, space)
    if (!/^\d+$/.test(lengthText)) reject(ctx, 'PAX 记录格式无效', location)
    const length = Number(lengthText)
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      offset + length > data.length ||
      data[offset + length - 1] !== 0x0a
    ) {
      reject(ctx, 'PAX 记录格式无效', location)
    }
    const record = data.subarray(space + 1, offset + length - 1)
    const equals = record.indexOf(0x3d)
    if (equals <= 0) reject(ctx, 'PAX 记录格式无效', location)
    let key
    let value
    try {
      key = new TextDecoder('utf-8', { fatal: true }).decode(
        record.subarray(0, equals),
      )
      value = new TextDecoder('utf-8', { fatal: true }).decode(
        record.subarray(equals + 1),
      )
    } catch {
      reject(ctx, 'PAX 文本编码无效', location)
    }
    scanMetadataText(key, `${location}:PAX字段名`, ctx)
    scanMetadataText(value, `${location}:PAX值`, ctx)
    if (key === 'path' || key === 'linkpath' || key === 'size') {
      result[key] = value
    }
    offset += length
  }
  return result
}

function decodeGnuName(data, location, ctx) {
  let end = data.length
  while (end > 0 && data[end - 1] === 0) end--
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      data.subarray(0, end),
    )
  } catch {
    reject(ctx, '归档长路径编码无效', location)
  }
}

function validateArchivePath(name, ctx, location) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) {
    reject(ctx, '归档路径非法', location)
  }
  if (name.length > 4096) reject(ctx, '归档路径过长', location)
  const normalized = name.replace(/\\/g, '/')
  if (
    normalized.startsWith('/') ||
    normalized.startsWith('//') ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    reject(ctx, '归档路径逃逸', location)
  }
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) {
    reject(ctx, '归档路径逃逸', location)
  }
  const cleaned = segments.filter(segment => segment && segment !== '.').join('/')
  if (!cleaned) reject(ctx, '归档路径非法', location)
  return cleaned
}

function scanMemberBuffer(data, memberPath, location, ctx, options) {
  const lower = memberPath.toLowerCase()
  const isTgz = ARCHIVE_EXT.test(lower)
  const isTar = TAR_EXT.test(lower)
  const isArchive = isTgz || isTar
  if (isArchive) {
    if (!options.allowArchive) reject(ctx, '不支持嵌套归档', location)
    if (isTgz) return scanTarball(data, location, ctx, options)
    return scanTar(data, location, ctx, { ...options, allowArchive: false })
  }
  const looksPng = data.length >= PNG_MAGIC.length && data.subarray(0, 8).equals(PNG_MAGIC)
  if (PNG_EXT.test(lower) || looksPng) return scanPng(data, location, ctx)
  const looksJpeg = data.length >= 2 && data[0] === 0xff && data[1] === 0xd8
  if (JPEG_EXT.test(lower) || looksJpeg) return scanJpeg(data, location, ctx)
  if (MAP_EXT.test(lower)) {
    return scanJsonBuffer(data, location, ctx, { map: true })
  }
  if (JSON_EXT.test(lower)) {
    return scanJsonBuffer(data, location, ctx, { map: false })
  }
  if (LOG_EXT.test(lower)) {
    return scanLogBuffer(data, location, ctx, {
      offset: 0,
      totalBytes: data.length,
    })
  }
  const text = decodeUtf8Strict(data, ctx, location)
  scanText(text, location, ctx)
}

function scanTar(tar, archiveLocation, ctx, options) {
  if (tar.length > ctx.limits.maxArchiveBytes) {
    reject(ctx, '归档超过大小上限', archiveLocation)
  }
  if (tar.length === 0) reject(ctx, '归档为空', archiveLocation)
  let offset = 0
  let memberCount = 0
  let totalBytes = 0
  let pending = {}
  let longName = null
  let longLink = null

  while (offset < tar.length) {
    if (offset + 512 > tar.length) {
      reject(ctx, '归档头截断', archiveLocation)
    }
    const header = tar.subarray(offset, offset + 512)
    if (isZeroBlock(header)) {
      const rest = tar.subarray(offset + 512)
      for (let index = 0; index < rest.length; index++) {
        if (rest[index] !== 0) {
          reject(ctx, '归档结束标记后存在数据', archiveLocation)
        }
      }
      break
    }
    verifyTarChecksum(header, ctx, archiveLocation)
    const headerSize = parseTarNumber(header, 124, 12)
    if (headerSize === null) {
      reject(ctx, '归档条目大小无效', archiveLocation)
    }
    if (headerSize > ctx.limits.maxMemberBytes) {
      reject(ctx, '归档条目超过大小上限', archiveLocation)
    }
    if (offset + 512 + headerSize > tar.length) {
      reject(ctx, '归档数据截断', archiveLocation)
    }
    const headerNext = offset + 512 + Math.ceil(headerSize / 512) * 512
    if (headerNext > tar.length) reject(ctx, '归档数据截断', archiveLocation)
    const typeFlag = String.fromCharCode(header[156] || 48)
    const headerName = readTarString(header, 0, 100)
    const magic = header.toString('latin1', 257, 263)
    const prefix =
      magic.startsWith('ustar') ? readTarString(header, 345, 155) : ''
    const fullHeaderName = prefix ? `${prefix}/${headerName}` : headerName
    const headerLink = readTarString(header, 157, 100)
    scanMetadataBytes(
      header.subarray(265, 297),
      `${archiveLocation}:头部uname`,
      ctx,
    )
    scanMetadataBytes(
      header.subarray(297, 329),
      `${archiveLocation}:头部gname`,
      ctx,
    )
    if (fullHeaderName) {
      scanMetadataText(
        fullHeaderName,
        `${archiveLocation}:头部文件名`,
        ctx,
      )
    }

    if (typeFlag === 'x') {
      const data = tar.subarray(offset + 512, offset + 512 + headerSize)
      pending = { ...pending, ...parsePaxRecords(data, archiveLocation, ctx) }
      offset = headerNext
      continue
    }
    if (typeFlag === 'g') {
      const data = tar.subarray(offset + 512, offset + 512 + headerSize)
      parsePaxRecords(data, archiveLocation, ctx)
      offset = headerNext
      continue
    }
    if (typeFlag === 'L') {
      const data = tar.subarray(offset + 512, offset + 512 + headerSize)
      longName = decodeGnuName(data, archiveLocation, ctx)
      scanMetadataText(longName, `${archiveLocation}:长文件名`, ctx)
      offset = headerNext
      continue
    }
    if (typeFlag === 'K') {
      const data = tar.subarray(offset + 512, offset + 512 + headerSize)
      longLink = decodeGnuName(data, archiveLocation, ctx)
      scanMetadataText(longLink, `${archiveLocation}:长链接`, ctx)
      offset = headerNext
      continue
    }

    let effectiveSize = headerSize
    if (pending.size !== undefined) {
      if (!/^\d+$/.test(pending.size)) {
        reject(ctx, 'PAX 尺寸无效', archiveLocation)
      }
      effectiveSize = Number(pending.size)
      if (!Number.isSafeInteger(effectiveSize)) {
        reject(ctx, 'PAX 尺寸无效', archiveLocation)
      }
    }
    if (effectiveSize > ctx.limits.maxMemberBytes) {
      reject(ctx, '归档条目超过大小上限', archiveLocation)
    }
    totalBytes += effectiveSize
    if (totalBytes > ctx.limits.maxArchiveBytes) {
      reject(ctx, '归档解压超过大小上限', archiveLocation)
    }
    const nextOffset =
      offset + 512 + Math.ceil(effectiveSize / 512) * 512
    if (
      offset + 512 + effectiveSize > tar.length ||
      nextOffset > tar.length
    ) {
      reject(ctx, '归档数据截断', archiveLocation)
    }
    const data = tar.subarray(offset + 512, offset + 512 + effectiveSize)

    const name = pending.path ?? longName ?? fullHeaderName
    const link = pending.linkpath ?? longLink ?? headerLink
    pending = {}
    longName = null
    longLink = null
    memberCount++
    if (memberCount > ctx.limits.maxMembers) {
      reject(ctx, '归档成员数量超过上限', archiveLocation)
    }
    const memberPath = validateArchivePath(name, ctx, archiveLocation)
    const nameCategory = classifySensitive(
      sanitizeText(memberPath),
      ctx.terms,
    )
    if (nameCategory) {
      hit(ctx, nameCategory, `${archiveLocation}!/成员#${memberCount}`)
    }

    if (typeFlag === '5') {
      if (effectiveSize !== 0) {
        reject(ctx, '归档目录条目包含数据', archiveLocation)
      }
      offset = nextOffset
      continue
    }
    if (typeFlag === '1' || typeFlag === '2') {
      validateArchivePath(link, ctx, archiveLocation)
      reject(ctx, '不支持的归档链接', archiveLocation)
    }
    if (typeFlag !== '0' && typeFlag !== '\0') {
      reject(ctx, '不支持的归档成员类型', archiveLocation)
    }

    const memberLocation = `${archiveLocation}!/${memberPath}`
    scanMemberBuffer(data, memberPath, memberLocation, ctx, {
      ...options,
      allowArchive: false,
    })
    offset = nextOffset
  }
}

function decompressGzip(buffer, location, ctx) {
  const maxBytes = ctx.limits.maxArchiveBytes
  const chunks = []
  let totalBytes = 0
  let offset = 0
  let members = 0
  while (offset < buffer.length) {
    if (offset + 10 > buffer.length) {
      reject(ctx, 'gzip 头截断', location)
    }
    if (buffer[offset] !== 0x1f || buffer[offset + 1] !== 0x8b) {
      reject(ctx, members === 0 ? 'gzip 格式无效' : 'gzip 尾随数据', location)
    }
    if (buffer[offset + 2] !== 0x08) {
      reject(ctx, 'gzip 压缩方式不受支持', location)
    }
    const flags = buffer[offset + 3]
    if (flags & 0xe0) reject(ctx, 'gzip 头标志无效', location)
    let cursor = offset + 10
    if (flags & 0x04) {
      if (cursor + 2 > buffer.length) reject(ctx, 'gzip 头截断', location)
      const extraLength = buffer.readUInt16LE(cursor)
      cursor += 2
      if (cursor + extraLength > buffer.length) {
        reject(ctx, 'gzip 头截断', location)
      }
      scanMetadataBytes(
        buffer.subarray(cursor, cursor + extraLength),
        `${location}:gzip:FEXTRA[${members}]`,
        ctx,
      )
      cursor += extraLength
    }
    if (flags & 0x08) {
      const end = buffer.indexOf(0, cursor)
      if (end === -1) reject(ctx, 'gzip 文件名未终止', location)
      scanMetadataBytes(
        buffer.subarray(cursor, end),
        `${location}:gzip:FNAME[${members}]`,
        ctx,
      )
      cursor = end + 1
    }
    if (flags & 0x10) {
      const end = buffer.indexOf(0, cursor)
      if (end === -1) reject(ctx, 'gzip 注释未终止', location)
      scanMetadataBytes(
        buffer.subarray(cursor, end),
        `${location}:gzip:FCOMMENT[${members}]`,
        ctx,
      )
      cursor = end + 1
    }
    if (flags & 0x02) {
      if (cursor + 2 > buffer.length) reject(ctx, 'gzip 头截断', location)
      const expected = buffer.readUInt16LE(cursor)
      const actual = crc32(buffer.subarray(offset, cursor)) & 0xffff
      if (actual !== expected) reject(ctx, 'gzip 头校验失败', location)
      cursor += 2
    }
    let inflated
    try {
      const remaining = maxBytes - totalBytes
      if (remaining <= 0) throw new Error('limit')
      inflated = inflateRawSync(buffer.subarray(cursor), {
        info: true,
        maxOutputLength: remaining,
      })
    } catch {
      reject(ctx, '归档解压失败或超过大小上限', location)
    }
    const result = inflated.buffer
    const consumed = inflated.engine?.bytesWritten
    if (!Number.isSafeInteger(consumed) || consumed <= 0) {
      reject(ctx, '归档解压失败或超过大小上限', location)
    }
    const trailerStart = cursor + consumed
    if (trailerStart + 8 > buffer.length) {
      reject(ctx, 'gzip 尾随数据截断', location)
    }
    const expectedCrc = buffer.readUInt32LE(trailerStart)
    const expectedSize = buffer.readUInt32LE(trailerStart + 4)
    if (
      (crc32(result) >>> 0) !== expectedCrc ||
      (result.length >>> 0) !== expectedSize
    ) {
      reject(ctx, 'gzip 校验失败', location)
    }
    totalBytes += result.length
    if (totalBytes > maxBytes) {
      reject(ctx, '归档解压超过大小上限', location)
    }
    chunks.push(result)
    offset = trailerStart + 8
    members++
    if (members > ctx.limits.maxChunks) {
      reject(ctx, 'gzip 成员数量超过上限', location)
    }
    if (
      offset < buffer.length &&
      !(buffer[offset] === 0x1f && buffer[offset + 1] === 0x8b)
    ) {
      reject(ctx, 'gzip 尾随数据', location)
    }
  }
  if (chunks.length === 0) reject(ctx, '归档为空', location)
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes)
}

export function scanTarball(buffer, location, ctx, options = {}) {
  const tar = decompressGzip(buffer, location, ctx)
  scanTar(tar, location, ctx, { ...options, allowArchive: false })
}

function scanLogBuffer(buffer, location, ctx, meta = {}) {
  let chunk = buffer
  let offset = meta.offset ?? 0
  const totalBytes = meta.totalBytes ?? buffer.length
  if (chunk.length > ctx.limits.maxLogTailBytes) {
    const drop = chunk.length - ctx.limits.maxLogTailBytes
    chunk = chunk.subarray(drop)
    offset += drop
  }
  let start = 0
  if (offset > 0) {
    const newline = chunk.indexOf(0x0a)
    if (newline !== -1 && newline + 1 < chunk.length) {
      start = newline + 1
    } else {
      while (
        start < chunk.length &&
        start < 4 &&
        (chunk[start] & 0xc0) === 0x80
      ) {
        start++
      }
    }
  }
  if (start > 0) {
    chunk = chunk.subarray(start)
    offset += start
  }
  ctx.logTails.push({
    path: safeLocation(location, ctx.terms),
    offset,
    scannedBytes: chunk.length,
    totalBytes,
  })
  const scanLocation = offset > 0 ? `${location}:tail+${offset}` : location
  const text = decodeUtf8Strict(chunk, ctx, scanLocation)
  scanText(text, scanLocation, ctx)
}

function scanLogFile(file, ctx) {
  const totalBytes = file.size
  const tailBytes = Math.min(totalBytes, ctx.limits.maxLogTailBytes)
  const offset = totalBytes - tailBytes
  let buffer
  let fd
  try {
    buffer = Buffer.allocUnsafe(tailBytes)
    fd = openSync(file.abs, 'r')
    let read = 0
    while (read < tailBytes) {
      const count = readSync(fd, buffer, read, tailBytes - read, offset + read)
      if (count === 0) break
      read += count
    }
    buffer = buffer.subarray(0, read)
  } catch {
    reject(ctx, '无法读取', file.display)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The read result is already decided; closing cannot change it.
      }
    }
  }
  scanLogBuffer(buffer, file.display, ctx, { offset, totalBytes })
}

function scanBuffer(buffer, location, ctx, options = {}) {
  const name = options.name ?? ''
  const lower = name.toLowerCase()
  const isTgz = ARCHIVE_EXT.test(lower)
  const isTar = TAR_EXT.test(lower)
  if (isTgz || isTar) {
    if (!options.allowArchive) reject(ctx, '不支持嵌套归档', location)
    if (isTgz) return scanTarball(buffer, location, ctx, options)
    return scanTar(buffer, location, ctx, {
      ...options,
      allowArchive: false,
    })
  }
  const looksPng =
    buffer.length >= PNG_MAGIC.length &&
    buffer.subarray(0, 8).equals(PNG_MAGIC)
  if (PNG_EXT.test(lower) || looksPng) return scanPng(buffer, location, ctx)
  const looksJpeg = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8
  if (JPEG_EXT.test(lower) || looksJpeg) return scanJpeg(buffer, location, ctx)
  if (MAP_EXT.test(lower)) {
    return scanJsonBuffer(buffer, location, ctx, { map: true })
  }
  if (JSON_EXT.test(lower)) {
    return scanJsonBuffer(buffer, location, ctx, { map: false })
  }
  if (LOG_EXT.test(lower)) {
    return scanLogBuffer(buffer, location, ctx, {
      offset: 0,
      totalBytes: buffer.length,
    })
  }
  const text = decodeUtf8Strict(buffer, ctx, location)
  scanText(text, location, ctx)
}

function scanFileRecord(file, ctx) {
  if (LOG_EXT.test(file.abs)) {
    scanLogFile(file, ctx)
    return
  }
  const buffer = readFileBytes(file.abs, ctx, file.display)
  if (sha256Hex(buffer) !== file.sha256) {
    reject(ctx, '文件在扫描期间发生变化', file.display)
  }
  scanBuffer(buffer, file.display, ctx, {
    name: file.abs,
    allowArchive: true,
  })
}

function runGitleaks(ctx) {
  if (!ctx.gitleaks || ctx.pending.length === 0) return
  const result = spawnSync(
    ctx.gitleaksPath,
    [
      'stdin',
      '--redact',
      '--no-banner',
      '--ignore-gitleaks-allow',
      '--exit-code',
      '42',
    ],
    {
      cwd: ctx.cwd,
      input: ctx.pending.join('\n'),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  if (result.error) reject(ctx, 'Gitleaks 未正常完成', '配置')
  if (result.status === 42) hit(ctx, 'Gitleaks', '扫描内容')
  if (result.status !== 0) reject(ctx, 'Gitleaks 未正常完成', '配置')
}

export function scanArtifacts(inputs, options = {}) {
  const cwd = options.cwd ?? process.cwd()
  let ctx
  try {
    ctx = createContext({ ...options, cwd })
    const expected = parseExpectedDigests(
      options.expected ?? [],
      cwd,
      ctx.terms,
    )
    const files = discoverFiles(inputs, cwd, ctx)
    const result = {
      ok: false,
      files: [],
      failures: [],
      logTails: ctx.logTails,
    }
    const matched = new Set()
    for (const file of files) {
      const hashed = hashFile(file.abs, ctx, file.display)
      file.sha256 = hashed.sha256
      file.size = hashed.size
      result.files.push({
        path: safeLocation(file.display, ctx.terms),
        sha256: file.sha256,
        bytes: file.size,
      })
      if (expected.has(file.abs)) {
        if (expected.get(file.abs) !== file.sha256) {
          reject(ctx, '摘要不符', file.display)
        }
        matched.add(file.abs)
      }
    }
    for (const expectedPath of expected.keys()) {
      if (!matched.has(expectedPath)) {
        reject(ctx, '期望摘要无对应文件', '参数')
      }
    }
    for (const file of files) {
      scanFileRecord(file, ctx)
    }
    runGitleaks(ctx)
    result.ok = true
    return result
  } catch (error) {
    const failure =
      error instanceof ScanError
        ? {
            kind: error.kind,
            category: error.category,
            location: error.location,
          }
        : { kind: 'rejection', category: '扫描失败', location: '未知位置' }
    return {
      ok: false,
      files: [],
      failures: [failure],
      logTails: ctx?.logTails ?? [],
    }
  }
}

const USAGE = `用法: node scripts/privacy/scan-artifacts.mjs [选项] <路径...>

扫描上传前制品，只输出命中类别与位置，不回显命中值。

选项:
  --terms-file <路径>            本机私有词表（默认读取 git config --local privacy.termsFile）
  --gitleaks <路径>              Gitleaks 可执行文件（默认读取 git config --local privacy.gitleaks）
  --expected-sha256 <路径>=<64位hex>  校验期望摘要（可重复）
  --log-tail-bytes <n>           日志尾部扫描字节数（默认 ${DEFAULT_LIMITS.maxLogTailBytes}）
  --max-file-bytes <n>           单个输入文件大小上限（默认 ${DEFAULT_LIMITS.maxFileBytes}）
  --max-archive-bytes <n>        归档解压后大小上限（默认 ${DEFAULT_LIMITS.maxArchiveBytes}）
  --max-member-bytes <n>         归档单成员大小上限（默认 ${DEFAULT_LIMITS.maxMemberBytes}）
  --max-members <n>              归档成员数量上限（默认 ${DEFAULT_LIMITS.maxMembers}）
  --help                         显示帮助
`

function parsePositiveInteger(value) {
  if (!/^\d+$/.test(value)) {
    throw new ScanError('rejection', '参数数值无效', '参数')
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new ScanError('rejection', '参数数值无效', '参数')
  }
  return number
}

function parseArgs(argv) {
  const parsed = {
    inputs: [],
    expected: [],
    limits: {},
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--') {
      parsed.inputs.push(...argv.slice(index + 1))
      break
    }
    if (argument === '--help' || argument === '-h') {
      parsed.help = true
      continue
    }
    if (!argument.startsWith('-')) {
      parsed.inputs.push(argument)
      continue
    }
    const equals = argument.indexOf('=')
    const name = equals >= 0 ? argument.slice(0, equals) : argument
    let value
    if (equals >= 0) {
      value = argument.slice(equals + 1)
    } else {
      index++
      value = argv[index]
    }
    if (value === undefined) {
      throw new ScanError('rejection', '参数缺少值', '参数')
    }
    switch (name) {
      case '--terms-file':
        parsed.termsFile = value
        break
      case '--gitleaks':
        parsed.gitleaks = value
        break
      case '--expected-sha256':
        parsed.expected.push(value)
        break
      case '--log-tail-bytes':
        parsed.limits.maxLogTailBytes = parsePositiveInteger(value)
        break
      case '--max-file-bytes':
        parsed.limits.maxFileBytes = parsePositiveInteger(value)
        break
      case '--max-archive-bytes':
        parsed.limits.maxArchiveBytes = parsePositiveInteger(value)
        break
      case '--max-member-bytes':
        parsed.limits.maxMemberBytes = parsePositiveInteger(value)
        break
      case '--max-members':
        parsed.limits.maxMembers = parsePositiveInteger(value)
        break
      default:
        throw new ScanError('rejection', '未知参数', '参数')
    }
  }
  return parsed
}

export function run(argv, io = { stdout: console.log, stderr: console.error }) {
  try {
    const parsed = parseArgs(argv)
    if (parsed.help) {
      io.stdout(USAGE)
      return 0
    }
    if (parsed.inputs.length === 0) {
      throw new ScanError('rejection', '缺少扫描路径', '参数')
    }
    const result = scanArtifacts(parsed.inputs, {
      ...parsed,
      cwd: process.cwd(),
    })
    if (!result.ok) {
      for (const failure of result.failures) {
        const label = failure.kind === 'finding' ? '命中' : '拒绝'
        io.stderr(
          `[privacy] ${label}: ${failure.category} @ ${failure.location}`,
        )
      }
      return 1
    }
    io.stdout(`[privacy] 通过: 扫描 ${result.files.length} 个文件`)
    for (const tail of result.logTails) {
      if (tail.offset > 0) {
        io.stdout(
          `[privacy] 日志尾部: ${tail.path} 扫描 ${tail.scannedBytes}/${tail.totalBytes} 字节`,
        )
      }
    }
    return 0
  } catch (error) {
    const failure =
      error instanceof ScanError
        ? error
        : new ScanError('rejection', '扫描失败', '未知位置')
    const label = failure.kind === 'finding' ? '命中' : '拒绝'
    io.stderr(
      `[privacy] ${label}: ${failure.category} @ ${failure.location}`,
    )
    return 1
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = run(process.argv.slice(2))
}
