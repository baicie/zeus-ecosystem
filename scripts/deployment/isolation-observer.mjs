import { createHash } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

// Only the run's disposable Admin database is passed here. Reopen for every write so
// replacing it during rollback cannot leave the observer reading an unlinked file.
function withDatabase(file, action) {
  if (!existsSync(file)) throw new Error('isolated Admin database is absent')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=2000')
    return action(db)
  } finally { db.close() }
}

export function adminBusinessDigest(file) {
  return withDatabase(file, db => {
    const hash = createHash('sha256')
    for (const table of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name != 'matrix_writes' ORDER BY name").all()) {
      hash.update(JSON.stringify(table))
      const name = '"' + table.name.replaceAll('"', '""') + '"'
      for (const row of db.prepare(`SELECT * FROM ${name}`).iterate()) hash.update(JSON.stringify(row))
    }
    return hash.digest('hex')
  })
}

export async function observeCase({ endpoints, database, file }) {
  let writing = 0
  let finished = false
  let samples = 0
  let failures = 0
  if (database) withDatabase(database, db => db.exec('CREATE TABLE matrix_writes(sequence INTEGER PRIMARY KEY)'))
  async function sample() {
    const at = new Date().toISOString()
    const statuses = Object.fromEntries(await Promise.all(Object.entries(endpoints).map(async ([name, url]) => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'manual' })
        await response.arrayBuffer()
        return [name, response.status]
      } catch { return [name, 0] }
    })))
    let writeOk = true
    if (database) {
      try {
        withDatabase(database, db => {
          db.prepare('INSERT INTO matrix_writes(sequence) VALUES (?)').run(writing + 1)
          const row = db.prepare('SELECT count(*) AS n, min(sequence) AS first, max(sequence) AS last FROM matrix_writes').get()
          if (row.n !== writing + 1 || row.first !== 1 || row.last !== row.n) throw new Error('sequence changed')
        })
        writing++
      } catch { writeOk = false }
    }
    samples++
    if (!writeOk || Object.values(statuses).some(status => status !== 200)) failures++
    appendFileSync(file, JSON.stringify({ at, statuses, ...(database ? { sequence: writing, writeOk } : {}) }) + '\n')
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
    return { samples, failures, writes: database ? writing : null }
  }
}
