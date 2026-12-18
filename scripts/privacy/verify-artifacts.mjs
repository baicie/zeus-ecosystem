import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, gzipSync } from 'node:zlib'

import { scanArtifacts } from './scan-artifacts.mjs'

const script = fileURLToPath(
  new URL('./scan-artifacts.mjs', import.meta.url),
)
const sanitizeScript = fileURLToPath(
  new URL('./sanitize-playwright-report.mjs', import.meta.url),
)

// Every test value is fictional and assembled at runtime.
const marker = ['fictional', 'artifact', 'marker', '7f3a'].join('-')
const phone = '1' + '38 0000 0000'
const mailbox = 'fixture@' + 'mailbox.invalid.example.org'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'privacy-artifact-test-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, cwd }
}

function run(cwd, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
  })
}

function clean(result) {
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
}

function blocked(result, pattern, leaks = [marker]) {
  assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.match(result.stderr, pattern)
  for (const value of leaks) {
    assert.ok(!result.stdout.includes(value), 'stdout leaked matched value')
    assert.ok(!result.stderr.includes(value), 'stderr leaked matched value')
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function tarEntry(name, content, type = '0', fields = {}) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 'latin1')
  header.write('0000000\0', 108, 'latin1')
  header.write('0000000\0', 116, 'latin1')
  header.write(
    `${data.length.toString(8).padStart(11, '0')}\0`,
    124,
    'latin1',
  )
  header.write('00000000000\0', 136, 'latin1')
  header.write('        ', 148, 'latin1')
  header.write(type, 156, 1, 'latin1')
  header.write('ustar\0', 257, 6, 'latin1')
  header.write('00', 263, 2, 'latin1')
  if (fields.uname) header.write(fields.uname, 265, 32, 'utf8')
  if (fields.gname) header.write(fields.gname, 297, 32, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([header, data, padding])
}

function makeTar(entries) {
  return Buffer.concat([
    ...entries.map(entry =>
      tarEntry(entry.name, entry.content, entry.type ?? '0', entry),
    ),
    Buffer.alloc(1024),
  ])
}

function makeTgz(entries) {
  return gzipSync(makeTar(entries))
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'latin1')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(
    crc32(Buffer.concat([typeBuffer, data])) >>> 0,
  )
  return Buffer.concat([length, typeBuffer, data, crc])
}

function makePng(text, extraChunks = []) {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const chunks = [pngChunk('IHDR', ihdr)]
  if (text !== undefined) {
    chunks.push(
      pngChunk(
        'tEXt',
        Buffer.concat([
          Buffer.from('Comment\0', 'latin1'),
          Buffer.from(text, 'utf8'),
        ]),
      ),
    )
  }
  chunks.push(...extraChunks)
  chunks.push(pngChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat([signature, ...chunks])
}

function makeExifTiff(text) {
  const data = Buffer.concat([
    Buffer.from(text, 'utf8'),
    Buffer.from([0]),
  ])
  const header = Buffer.alloc(8)
  header.write('II', 0, 'latin1')
  header.writeUInt16LE(42, 2)
  header.writeUInt32LE(8, 4)
  const count = Buffer.alloc(2)
  count.writeUInt16LE(1)
  const entry = Buffer.alloc(12)
  entry.writeUInt16LE(0x010e, 0)
  entry.writeUInt16LE(2, 2)
  entry.writeUInt32LE(data.length, 4)
  entry.writeUInt32LE(26, 8)
  return Buffer.concat([header, count, entry, Buffer.alloc(4), data])
}

function jpegSegment(marker, data) {
  const length = Buffer.alloc(2)
  length.writeUInt16BE(data.length + 2)
  return Buffer.concat([Buffer.from([0xff, marker]), length, data])
}

function makeJpeg(comment) {
  const segments = []
  if (comment !== undefined) {
    segments.push(jpegSegment(0xfe, Buffer.from(comment, 'utf8')))
  }
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...segments,
    Buffer.from([0xff, 0xd9]),
  ])
}

function makeJpegSegments(segments) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...segments,
    Buffer.from([0xff, 0xd9]),
  ])
}

function iptcDataset(record, dataset, text) {
  const data = Buffer.from(text, 'utf8')
  const head = Buffer.from([0x1c, record, dataset])
  const length = Buffer.alloc(2)
  length.writeUInt16BE(data.length)
  return Buffer.concat([head, length, data])
}

