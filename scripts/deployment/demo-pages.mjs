// GitHub Pages has its own readback and retry decision. A successful Docker
// deployment says nothing about which static files the Pages CDN is serving.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { collectArtifactFiles, computeArtifactDigest } from '../release/build-info.mjs'
import { writeAppCandidateRecord } from '../release/demo-candidate-build.mjs'
import { sha256Hex, sha256Value } from './demo-candidate.mjs'
import { UNIT_ORDER, UNITS } from './demo-scope.mjs'

const BASE = 'https://baicie.github.io/zeus-demos/'
const EXTRAS = { ai: 'ai-demo-recording.json', admin: 'demo-snapshot.json', playground: 'sandbox.html' }
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

export function pagesPlan(install, snapshot) {
  const { unit, candidateSet, packages, lockfileSha256 } = install
  if (!UNIT_ORDER.includes(unit)) throw new Error('unknown Pages unit')
  const core = candidateSet.sources.core
  const ui = unit === 'playground' ? null : candidateSet.sources.ui
  if (core.commit !== snapshot.sources.core.commit) throw new Error('Core snapshot mismatch')
  if (unit !== 'playground' && ui?.commit !== snapshot.sources.ui.commit) {
    throw new Error('UI snapshot mismatch')
  }
  const identity = {
    unit, ecosystemCommit: snapshot.sources.ecosystem.commit,
    sources: { core, ui }, lockfileSha256,
  }
  return {
    ...identity,
    candidateId: sha256Value({ ...identity, target: BASE, node: process.version }),
    packages,
    versions: {
      core: candidateSet.core.coreVersion,
      ui: ui ? packages.find(entry => entry.source === 'ui')?.version : null,
    },
  }
}

export function matchesSnapshot(info, unit, snapshot) {
  return info?.schema === 'zeus.build-info/v1' && !info.synthetic &&
    info.product === UNITS[unit].product && info.sourceMode === 'candidate' &&
    /^sha256:[0-9a-f]{64}$/.test(info.candidateId) &&
    /^sha256:[0-9a-f]{64}$/.test(info.artifactDigest) &&
    info.app?.commit === snapshot.sources.ecosystem.commit &&
    info.coreCommit === snapshot.sources.core.commit &&
    info.uiCommit === (unit === 'playground' ? null : snapshot.sources.ui.commit)
}

// The recording and snapshot are generated separately from Vite. Include them
// in the file manifest as well, so they can be checked after publication.
export function finalize(directory, unit, snapshot) {
  const file = join(directory, 'build-info.json')
  const info = readJson(file)
  if (!matchesSnapshot(info, unit, snapshot)) throw new Error(unit + ': wrong build identity')
  if (unit === 'admin' && readJson(join(directory, EXTRAS.admin)).coreCommit !== info.coreCommit) {
    throw new Error('Admin snapshot does not match the Core commit')
  }
  if (unit === 'ai') {
    const recording = readJson(join(directory, EXTRAS.ai))
    if (recording.coreCommit !== info.coreCommit || recording.uiCommit !== info.uiCommit) {
      throw new Error('AI recording does not belong to this snapshot')
    }
  }
  info.files = collectArtifactFiles(directory)
  for (const path of ['index.html', EXTRAS[unit]]) {
    if (!info.files.some(file => file.path === path)) throw new Error(unit + ': missing ' + path)
  }
  info.artifactDigest = computeArtifactDigest(info.files)
  writeFileSync(file, JSON.stringify(info, null, 2) + '\n')
}

async function download(path) {
  const response = await fetch(BASE + path + '?verify=' + Date.now(), {
    headers: { 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(path + ': HTTP ' + response.status)
  return Buffer.from(await response.arrayBuffer())
}

async function readLive(unit) {
  try {
    return JSON.parse((await download(unit + '/build-info.json')).toString())
  } catch (error) {
    console.warn(unit + ': ' + error.message)
    return null
  }
}

export async function siteCurrent(snapshot, read = readLive) {
  const results = await Promise.all(UNIT_ORDER.map(async unit =>
    matchesSnapshot(await read(unit), unit, snapshot)))
  return results.every(Boolean)
}

async function verifySite(snapshot, directory) {
  await Promise.all(UNIT_ORDER.map(async unit => {
    const info = readJson(join(directory, unit, 'build-info.json'))
    const remote = await readLive(unit)
    if (!matchesSnapshot(remote, unit, snapshot) ||
        remote.candidateId !== info.candidateId || remote.artifactDigest !== info.artifactDigest) {
      throw new Error(unit + ': waiting for the new Pages build')
    }
    await Promise.all(['index.html', EXTRAS[unit]].map(async path => {
      const bytes = await download(unit + '/' + path)
      if (sha256Hex(bytes) !== info.files.find(file => file.path === path)?.sha256) {
        throw new Error(unit + ': unexpected bytes for ' + path)
      }
    }))
  }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, snapshotPath, target, unit] = process.argv.slice(2)
  const snapshot = readJson(snapshotPath)
  switch (command) {
    case 'pending':
      console.log(!await siteCurrent(snapshot))
      break
    case 'prepare':
      writeAppCandidateRecord({ root: process.cwd(), plan: pagesPlan(readJson(target), snapshot) })
      break
    case 'finalize':
      finalize(target, unit, snapshot)
      break
    case 'verify':
      await verifySite(snapshot, target)
      break
    default:
      throw new Error('expected pending, prepare, finalize or verify')
  }
}
