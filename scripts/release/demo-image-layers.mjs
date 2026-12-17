/**
 * A fresh Docker daemon knows only uncompressed layer IDs. Reuse the TCR
 * descriptors for identical layers from the host's pinned image, including
 * layers compressed with a different gzip implementation.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

const MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json'
const CONFIG = 'application/vnd.docker.container.image.v1+json'
const LAYER = 'application/vnd.docker.image.rootfs.diff.tar.gzip'
const SHA = /^sha256:[a-f0-9]{64}$/

function digest(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex')
}

function checkedJson(bytes, expected) {
  if (digest(bytes) !== expected) throw new Error('content digest mismatch, expected ' + expected)
  return JSON.parse(bytes)
}

function registry(args, input) {
  try {
    return execFileSync('regctl', args, { input })
  } catch (error) {
    // Registry redirects may include a signed object-store URL.
    const detail = String(error.stderr ?? error.message).replace(/\?[^\s]*/g, '?…')
    throw new Error('regctl ' + args.slice(0, 2).join(' ') + ' failed: ' + detail.slice(0, 500))
  }
}

function manifestFor(reference) {
  return registry(['manifest', 'get', reference, '--format', 'raw-body'])
}

export function reusableLayers(manifest, ids) {
  if (manifest.mediaType !== MANIFEST) return new Map()
  if (ids.length !== manifest.layers.length) throw new Error('inconsistent baseline layer count')
  const reusable = new Map()
  for (const [index, { mediaType, size, digest }] of manifest.layers.entries()) {
    if (mediaType === LAYER && SHA.test(digest) && SHA.test(ids[index])) {
      reusable.set(ids[index], { mediaType, size, digest })
    }
  }
  return reusable
}

function upload(repository, bytes, mediaType) {
  const hash = digest(bytes)
  registry(['blob', 'put', repository, '--digest', hash], bytes)
  return { mediaType, digest: hash, size: bytes.length }
}

export function publishArchive({ archive, tagReference, repository, imageId, reusable }) {
  // Only read the config and changed layers. No paths from the archive are
  // extracted into the workspace. Docker save can emit plain or gzip layers.
  const read = name => execFileSync('tar', ['-xOf', archive, '--', name], {
    maxBuffer: 512 * 1024 * 1024,
  })
  const entries = JSON.parse(read('manifest.json'))
  if (entries.length !== 1) throw new Error('expected one saved image')
  const [{ Config, Layers }] = entries
  const configBytes = read(Config)
  const config = checkedJson(configBytes, imageId)
  const ids = config.rootfs.diff_ids
  if (ids.length !== Layers.length) throw new Error('inconsistent saved layer count')

  let skipped = 0
  let sent = 0
  const layers = ids.map((id, index) => {
    const existing = reusable.get(id)
    if (existing) {
      skipped += existing.size
      return existing
    }
    const bytes = read(Layers[index])
    const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b
    const raw = gzipped ? gunzipSync(bytes) : bytes
    if (digest(raw) !== id) throw new Error('saved layer does not match image config')
    const layer = upload(repository, gzipped ? bytes : gzipSync(raw), LAYER)
    sent += layer.size
    return layer
  })
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: MANIFEST,
    config: upload(repository, configBytes, CONFIG),
    layers,
  }))
  console.error('TCR layers: reused ' + skipped + ' bytes, uploaded ' + sent + ' bytes')
  registry(['manifest', 'put', tagReference, '--content-type', MANIFEST], manifest)
  const expected = digest(manifest)
  checkedJson(manifestFor(tagReference), expected)
  return expected
}

export function publishDelta(plan, baseline) {
  const { imageDigest, diffIds } = baseline
  if (!diffIds?.length) return null
  if (!SHA.test(imageDigest)) throw new Error('expected a pinned baseline digest')
  const manifest = checkedJson(manifestFor(plan.repository + '@' + imageDigest), imageDigest)
  const reusable = reusableLayers(manifest, diffIds)
  if (!reusable.size) return null
  const directory = mkdtempSync(join(tmpdir(), 'demo-push-'))
  try {
    const archive = join(directory, 'image.tar')
    const imageId = execFileSync('docker', [
      'image', 'inspect', plan.localTag, '--format', '{{.Id}}',
    ], { encoding: 'utf8' }).trim()
    execFileSync('docker', ['image', 'save', '-o', archive, plan.localTag])
    return publishArchive({ archive, ...plan, imageId, reusable })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