function photoshopApp13(iptcData) {
  const name = Buffer.from([0, 0])
  const size = Buffer.alloc(4)
  size.writeUInt32BE(iptcData.length)
  const pad = iptcData.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)
  const irb = Buffer.concat([
    Buffer.from('8BIM', 'latin1'),
    Buffer.from([0x04, 0x04]),
    name,
    size,
    iptcData,
    pad,
  ])
  return Buffer.concat([Buffer.from('Photoshop 3.0\0', 'latin1'), irb])
}

function xmpExtensionSegment(text) {
  const prefix = Buffer.from(
    'http://ns.adobe.com/xmp/extension/\0',
    'latin1',
  )
  const guid = Buffer.alloc(32, 0x41)
  const fullLength = Buffer.alloc(4)
  const offset = Buffer.alloc(4)
  const data = Buffer.from(text, 'utf8')
  fullLength.writeUInt32BE(data.length)
  return jpegSegment(
    0xe1,
    Buffer.concat([prefix, guid, fullLength, offset, data]),
  )
}

function paxRecord(key, value) {
  const rest = ` ${key}=${value}\n`
  const restBytes = Buffer.byteLength(rest, 'utf8')
  let length = restBytes + 1
  while (String(length).length + restBytes !== length) {
    length = String(length).length + restBytes
  }
  return `${length}${rest}`
}

function gzipWithHeader(entries, headerFields = {}) {
  const base = gzipSync(makeTar(entries))
  const header = Buffer.from(base.subarray(0, 10))
  let flags = header[3]
  const parts = [header]
  if (headerFields.extra) {
    flags |= 0x04
    const length = Buffer.alloc(2)
    length.writeUInt16LE(headerFields.extra.length)
    parts.push(length, headerFields.extra)
  }
  if (headerFields.name) {
    flags |= 0x08
    parts.push(Buffer.from(`${headerFields.name}\0`, 'utf8'))
  }
  if (headerFields.comment) {
    flags |= 0x10
    parts.push(Buffer.from(`${headerFields.comment}\0`, 'utf8'))
  }
  header[3] = flags
  return Buffer.concat([...parts, base.subarray(10)])
}

test('JSON/文本报告命中阻断且不回显，干净样本通过', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  writeFileSync(
    join(cwd, 'clean.json'),
    JSON.stringify({ status: 'PASS', items: [{ name: 'fixture' }] }),
  )
  writeFileSync(join(cwd, 'clean.txt'), 'clean sample\n')
  writeFileSync(join(cwd, 'clean.jsonl'), '{"ok":true}\n')
  clean(
    run(cwd, [
      '--terms-file',
      'terms.txt',
      'clean.json',
      'clean.txt',
      'clean.jsonl',
    ]),
  )

  writeFileSync(
    join(cwd, 'tainted.json'),
    JSON.stringify({ report: { nested: marker } }),
  )
  const jsonResult = run(cwd, [
    '--terms-file',
    'terms.txt',
    'tainted.json',
  ])
  blocked(jsonResult, /本机禁止公开的标识/)
  assert.match(jsonResult.stderr, /tainted\.json/)

  // Escaped JSON values are only visible after decoding.
  const escaped = marker.replace(/^f/, '\\u0066')
  writeFileSync(
    join(cwd, 'escaped.json'),
    `{"note":"${escaped}"}`,
  )
  const escapedResult = run(cwd, [
    '--terms-file',
    'terms.txt',
    'escaped.json',
  ])
  blocked(escapedResult, /本机禁止公开的标识/)
  assert.match(escapedResult.stderr, /\$\.note/)

  writeFileSync(join(cwd, 'rules.txt'), `contact ${phone}\n${mailbox}\n`)
  const ruleResult = run(cwd, ['rules.txt'])
  blocked(ruleResult, /手机号/, [phone])

  writeFileSync(join(cwd, 'mail.txt'), `${mailbox}\n`)
  const mailResult = run(cwd, ['mail.txt'])
  blocked(mailResult, /邮箱/, [mailbox])
})

