/**
 * Resolve missing runtime layers in parallel with the candidate builds.
 * The remote end only acknowledges a subset of the requested product/hash
 * pairs. Only the runner can bind a compressed descriptor to a diff ID.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import { UNITS } from '../deployment/demo-scope.mjs'
import { registryRepository } from './demo-build.mjs'
import { runtimeLayers } from './demo-image-layers.mjs'

export function missingLayers(units, baselines, resolveLayers = runtimeLayers) {
  const cache = new Map()
  const requests = new Map()
  for (const unit of units) {
    const { appPath, product } = UNITS[unit]
    if (registryRepository(product) !== 'ccr.ccs.tencentyun.com/zeus123/' + product) continue
    const source = readFileSync(appPath + '/Dockerfile', 'utf8')
    const base = source.match(/^FROM\s+((?:node|nginx):[\w.-]+)\s+AS\s+runtime\s*$/mi)?.[1]
    if (!base) continue
    if (!cache.has(base)) {
      try {
        cache.set(base, resolveLayers(base))
      } catch {
        console.warn('::warning::Could not resolve ' + base + ', using direct publication')
        cache.set(base, new Map())
      }
    }
    const known = new Set(baselines[unit]?.baseline?.diffIds)
    for (const [id, layer] of cache.get(base)) {
      if (known.has(id)) continue
      const request = product + '/' + layer.digest.slice(7)
      // SSH joins command arguments into a remote shell command.
      if (!/^(admin|ai-workbench|playground)\/[a-f0-9]{64}$/.test(request)) {
        throw new Error('invalid layer request')
      }
      requests.set(request, { unit, id, layer })
    }
  }
  // Prioritize the most expensive direct uploads if the host times out.
  return new Map([...requests].sort(([, a], [, b]) => b.layer.size - a.layer.size))
}

export function confirmedLayers(requests, receipts) {
  const staged = {}
  const pending = new Map(requests)
  const totals = { copied: 0, shared: 0, present: 0 }
  for (const line of receipts.trim().split('\n')) {
    const [status, request] = line.split(' ')
    if (!pending.has(request) || !Object.hasOwn(totals, status)) continue
    const { unit, id, layer } = pending.get(request)
    pending.delete(request)
    totals[status] += layer.size
    staged[unit] ??= []
    staged[unit].push([id, layer])
  }
  console.log('TCR runtime: copied ' + totals.copied + ' bytes, shared ' + totals.shared +
    ' bytes, present ' + totals.present + ' bytes, missing ' + pending.size)
  if (pending.size) console.warn('::warning::Unconfirmed layers will use direct publication')
  return staged
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const refresh = process.env.REFRESH_LAYERS === 'true'
  const baselines = refresh ? {} : JSON.parse(readFileSync(process.argv[2], 'utf8')).units
  const requests = missingLayers(JSON.parse(process.env.DEMO_UNITS), baselines)
  if (requests.size) {
    // A timed-out copy may still have completed some layers.
    const result = spawnSync('ssh', [
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=8', '-i', process.env.RUNNER_TEMP + '/demo-key',
      '-o', 'UserKnownHostsFile=' + process.env.RUNNER_TEMP + '/demo-hosts',
      process.env.ZEUS_DEMO_HOST, 'timeout', '210', 'bash', '-s', '--',
      refresh ? 'refresh' : 'auto', ...requests.keys(),
    ], { input: readFileSync('scripts/deployment/demo-runtime-blobs.sh'), encoding: 'utf8' })
    if (result.status !== 0) console.warn('::warning::Runtime transfer ended early')
    const layers = confirmedLayers(requests, result.stdout || '')
    appendFileSync(process.env.GITHUB_OUTPUT, 'layers=' + JSON.stringify(layers) + '\n')
  } else {
    console.log('No missing runtime layers')
  }
}
