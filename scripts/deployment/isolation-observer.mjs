import { execFile as execFileCallback } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)

const ADMIN_SCRIPT = `
const { DatabaseSync } = require('node:sqlite')
const { createHash } = require('node:crypto')
const { statSync } = require('node:fs')
const mode = process.argv[1]
const db = new DatabaseSync('/data/admin.sqlite')
try {
  db.exec('PRAGMA busy_timeout=2000')
  if (mode === 'ensure') {
    db.exec('CREATE TABLE IF NOT EXISTS matrix_writes(sequence INTEGER PRIMARY KEY)')
    console.log(JSON.stringify({ ensured: true }))
  } else if (mode === 'write') {
    const row = db.prepare('SELECT count(*) AS n FROM matrix_writes').get()
    const sequence = Number(row.n) + 1
    db.prepare('INSERT INTO matrix_writes(sequence) VALUES (?)').run(sequence)
    const check = db.prepare('SELECT count(*) AS n, min(sequence) AS first, max(sequence) AS last FROM matrix_writes').get()
    if (Number(check.n) !== sequence || Number(check.first) !== 1 || Number(check.last) !== sequence) {
      throw new Error('write sequence changed')
    }
    console.log(JSON.stringify({ sequence }))
  } else {
    const hash = createHash('sha256')
    for (const table of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name != 'matrix_writes' ORDER BY name").all()) {
      hash.update(JSON.stringify(table))
      const name = '"' + table.name.replaceAll('"', '""') + '"'
      for (const row of db.prepare('SELECT * FROM ' + name).iterate()) hash.update(JSON.stringify(row))
    }
    console.log(JSON.stringify({ digest: hash.digest('hex'), inode: statSync('/data/admin.sqlite').ino }))
  }
} finally { db.close() }
`

async function adminCommand(container, mode) {
  const { stdout } = await execFile('docker', ['exec', container, 'node', '-e', ADMIN_SCRIPT, mode], {
    maxBuffer: 4 * 1024 * 1024,
  })
  return JSON.parse(stdout.trim())
}

async function probe(url) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' })
      await response.arrayBuffer()
      if (response.status === 200 || attempt === 1) return response.status
    } catch {
      if (attempt === 1) return 0
    }
    await sleep(1000)
  }
  return 0
}

export async function observeCase({ endpoints, adminContainer, file }) {
  let writing = 0
  let finished = false
  let samples = 0
  let failures = 0
  let databaseBefore = null
  if (adminContainer) {
    await adminCommand(adminContainer, 'ensure')
    databaseBefore = await adminCommand(adminContainer, 'snapshot')
  }
  if (databaseBefore && !/^[0-9a-f]{64}$/.test(databaseBefore.digest)) throw new Error('Admin digest is invalid')
  async function sample() {
    const at = new Date().toISOString()
    const statuses = Object.fromEntries(await Promise.all(Object.entries(endpoints).map(async ([name, url]) => {
      return [name, await probe(url)]
    })))
    let writeOk = true
    if (adminContainer) {
      try {
        const result = await adminCommand(adminContainer, 'write')
        if (result.sequence !== writing + 1) throw new Error('write sequence changed')
        writing++
      } catch { writeOk = false }
    }
    samples++
    if (!writeOk || Object.values(statuses).some(status => status !== 200)) failures++
    appendFileSync(file, JSON.stringify({ at, statuses, ...(adminContainer ? { sequence: writing, writeOk } : {}) }) + '\n')
  }
  await sample()
  const loop = (async () => {
    while (!finished) {
      await sleep(500)
      if (!finished) await sample()
    }
  })()
  return async () => {
    finished = true
    await loop
    await sample()
    const databaseAfter = adminContainer ? await adminCommand(adminContainer, 'snapshot') : null
    return {
      samples, failures, writes: adminContainer ? writing : null,
      database: databaseBefore ? { before: databaseBefore, after: databaseAfter } : null,
    }
  }
}