test('source map 检测 sourcesContent 与转义内容', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  const cleanMap = JSON.stringify({
    version: 3,
    sources: ['src/app.ts'],
    sourcesContent: ['export const clean = true'],
    mappings: 'AAAA',
  })
  writeFileSync(join(cwd, 'clean.js.map'), cleanMap)
  clean(run(cwd, ['--terms-file', 'terms.txt', 'clean.js.map']))

  const escaped = marker.replace(/^f/, '\\u0066')
  const taintedMap = JSON.stringify({
    version: 3,
    sources: ['src/app.ts'],
    sourcesContent: ['placeholder'],
    mappings: 'AAAA',
  }).replace('placeholder', escaped)
  writeFileSync(join(cwd, 'tainted.js.map'), taintedMap)
  const result = run(cwd, [
    '--terms-file',
    'terms.txt',
    'tainted.js.map',
  ])
  blocked(result, /本机禁止公开的标识/)
  assert.match(result.stderr, /sourcesContent\[0\]/)

  writeFileSync(join(cwd, 'broken.js.map'), '{not json')
  const broken = run(cwd, ['broken.js.map'])
  assert.equal(broken.status, 1)
  assert.match(broken.stderr, /源映射 JSON 解析失败/)
})

test('tarball 扫描成员内容、阻断路径逃逸并执行上限', t => {
  const { root, cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  const cleanArchive = makeTgz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ name: 'fixture-pkg', version: '0.0.0' }),
    },
    { name: 'package/index.js', content: 'export const ok = true\n' },
  ])
  writeFileSync(join(cwd, 'clean.tgz'), cleanArchive)
  clean(run(cwd, ['--terms-file', 'terms.txt', 'clean.tgz']))

  const taintedArchive = makeTgz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ description: marker }),
    },
  ])
  writeFileSync(join(cwd, 'tainted.tgz'), taintedArchive)
  const taintedResult = run(cwd, [
    '--terms-file',
    'terms.txt',
    'tainted.tgz',
  ])
  blocked(taintedResult, /本机禁止公开的标识/)
  assert.match(
    taintedResult.stderr,
    /tainted\.tgz!\/package\/package\.json/,
  )

  const escapingArchive = makeTgz([
    { name: '../escape.js', content: 'export const escaped = true\n' },
  ])
  writeFileSync(join(cwd, 'escaping.tgz'), escapingArchive)
  const escapingResult = run(cwd, ['escaping.tgz'])
  assert.equal(escapingResult.status, 1)
  assert.match(escapingResult.stderr, /归档路径逃逸/)
  assert.ok(!existsSync(join(root, 'escape.js')))

  const absoluteArchive = makeTgz([
    { name: '/tmp/escape.js', content: 'export const escaped = true\n' },
  ])
  writeFileSync(join(cwd, 'absolute.tgz'), absoluteArchive)
  const absoluteResult = run(cwd, ['absolute.tgz'])
  assert.equal(absoluteResult.status, 1)
  assert.match(absoluteResult.stderr, /归档路径逃逸/)

  writeFileSync(
    join(cwd, 'many.tgz'),
    makeTgz([
      { name: 'package/a.js', content: 'export const a = 1\n' },
      { name: 'package/b.js', content: 'export const b = 2\n' },
    ]),
  )
  const memberLimit = run(cwd, ['--max-members', '1', 'many.tgz'])
  assert.equal(memberLimit.status, 1)
  assert.match(memberLimit.stderr, /成员数量超过上限/)

  const archiveLimit = run(cwd, [
    '--max-archive-bytes',
    '10',
    'clean.tgz',
  ])
  assert.equal(archiveLimit.status, 1)
  assert.match(archiveLimit.stderr, /大小上限/)
})

test('静态站 HTML/JS/CSS 与日志尾部扫描', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  mkdirSync(join(cwd, 'site', 'assets'), { recursive: true })
  writeFileSync(join(cwd, 'site', 'index.html'), '<h1>fixture</h1>\n')
  writeFileSync(
    join(cwd, 'site', 'assets', 'app.js'),
    'export const answer = 42\n',
  )
  writeFileSync(
    join(cwd, 'site', 'assets', 'app.css'),
    'body { color: #111; }\n',
  )
  clean(run(cwd, ['--terms-file', 'terms.txt', 'site']))

  writeFileSync(
    join(cwd, 'site', 'assets', 'app.js'),
    `export const leak = "${marker}"\n`,
  )
  const siteResult = run(cwd, ['--terms-file', 'terms.txt', 'site'])
  blocked(siteResult, /本机禁止公开的标识/)
  assert.match(siteResult.stderr, /site\/assets\/app\.js:L1/)

  writeFileSync(join(cwd, 'clean.log'), `${'clean line\n'.repeat(100)}`)
  const cleanLog = run(cwd, [
    '--terms-file',
    'terms.txt',
    '--log-tail-bytes',
    '64',
    'clean.log',
  ])
  clean(cleanLog)
  assert.match(cleanLog.stdout, /日志尾部/)

  writeFileSync(
    join(cwd, 'tainted.log'),
    `${'clean line\n'.repeat(100)}tail ${marker}\n`,
  )
  const taintedLog = run(cwd, [
    '--terms-file',
    'terms.txt',
    '--log-tail-bytes',
    '64',
    'tainted.log',
  ])
  blocked(taintedLog, /本机禁止公开的标识/)
  assert.match(taintedLog.stderr, /tail\+/)
})

