import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'

import { observeCase } from '../../deployment/isolation-observer.mjs'

function serve(status) {
  let calls = 0
  const server = createServer((request, response) => {
    calls += 1
    response.writeHead(status(calls), { 'Content-Type': 'text/plain' })
    response.end('ok')
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/`,
      calls: () => calls,
      close: () => new Promise(done => server.close(done)),
    }))
  })
}

describe('the in-flight availability observer', () => {
  it('retries one failed probe and retains every sample', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'zeus-observer-'))
    const file = path.join(directory, 'samples.jsonl')
    const server = await serve(call => (call === 1 ? 503 : 200))
    t.after(async () => {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    })
    const finish = await observeCase({ endpoints: { service: server.url }, file })
    await sleep(600)
    const result = await finish()
    assert.ok(result.samples >= 2)
    assert.equal(result.failures, 0)
    assert.equal(result.writes, null)
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, result.samples)
  })

  it('records an endpoint that stays unavailable', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'zeus-observer-'))
    const server = await serve(() => 500)
    t.after(async () => {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    })
    const finish = await observeCase({
      endpoints: { service: server.url },
      file: path.join(directory, 'samples.jsonl'),
    })
    await sleep(200)
    const result = await finish()
    assert.equal(result.samples, 2)
    assert.equal(result.failures, 2)
  })
})
