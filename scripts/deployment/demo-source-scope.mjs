/**
 * Selects demo units by comparing each source's last successful commit to the
 * resolved main snapshot.
 *
 * The old scope compared only the current ecosystem push. A later docs-only
 * push could therefore replace a pending application run and deploy nothing.
 * This module always compares from the host's last successful state, so
 * missing a notification converges on the same units.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { UNIT_ORDER, UNITS, selectUnits } from './demo-scope.mjs'

export const SCHEMA = 'zeus.ecosystem.demo-source-scope/v1'
export const STALE_SCHEMA = 'zeus.ecosystem.demo-source-staleness/v1'
const FULL_SHA = /^[0-9a-f]{40}$/

const CORE_NON_RUNTIME = [
  /^docs\//,
  /^\.github\//,
  /^\.changeset\//,
  /^\.agents\//,
  /(^|\/)README\.md$/i,
  /(^|\/)AGENTS\.md$/i,
  /(^|\/)CHANGELOG\.md$/i,
  /(^|\/)LICENSE(?:\..*)?$/i,
  /(^|\/)SECURITY\.md$/i,
  /\.md$/i,
]

const UI_NON_RUNTIME = [
  /^docs\//,
  /^\.github\//,
  /^examples\//,
  /^e2e\//,
  /^temp\//,
  /^\.changeset\//,
  /^\.agents\//,
  /\.md$/i,
  /(^|\/)LICENSE(?:\..*)?$/i,
]

const UI_SHARED_BUILD_INPUTS = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'rolldown.config.ts',
  'vitest.config.ts',
  'scripts/commands/build.ts',
  'scripts/release/zeus-alignment-contract.ts',
  'scripts/release/zeus-peer-requirement.ts',
  'scripts/release/zeus-dependency-manifests.ts',
  'scripts/config/tsconfig.build.json',
  'scripts/config/tsconfig.base.json',
])

const UI_CONSUMERS = {
  admin: 'apps/admin/package.json',
  ai: 'apps/ai-workbench/package.json',
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function tryGit(root, args) {
  try {
    return { ok: true, value: git(root, args) }
  } catch (error) {
    return {
      ok: false,
      why: String(error?.stderr ?? error?.message ?? error).trim(),
    }
  }
}

function commitExists(root, revision) {
  if (!FULL_SHA.test(revision ?? '')) return false
  return tryGit(root, ['cat-file', '-e', `${revision}^{commit}`]).ok
}

export function fetchCommit(repository, root, revision) {
  const fetched = tryGit(root, ['fetch', '--no-tags', '--depth=1', 'origin', revision])
  if (!fetched.ok) {
    throw new Error(`cannot fetch ${revision} from ${repository}: ${fetched.why}`)
  }
}

function ensureCommit({ repository, root, revision }) {
  if (commitExists(root, revision)) return true
  try {
    fetchCommit(repository, root, revision)
    return true
  } catch {
    return false
  }
}

export function isAncestor(root, ancestor, descendant) {
  const result = tryGit(root, ['merge-base', '--is-ancestor', ancestor, descendant])
  return result.ok
}

export function changedPaths(root, base, head) {
  return git(root, ['diff', '--name-only', base, head])
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
}

export function corePathsAffectDemo(paths) {
  return paths.filter(path => !CORE_NON_RUNTIME.some(pattern => pattern.test(path)))
}

function readUiGraphAt(root, revision) {
  const entries = git(root, ['ls-tree', '-r', '--name-only', revision, '--', 'packages'])
    .split('\n')
    .filter(path => path.endsWith('/package.json'))

  const graph = new Map()
  for (const path of entries) {
    let pkg
    try {
      pkg = JSON.parse(git(root, ['show', `${revision}:${path}`]))
    } catch {
      continue
    }
    if (!pkg?.name) continue
    const dependencies = new Set()
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        if (name.startsWith('@zeus-web/') || name.startsWith('@zeus-js/')) dependencies.add(name)
      }
    }
    graph.set(pkg.name, {
      name: pkg.name,
      dir: dirname(path),
      dependencies,
    })
  }
  return graph
}

function packageForPath(graph, path) {
  let winner
  for (const entry of graph.values()) {
    if (path === entry.dir || path.startsWith(`${entry.dir}/`)) {
      if (!winner || entry.dir.length > winner.dir.length) winner = entry
    }
  }
  return winner?.name
}

function closure(graph, roots) {
  const seen = new Set()
  const visit = name => {
    if (seen.has(name)) return
    seen.add(name)
    for (const dependency of graph.get(name)?.dependencies ?? []) visit(dependency)
  }
  for (const name of roots) visit(name)
  return seen
}

function consumerRoots(ecosystemRoot) {
  const roots = {}
  for (const [unit, file] of Object.entries(UI_CONSUMERS)) {
    const pkg = JSON.parse(readFileSync(join(ecosystemRoot, file), 'utf8'))
    roots[unit] = Object.entries({
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
    })
      .map(([name]) => name)
      .filter(name => name.startsWith('@zeus-web/'))
  }
  return roots
}

export function uiPathsAffectConsumers({
  paths,
  oldGraph,
  newGraph,
  consumers,
}) {
  const affected = new Set()
  const unknown = []

  for (const path of paths) {
    if (UI_NON_RUNTIME.some(pattern => pattern.test(path))) continue
    if (UI_SHARED_BUILD_INPUTS.has(path)) {
      for (const unit of Object.keys(consumers)) affected.add(unit)
      continue
    }
    if (!path.startsWith('packages/')) {
      for (const unit of Object.keys(consumers)) affected.add(unit)
      unknown.push(path)
      continue
    }

    const names = new Set(
      [packageForPath(oldGraph, path), packageForPath(newGraph, path)].filter(Boolean),
    )
    if (names.size === 0) {
      for (const unit of Object.keys(consumers)) affected.add(unit)
      unknown.push(path)
      continue
    }

    for (const [unit, roots] of Object.entries(consumers)) {
      const oldClosure = closure(oldGraph, roots)
      const newClosure = closure(newGraph, roots)
      if ([...names].some(name => oldClosure.has(name) || newClosure.has(name))) {
        affected.add(unit)
      }
    }
  }

  return {
    units: [...affected],
    unknown,
  }
}

function baselineFor(baselines, unit) {
  if (Array.isArray(baselines)) {
    return baselines.find(entry => entry.unit === unit)
  }
  return baselines?.units?.[unit] ?? baselines?.[unit]
}

const FAILED_ATTEMPT_STATUSES = new Set([
  'FAILED',
  'FAILED_ROLLED_BACK',
  'FAILED_ROLLBACK_FAILED',
])

function failedAttemptMatchesTarget({ mode, unit, attempt, snapshot }) {
  if (!attempt || !FAILED_ATTEMPT_STATUSES.has(attempt.status)) return false
  if (attempt.commit !== snapshot.sources.ecosystem.commit) return false
  if (mode === 'published') return true
  if (!attempt.candidateId && !attempt.coreCommit) return false
  if (attempt.coreCommit && attempt.coreCommit !== snapshot.sources.core.commit) return false
  if (
    (unit === 'admin' || unit === 'ai') &&
    attempt.uiCommit &&
    attempt.uiCommit !== snapshot.sources.ui.commit
  ) {
    return false
  }
  return true
}

function emptyReasons() {
  return Object.fromEntries(UNIT_ORDER.map(unit => [unit, []]))
}

function addReason(reasons, unit, reason) {
  if (!reasons[unit].includes(reason)) reasons[unit].push(reason)
}

export function computeSourceScope({
  mode = 'candidate',
  forceUnits,
  snapshot,
  baselines,
  roots,
}) {
  if (!['candidate', 'published'].includes(mode)) {
    throw new Error(`unknown source mode ${mode}`)
  }
  if (snapshot?.workflow?.stale) {
    return {
      schema: SCHEMA,
      mode,
      superseded: true,
      units: [],
      matrix: [],
      reasons: {},
      blocked: [],
      paused: [],
      snapshot,
    }
  }

  if (forceUnits) {
    const requested =
      forceUnits === 'all'
        ? [...UNIT_ORDER]
        : forceUnits.split(',').map(value => value.trim()).filter(Boolean)
    const unknown = requested.filter(unit => !UNITS[unit])
    if (unknown.length > 0) throw new Error(`unknown deployment unit(s): ${unknown.join(', ')}`)
    const unique = UNIT_ORDER.filter(unit => requested.includes(unit))
    return {
      schema: SCHEMA,
      mode,
      superseded: false,
      snapshot,
      units: unique,
      matrix: unique.map(unit => UNITS[unit]),
      reasons: Object.fromEntries(unique.map(unit => [unit, ['workflow_dispatch input']])),
      blocked: [],
      paused: [],
      sources: {},
      comparisons: Object.fromEntries(
        unique.map(unit => [
          unit,
          {
            ecosystem: {
              base: null,
              head: snapshot.sources.ecosystem.commit,
            },
            core:
              mode === 'candidate'
                ? { base: null, head: snapshot.sources.core.commit }
                : null,
            ui:
              mode === 'candidate' && unit !== 'playground'
                ? { base: null, head: snapshot.sources.ui.commit }
                : null,
          },
        ]),
      ),
    }
  }

  const reasons = emptyReasons()
  const blocked = []
  const paused = []
  const blockedUnits = new Set()
  const pausedUnits = new Set()
  const selected = new Set()
  const sourceDetails = {}

  for (const unit of UNIT_ORDER) {
    const row = baselineFor(baselines, unit)
    if (!row || row.status === 'ABSENT') {
      selected.add(unit)
      addReason(reasons, unit, 'no successful host baseline; initialize this unit')
      continue
    }
    if (row.status !== 'KNOWN' || !row.baseline) {
      blocked.push({
        unit,
        reason: 'last successful host baseline is unreadable',
        problems: row?.problems ?? [],
      })
      blockedUnits.add(unit)
    }
    if (
      row?.baseline &&
      failedAttemptMatchesTarget({
        mode,
        unit,
        attempt: row.lastAttempt,
        snapshot,
      })
    ) {
      paused.push({
        unit,
        reason:
          'the same source inputs failed on the host; wait for a relevant source change or force a maintainer retry',
        candidateId: row.lastAttempt.candidateId ?? null,
      })
      pausedUnits.add(unit)
    }
  }

  for (const unit of UNIT_ORDER) {
    const row = baselineFor(baselines, unit)
    if (!row?.baseline) continue
    const base = row.baseline
    const ecosystem = snapshot.sources.ecosystem
    if (base.appCommit !== ecosystem.commit) {
      if (
        !ensureCommit({
          repository: ecosystem.repository,
          root: roots.ecosystem,
          revision: base.appCommit,
        })
      ) {
        selected.add(unit)
        addReason(reasons, unit, 'last successful ecosystem commit is unavailable')
      } else if (!isAncestor(roots.ecosystem, base.appCommit, ecosystem.commit)) {
        selected.add(unit)
        addReason(reasons, unit, 'ecosystem source is not an ancestor of the target')
      } else {
        const paths = changedPaths(roots.ecosystem, base.appCommit, ecosystem.commit)
        const selection = selectUnits(paths)
        if (selection.units.includes(unit)) {
          selected.add(unit)
          addReason(reasons, unit, `ecosystem:${selection.reasons[unit] ?? selection.reasons.all}`)
        }
        sourceDetails.ecosystem = { base: base.appCommit, head: ecosystem.commit, paths }
      }
    }
  }

  if (mode === 'candidate') {
    for (const unit of UNIT_ORDER) {
      const row = baselineFor(baselines, unit)
      if (!row?.baseline) continue
      const base = row.baseline.coreCommit
      const core = snapshot.sources.core
      if (!base) {
        selected.add(unit)
        addReason(reasons, unit, 'legacy baseline has no Core source; initialize candidate')
        continue
      }
      if (base === core.commit) continue
      if (!ensureCommit({ repository: core.repository, root: roots.core, revision: base })) {
        selected.add(unit)
        addReason(reasons, unit, 'last successful Core commit is unavailable')
        continue
      }
      if (!isAncestor(roots.core, base, core.commit)) {
        selected.add(unit)
        addReason(reasons, unit, 'Core source is not an ancestor of the target')
        continue
      }
      const paths = changedPaths(roots.core, base, core.commit)
      const affecting = corePathsAffectDemo(paths)
      if (affecting.length > 0) {
        selected.add(unit)
        addReason(reasons, unit, `core:${affecting[0]}`)
      }
      sourceDetails.core = { base, head: core.commit, paths, affecting }
    }

    const ui = snapshot.sources.ui
    const uiRows = UNIT_ORDER.filter(unit => unit !== 'playground')
      .map(unit => {
        const row = baselineFor(baselines, unit)
        return row?.baseline
          ? { unit, base: row.baseline.uiCommit }
          : undefined
      })
      .filter(Boolean)
    const needUi = uiRows.some(({ unit, base }) => {
      const row = baselineFor(baselines, unit)
      return row?.baseline && (unit === 'admin' || unit === 'ai') && (!base || base !== ui.commit)
    })
    if (needUi) {
      const oldGraph = readUiGraphAt(roots.ui, ui.commit)
      const consumers = consumerRoots(roots.ecosystem)
      let unionGraphChanged = new Set()

      for (const { unit, base } of uiRows) {
        const row = baselineFor(baselines, unit)
        if (!row?.baseline) continue
        if (!base) {
          selected.add(unit)
          addReason(reasons, unit, 'legacy baseline has no UI source; initialize candidate')
          continue
        }
        if (base === ui.commit) continue
        if (!ensureCommit({ repository: ui.repository, root: roots.ui, revision: base })) {
          selected.add(unit)
          addReason(reasons, unit, 'last successful UI commit is unavailable')
          continue
        }
        if (!isAncestor(roots.ui, base, ui.commit)) {
          selected.add(unit)
          addReason(reasons, unit, 'UI source is not an ancestor of the target')
          continue
        }

        const paths = changedPaths(roots.ui, base, ui.commit)
        const baseGraph = readUiGraphAt(roots.ui, base)
        const targetGraph = readUiGraphAt(roots.ui, ui.commit)
        const result = uiPathsAffectConsumers({
          paths,
          oldGraph: baseGraph,
          newGraph: targetGraph,
          consumers,
        })
        if (result.units.includes(unit) || result.unknown.length > 0) {
          selected.add(unit)
          addReason(reasons, unit, `ui:${paths.find(path => path.startsWith('packages/')) ?? paths[0]}`)
        }
        for (const name of new Set([...baseGraph.keys(), ...targetGraph.keys()])) {
          if (paths.some(path => path.startsWith(`${targetGraph.get(name)?.dir ?? baseGraph.get(name)?.dir ?? ''}/`))) {
            unionGraphChanged.add(name)
          }
        }
        sourceDetails.ui = { base, head: ui.commit, paths }
      }
      sourceDetails.uiChangedPackages = [...unionGraphChanged].sort()
      if (oldGraph.size === 0) {
        for (const unit of ['admin', 'ai']) {
          selected.add(unit)
          addReason(reasons, unit, 'UI dependency graph is unreadable')
        }
      }
    }
  }

  const finalUnits = UNIT_ORDER.filter(
    unit =>
      selected.has(unit) &&
      !blockedUnits.has(unit) &&
      !pausedUnits.has(unit),
  )
  const unitReasons = Object.fromEntries(
    finalUnits.map(unit => [unit, reasons[unit]]),
  )
  const units = finalUnits
  const comparisons = Object.fromEntries(
    UNIT_ORDER.map(unit => {
      const row = baselineFor(baselines, unit)
      return [
        unit,
        {
          baselineStatus: row?.status ?? 'ABSENT',
          ecosystem: {
            base: row?.baseline?.appCommit ?? null,
            head: snapshot.sources.ecosystem.commit,
          },
          core:
            mode === 'candidate'
              ? {
                  base: row?.baseline?.coreCommit ?? null,
                  head: snapshot.sources.core.commit,
                }
              : null,
          ui:
            mode === 'candidate' && unit !== 'playground'
              ? {
                  base: row?.baseline?.uiCommit ?? null,
                  head: snapshot.sources.ui.commit,
                }
              : null,
        },
      ]
    }),
  )
  return {
    schema: SCHEMA,
    mode,
    superseded: false,
    snapshot,
    units,
    matrix: units.map(unit => UNITS[unit]),
    reasons: unitReasons,
    blocked,
    paused,
    sources: sourceDetails,
    comparisons,
  }
}

export function computeStaleUnits({
  mode = 'candidate',
  built,
  current,
  builtUnits,
  roots,
}) {
  if (!['candidate', 'published'].includes(mode)) {
    throw new Error(`unknown source mode ${mode}`)
  }
  const stale = new Set()
  const reasons = {}

  if (current.workflow?.stale) {
    for (const unit of builtUnits) {
      stale.add(unit)
      reasons[unit] = 'deployment workflow changed'
    }
  }

  if (mode === 'candidate') {
    const corePaths = []
    if (built.sources.core.commit !== current.sources.core.commit) {
      if (isAncestor(roots.core, built.sources.core.commit, current.sources.core.commit)) {
        corePaths.push(
          ...changedPaths(roots.core, built.sources.core.commit, current.sources.core.commit),
        )
      } else {
        for (const unit of builtUnits) {
          stale.add(unit)
          reasons[unit] = 'Core main is no longer a descendant of the built snapshot'
        }
      }
    }
    if (corePathsAffectDemo(corePaths).length > 0) {
      for (const unit of builtUnits) {
        stale.add(unit)
        reasons[unit] ??= `Core changed after build: ${corePathsAffectDemo(corePaths)[0]}`
      }
    }
  }

  if (built.sources.ecosystem.commit !== current.sources.ecosystem.commit) {
    if (isAncestor(roots.ecosystem, built.sources.ecosystem.commit, current.sources.ecosystem.commit)) {
      const paths = changedPaths(
        roots.ecosystem,
        built.sources.ecosystem.commit,
        current.sources.ecosystem.commit,
      )
      const selection = selectUnits(paths)
      for (const unit of builtUnits) {
        if (selection.units.includes(unit)) {
          stale.add(unit)
          reasons[unit] ??= `ecosystem changed after build: ${selection.reasons[unit] ?? selection.reasons.all}`
        }
      }
    } else {
      for (const unit of builtUnits) {
        stale.add(unit)
        reasons[unit] ??= 'ecosystem main is no longer a descendant of the built snapshot'
      }
    }
  }

  if (mode === 'candidate' && built.sources.ui.commit !== current.sources.ui.commit) {
    const uiUnits = builtUnits.filter(unit => unit === 'admin' || unit === 'ai')
    if (uiUnits.length > 0) {
      if (isAncestor(roots.ui, built.sources.ui.commit, current.sources.ui.commit)) {
        const paths = changedPaths(
          roots.ui,
          built.sources.ui.commit,
          current.sources.ui.commit,
        )
        const oldGraph = readUiGraphAt(roots.ui, built.sources.ui.commit)
        const newGraph = readUiGraphAt(roots.ui, current.sources.ui.commit)
        const result = uiPathsAffectConsumers({
          paths,
          oldGraph,
          newGraph,
          consumers: consumerRoots(roots.ecosystem),
        })
        for (const unit of uiUnits) {
          if (result.units.includes(unit) || result.unknown.length > 0) {
            stale.add(unit)
            reasons[unit] ??= `UI changed after build: ${paths[0]}`
          }
        }
      } else {
        for (const unit of uiUnits) {
          stale.add(unit)
          reasons[unit] ??= 'UI main is no longer a descendant of the built snapshot'
        }
      }
    }
  }

  return {
    schema: STALE_SCHEMA,
    units: UNIT_ORDER.filter(unit => stale.has(unit)),
    reasons,
    current,
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJson(file, value) {
  mkdirSync(dirname(resolve(file)), { recursive: true })
  writeFileSync(resolve(file), `${JSON.stringify(value, null, 2)}\n`)
}

function flag(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function main() {
  const args = process.argv.slice(2)
  const command = args[0]
  const roots = {
    ecosystem: resolve(flag(args, '--ecosystem-root') ?? process.cwd()),
    core: resolve(flag(args, '--core-root') ?? ''),
    ui: resolve(flag(args, '--ui-root') ?? ''),
  }

  if (command === 'scope') {
    const baselineFile = flag(args, '--baseline')
    const snapshotFile = flag(args, '--snapshot')
    const out = flag(args, '--out')
    if (!baselineFile || !snapshotFile || !out) {
      throw new Error('scope needs --baseline, --snapshot and --out')
    }
    const result = computeSourceScope({
      mode: flag(args, '--mode') ?? 'candidate',
      forceUnits: flag(args, '--force'),
      snapshot: readJson(snapshotFile),
      baselines: readJson(baselineFile),
      roots,
    })
    writeJson(out, result)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (command === 'stale') {
    const builtFile = flag(args, '--built')
    const currentFile = flag(args, '--current')
    const unitsFile = flag(args, '--units')
    const out = flag(args, '--out')
    if (!builtFile || !currentFile || !unitsFile || !out) {
      throw new Error('stale needs --built, --current, --units and --out')
    }
    const result = computeStaleUnits({
      mode: flag(args, '--mode') ?? 'candidate',
      built: readJson(builtFile),
      current: readJson(currentFile),
      builtUnits: readJson(unitsFile),
      roots,
    })
    writeJson(out, result)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  throw new Error('usage: demo-source-scope.mjs scope|stale [options]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
