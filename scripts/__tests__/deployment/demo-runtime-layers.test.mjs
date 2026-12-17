import assert from 'node:assert/strict'
import { test } from 'node:test'

import { reusableLayers } from '../../release/demo-image-layers.mjs'
import { confirmedLayers, missingLayers } from '../../release/demo-runtime-layers.mjs'

const id = 'sha256:' + '1'.repeat(64)
const hash = 'b'.repeat(64)
const layer = {
  mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
  digest: 'sha256:' + hash,
  size: 1234,
}

test('use only gzip descriptors from an official OCI image', () => {
  const manifest = {
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    layers: [
      { ...layer, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' },
      { ...layer, mediaType: 'application/vnd.oci.image.layer.v1.tar+zstd' },
      { ...layer, size: -1 },
    ],
  }
  const ids = [id, 'sha256:' + '2'.repeat(64), 'sha256:' + '3'.repeat(64)]
  assert.deepEqual(reusableLayers(manifest, ids), new Map([[id, layer]]))
})

test('skip known diff IDs per product and resolve the shared nginx runtime once', () => {
  const seen = []
  const requests = missingLayers(['playground', 'ai', 'admin'], {
    playground: { baseline: { diffIds: [id] } },
    admin: { baseline: { diffIds: [id] } },
  }, base => {
    seen.push(base.split(':')[0])
    return new Map([[id, layer]])
  })
  assert.deepEqual(seen, ['nginx', 'node'])
  assert.deepEqual([...requests.keys()], ['ai-workbench/' + hash])
  assert.deepEqual(confirmedLayers(requests, 'present ai-workbench/' + hash), { ai: [[id, layer]] })
})

test('a failed base, partial transfer, duplicate or unrelated receipt cannot authorize reuse', () => {
  const requests = missingLayers(['admin', 'playground', 'ai'], {}, base => {
    if (base.startsWith('node:')) throw new Error('unavailable')
    return new Map([[id, layer]])
  })
  const receipts = [
    'copied admin/' + hash,
    'copied playground/' + hash,
    'present playground/' + hash,
    'copied ai-workbench/' + 'd'.repeat(64),
    'failed ai-workbench/' + hash,
  ].join('\n')
  assert.deepEqual(confirmedLayers(requests, receipts), { playground: [[id, layer]] })
  assert.deepEqual(confirmedLayers(requests, ''), {})
})

test('reject non-hex layer arguments before calling SSH', () => {
  const invalid = { ...layer, digest: layer.digest + ' $(whoami)' }
  assert.throws(() => missingLayers(['ai'], {}, () => new Map([[id, invalid]])), /invalid layer request/)
})

test('stage large blobs first and acknowledge a shared blob for both nginx products', () => {
  const otherId = 'sha256:' + '4'.repeat(64)
  const largeHash = 'e'.repeat(64)
  const large = { ...layer, digest: 'sha256:' + largeHash, size: 10000000 }
  const requests = missingLayers(['playground', 'ai'], {}, () =>
    new Map([[id, layer], [otherId, large]]))
  const keys = [...requests.keys()]
  assert.deepEqual(keys.slice(0, 2), ['playground/' + largeHash, 'ai-workbench/' + largeHash])
  assert.deepEqual(confirmedLayers(requests, 'copied ' + keys[0] + '\nshared ' + keys[1]), {
    playground: [[otherId, large]],
    ai: [[otherId, large]],
  })
})
