/**
 * The identity every gate report carries.
 *
 * ## Why a report needs one
 *
 * The Release Candidate aggregates twelve gate reports and had no way to tell
 * whether any of them described the tree under test. `reportMatchesCandidate`
 * asks for a `sourceCommit`; the gates did not write one, so every report came
 * back `UNSTAMPED` and — once UNSTAMPED stopped counting as a pass — the whole
 * `browser-gates` dimension went INCOMPLETE.
 *
 * That was the correct verdict on the evidence available. The fix is not to
 * loosen the reader; it is to make the reports say what they ran against.
 *
 * ## What it records
 *
 * The commit the gate ran on and the lockfile it resolved against, plus the
 * time. Not the images: a source-level gate tests the tree, and a container
 * gate tests an artifact — confusing the two is what lets a stale container
 * result stand in for a source test.
 *
 * ## Cache invalidation is the point
 *
 * A gate that re-runs on an unchanged tree produces the same identity, and one
 * that runs on a moved tree produces a different one. A reader comparing the
 * two does not have to know when the file was written.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'

export interface GateIdentity {
  /** The commit the gate ran on, or absent when neither git nor `ZEUS_APP_COMMIT` says. */
  readonly sourceCommit?: string
  /** The lockfile the gate resolved against. */
  readonly lockfileSha256?: string
  /** When the identity was read. */
  readonly recordedAt: string
}

/**
 * The identity fields to merge into a gate's report.
 *
 * `root` is the repository root, so the lockfile and git both resolve from the
 * same place regardless of which app's directory the gate runs in.
 */
export function gateIdentity(root: string): GateIdentity {
  const top = resolve(root)
  return {
    sourceCommit: readCommit(top),
    lockfileSha256: readLockfileDigest(top),
    recordedAt: new Date().toISOString(),
  }
}

/**
 * The commit the tree is at.
 *
 * `ZEUS_APP_COMMIT` wins when set: a container build has no `.git`, and the
 * commit a build was started from is not always what a checkout inside the
 * build context would report.
 */
function readCommit(root: string): string | undefined {
  const fromEnvironment = process.env.ZEUS_APP_COMMIT
  if (typeof fromEnvironment === 'string' && /^[0-9a-f]{40}$/.test(fromEnvironment)) {
    return fromEnvironment
  }
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    /*
     * No git and no environment variable means the report cannot be attributed.
     * Returning `undefined` makes it `UNSTAMPED`, which the aggregator refuses —
     * an honest "unknown" rather than a plausible wrong answer.
     */
    return undefined
  }
}

function readLockfileDigest(root: string): string | undefined {
  for (const name of ['pnpm-lock.yaml', 'package-lock.json']) {
    const file = join(root, name)
    if (existsSync(file)) {
      return createHash('sha256').update(readFileSync(file)).digest('hex')
    }
  }
  return undefined
}

/**
 * Merges the identity into a report before it is written.
 *
 * A spread rather than a mutation so a caller that builds its report inline
 * does not have to change its shape.
 */
export function withGateIdentity<T extends Record<string, unknown>>(root: string, report: T): T & GateIdentity {
  return { ...gateIdentity(root), ...report }
}
