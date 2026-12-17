import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { publishArchive, reusableLayers } from '../../release/demo-image-layers.mjs'

const first = 'sha256:' + '1'.repeat(64)
const second = 'sha256:' + '2'.repeat(64)
const layer = {
  mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
  size: 1024,
  digest: 'sha256:' + 'a'.repeat(64),
}
const manifest = {
  mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
  layers: [layer, { ...layer, digest: 'sha256:' + 'b'.repeat(64) }],
}

test('match compressed descriptors by diff ID even when local layers move', () => {
  const map = reusableLayers(manifest, [first, second])
  assert.deepEqual(map.get(second), manifest.layers[1])
  assert.deepEqual(map.get(first), layer)
  assert.equal(map.get(layer.digest), undefined)
  assert.equal(reusableLayers({ mediaType: 'application/vnd.oci.image.index.v1+json' }, []).size, 0)
  assert.throws(() => reusableLayers(manifest, [first]), /layer count/)
})

test('a changed config or corrupt layer stops publication before any registry call', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'demo-tar-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const archive = join(cwd, 'image.tar')
  const config = JSON.stringify({ rootfs: { diff_ids: [first, second] } })
  writeFileSync(join(cwd, 'config.json'), config)
  writeFileSync(join(cwd, 'manifest.json'), JSON.stringify([
    { Config: 'config.json', Layers: ['unread.tar', 'changed.tar'] },
  ]))
  writeFileSync(join(cwd, 'changed.tar'), 'other layer')
  execFileSync('tar', ['-cf', archive, 'config.json', 'manifest.json', 'changed.tar'], { cwd })
  const reusable = new Map([[first, layer]])
  const imageId = 'sha256:' + createHash('sha256').update(config).digest('hex')
  assert.throws(() => publishArchive({ archive, reusable, imageId: first }), /digest mismatch/)
  assert.throws(() => publishArchive({ archive, reusable, imageId }), /saved layer/)
})