test('PNG 与 JPEG 文本元数据扫描且不回显命中值', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  writeFileSync(join(cwd, 'clean.png'), makePng('fixture image'))
  clean(run(cwd, ['--terms-file', 'terms.txt', 'clean.png']))

  writeFileSync(join(cwd, 'tainted.png'), makePng(marker))
  const pngResult = run(cwd, [
    '--terms-file',
    'terms.txt',
    'tainted.png',
  ])
  blocked(pngResult, /本机禁止公开的标识/)
  assert.match(pngResult.stderr, /tainted\.png#PNG:tEXt/)

  writeFileSync(join(cwd, 'clean.jpg'), makeJpeg('fixture image'))
  clean(run(cwd, ['--terms-file', 'terms.txt', 'clean.jpg']))

  writeFileSync(join(cwd, 'tainted.jpg'), makeJpeg(marker))
  const jpegResult = run(cwd, [
    '--terms-file',
    'terms.txt',
    'tainted.jpg',
  ])
  blocked(jpegResult, /本机禁止公开的标识/)
  assert.match(jpegResult.stderr, /tainted\.jpg#JPEG:COM/)
})

test('先算摘要并校验期望，摘要不符与冲突 fail-closed', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  const content = Buffer.from(`clean line\ntail ${marker}\n`)
  writeFileSync(join(cwd, 'tainted.txt'), content)
  const correct = sha256(content)
  const wrong = '0'.repeat(64)
  const other = '1'.repeat(64)

  const mismatch = run(cwd, [
    '--terms-file',
    'terms.txt',
    '--expected-sha256',
    `tainted.txt=${wrong}`,
    'tainted.txt',
  ])
  assert.equal(mismatch.status, 1)
  assert.match(mismatch.stderr, /摘要不符/)
  assert.doesNotMatch(mismatch.stderr, /本机禁止公开的标识/)
  assert.ok(!mismatch.stderr.includes(marker))

  const matched = run(cwd, [
    '--terms-file',
    'terms.txt',
    '--expected-sha256',
    `tainted.txt=${correct}`,
    'tainted.txt',
  ])
  blocked(matched, /本机禁止公开的标识/)

  const conflict = run(cwd, [
    '--terms-file',
    'terms.txt',
    '--expected-sha256',
    `tainted.txt=${correct}`,
    '--expected-sha256',
    `tainted.txt=${other}`,
    'tainted.txt',
  ])
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /摘要冲突/)
  assert.ok(!conflict.stderr.includes(marker))

  writeFileSync(join(cwd, 'clean.txt'), 'clean\n')
  const result = scanArtifacts(['clean.txt'], { cwd, terms: [] })
  assert.equal(result.ok, true)
  assert.equal(result.files[0].sha256, sha256(Buffer.from('clean\n')))
})

test('读取失败、不支持格式、符号链接与超限均明确拒绝', t => {
  const { cwd } = workspace(t)
  const missing = run(cwd, ['missing.txt'])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /无法读取/)

  writeFileSync(join(cwd, 'binary.bin'), Buffer.from([0, 1, 2, 255, 254]))
  const binary = run(cwd, ['binary.bin'])
  assert.equal(binary.status, 1)
  assert.match(binary.stderr, /格式不受支持/)

  writeFileSync(join(cwd, 'big.txt'), '0123456789')
  const big = run(cwd, ['--max-file-bytes', '4', 'big.txt'])
  assert.equal(big.status, 1)
  assert.match(big.stderr, /超过大小上限/)

  writeFileSync(join(cwd, 'clean.txt'), 'clean\n')
  symlinkSync('clean.txt', join(cwd, 'link.txt'))
  const link = run(cwd, ['link.txt'])
  assert.equal(link.status, 1)
  assert.match(link.stderr, /符号链接/)

  const missingTerms = run(cwd, [
    '--terms-file',
    'missing-terms.txt',
    'clean.txt',
  ])
  assert.equal(missingTerms.status, 1)
  assert.match(missingTerms.stderr, /词表不可读取/)

  writeFileSync(join(cwd, 'bad.png'), 'not a png')
  const badPng = run(cwd, ['bad.png'])
  assert.equal(badPng.status, 1)
  assert.match(badPng.stderr, /PNG 格式无效/)
})

