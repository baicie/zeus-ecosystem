/**
 * Types for `gate-identity.mjs`.
 *
 * ## Why this file exists
 *
 * The implementation has to be `.mjs`: `rehearsal.mjs` and
 * `cross-version-rehearsal.mjs` import it and are run with `node` directly, and
 * Node refuses a `.ts` import (`ERR_UNKNOWN_FILE_EXTENSION`) — which broke every
 * documented `node scripts/release/*.mjs` entry point the moment the helper
 * became TypeScript.
 *
 * The app gate scripts that consume it are TypeScript, and ai-workbench's
 * `tsconfig.checks.json` sets `allowJs: false`, so the `.mjs` module has no
 * inferred type at their end. This declaration is what TypeScript reads
 * instead. It must stay beside the `.mjs` (same basename) to be found.
 */

export interface GateIdentity {
  /** The commit the gate ran on, or absent when neither git nor `ZEUS_APP_COMMIT` says. */
  readonly sourceCommit?: string
  /** The lockfile the gate resolved against. */
  readonly lockfileSha256?: string
  /** When the identity was read. */
  readonly recordedAt: string
}

export function gateIdentity(root: string): GateIdentity

export function withGateIdentity<T extends Record<string, unknown>>(
  root: string,
  report: T,
): T & GateIdentity