test('Playwright 报告脱敏绝对路径并记录摘要，脱敏结果可扫描', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  mkdirSync(join(cwd, 'e2e'))
  const inside = join(cwd, 'e2e', 'fixture.spec.ts')
  const homePrefix = ['', 'home', 'runner'].join('/')
  const homePath = `${homePrefix}/work/project/e2e/fixture.spec.ts`
  const userPrefix = ['', 'Users', 'fixture'].join('/')
  const userPath = `${userPrefix}/project/data.json`
  const report = {
    config: {
      rootDir: cwd,
      configFile: join(cwd, 'playwright.config.ts'),
    },
    suites: [
      {
        title: 'fixture',
        file: inside,
        specs: [{ file: inside }],
      },
    ],
    errors: [
      { message: `at ${homePath}:12:3` },
      { message: `source file://${homePath}` },
    ],
    attachments: [{ path: userPath }],
  }
  const rawText = JSON.stringify(report)
  writeFileSync(join(cwd, 'raw.json'), rawText)
  const sanitizedRun = spawnSync(
    process.execPath,
    [
      sanitizeScript,
      'raw.json',
      'sanitized.json',
      '--metadata',
      'sanitized.meta.json',
      '--root',
      cwd,
    ],
    { cwd, encoding: 'utf8' },
  )
  assert.equal(sanitizedRun.status, 0, sanitizedRun.stderr)
  const sanitized = readFileSync(join(cwd, 'sanitized.json'), 'utf8')
  assert.ok(!sanitized.includes(cwd))
  assert.ok(!sanitized.includes(homePrefix))
  assert.ok(!sanitized.includes(userPrefix))
  assert.ok(!sanitizedRun.stdout.includes(homePrefix))
  assert.match(sanitized, /e2e\/fixture\.spec\.ts/)
  assert.match(sanitized, /<home>\/work\/project\/e2e\/fixture\.spec\.ts/)
  assert.match(sanitized, /<home>\/project\/data\.json/)

  const meta = JSON.parse(
    readFileSync(join(cwd, 'sanitized.meta.json'), 'utf8'),
  )
  assert.equal(meta.schema, 'zeus.ecosystem.privacy-sanitized-report/v1')
  assert.equal(meta.sourceSha256, sha256(Buffer.from(rawText)))
  assert.equal(meta.sanitizedSha256, sha256(Buffer.from(sanitized)))
  assert.ok(meta.redactedPaths >= 5)
  assert.ok(!JSON.stringify(meta).includes(homePrefix))
  assert.ok(!JSON.stringify(meta).includes(userPrefix))

  clean(
    run(cwd, [
      '--terms-file',
      'terms.txt',
      '--expected-sha256',
      `sanitized.json=${meta.sanitizedSha256}`,
      'sanitized.json',
      'sanitized.meta.json',
    ]),
  )
  const mismatch = run(cwd, [
    '--terms-file',
    'terms.txt',
    '--expected-sha256',
    `sanitized.json=${'0'.repeat(64)}`,
    'sanitized.json',
  ])
  assert.equal(mismatch.status, 1)
  assert.match(mismatch.stderr, /摘要不符/)
})

test('补充元数据：PNG eXIf/尾随与 JPEG APP13/IPTC、扩展 XMP、SOS 后段、尾随', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)

  writeFileSync(
    join(cwd, 'exif.png'),
    makePng(undefined, [pngChunk('eXIf', makeExifTiff(marker))]),
  )
  const pngExif = run(cwd, ['--terms-file', 'terms.txt', 'exif.png'])
  blocked(pngExif, /本机禁止公开的标识/)
  assert.match(pngExif.stderr, /PNG:eXIf/)

  writeFileSync(
    join(cwd, 'trailing.png'),
    Buffer.concat([makePng('fixture'), Buffer.from('trailing data')]),
  )
  const pngTrailing = run(cwd, ['trailing.png'])
  assert.equal(pngTrailing.status, 1)
  assert.match(pngTrailing.stderr, /PNG 结束块后存在数据/)

  writeFileSync(
    join(cwd, 'iptc.jpg'),
    makeJpegSegments([
      jpegSegment(0xed, photoshopApp13(iptcDataset(2, 120, marker))),
    ]),
  )
  const iptc = run(cwd, ['--terms-file', 'terms.txt', 'iptc.jpg'])
  blocked(iptc, /本机禁止公开的标识/)
  assert.match(iptc.stderr, /APP13.*IPTC:2:120/)

  writeFileSync(
    join(cwd, 'xmp.jpg'),
    makeJpegSegments([xmpExtensionSegment(marker)]),
  )
  const xmp = run(cwd, ['--terms-file', 'terms.txt', 'xmp.jpg'])
  blocked(xmp, /本机禁止公开的标识/)
  assert.match(xmp.stderr, /ExtendedXMP/)

  const sos = jpegSegment(0xda, Buffer.from([0x01, 0x02, 0x03]))
  const entropy = Buffer.from([
    0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78,
  ])
  const comment = jpegSegment(0xfe, Buffer.from(marker, 'utf8'))
  writeFileSync(
    join(cwd, 'post-sos.jpg'),
    Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      sos,
      entropy,
      comment,
      Buffer.from([0xff, 0xd9]),
    ]),
  )
  const postSos = run(cwd, [
    '--terms-file',
    'terms.txt',
    'post-sos.jpg',
  ])
  blocked(postSos, /本机禁止公开的标识/)
  assert.match(postSos.stderr, /JPEG:COM/)

  writeFileSync(
    join(cwd, 'jpeg-trailing.jpg'),
    Buffer.concat([
      makeJpeg('clean'),
      Buffer.from(`trailing ${marker}`, 'utf8'),
    ]),
  )
  const jpegTrailing = run(cwd, ['jpeg-trailing.jpg'])
  assert.equal(jpegTrailing.status, 1)
  assert.match(jpegTrailing.stderr, /JPEG 结束标记后存在数据/)
  assert.ok(!jpegTrailing.stderr.includes(marker))
})

test('补充归档元数据：tar PAX/uname/gname 与 gzip FNAME/FCOMMENT/尾随', t => {
  const { cwd } = workspace(t)
  writeFileSync(join(cwd, 'terms.txt'), `${marker}\n`)
  const cleanEntry = {
    name: 'package/a.js',
    content: 'export const ok = true\n',
  }

  writeFileSync(
    join(cwd, 'pax.tgz'),
    makeTgz([
      {
        name: 'PaxHeaders/comment',
        content: paxRecord('comment', marker),
        type: 'x',
      },
      cleanEntry,
    ]),
  )
  const pax = run(cwd, ['--terms-file', 'terms.txt', 'pax.tgz'])
  blocked(pax, /本机禁止公开的标识/)
  assert.match(pax.stderr, /PAX/)

  writeFileSync(
    join(cwd, 'uname.tgz'),
    makeTgz([{ ...cleanEntry, uname: marker }]),
  )
  const uname = run(cwd, ['--terms-file', 'terms.txt', 'uname.tgz'])
  blocked(uname, /本机禁止公开的标识/)
  assert.match(uname.stderr, /头部uname/)

  writeFileSync(
    join(cwd, 'gname.tgz'),
    makeTgz([{ ...cleanEntry, gname: marker }]),
  )
  const gname = run(cwd, ['--terms-file', 'terms.txt', 'gname.tgz'])
  blocked(gname, /本机禁止公开的标识/)
  assert.match(gname.stderr, /头部gname/)

  writeFileSync(
    join(cwd, 'fname.tgz'),
    gzipWithHeader([cleanEntry], { name: marker }),
  )
  const fname = run(cwd, ['--terms-file', 'terms.txt', 'fname.tgz'])
  blocked(fname, /本机禁止公开的标识/)
  assert.match(fname.stderr, /gzip:FNAME/)

  writeFileSync(
    join(cwd, 'fcomment.tgz'),
    gzipWithHeader([cleanEntry], { comment: marker }),
  )
  const fcomment = run(cwd, [
    '--terms-file',
    'terms.txt',
    'fcomment.tgz',
  ])
  blocked(fcomment, /本机禁止公开的标识/)
  assert.match(fcomment.stderr, /gzip:FCOMMENT/)

  writeFileSync(
    join(cwd, 'gtrail.tgz'),
    Buffer.concat([
      gzipSync(makeTar([cleanEntry])),
      Buffer.from(`trailing ${marker}`),
    ]),
  )
  const gtrail = run(cwd, ['gtrail.tgz'])
  assert.equal(gtrail.status, 1)
  assert.match(gtrail.stderr, /gzip 尾随数据/)
  assert.ok(!gtrail.stderr.includes(marker))
})
