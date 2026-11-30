/**
 * Types for `pixel-diff.mjs`.
 *
 * The implementation is `.mjs` because both a `node`-run release script and a
 * `tsx`-run app gate import it, and the app gates typecheck with
 * `allowJs: false` — so the `.mjs` has no inferred type at their end. This
 * declaration must stay beside it (same basename) to be found.
 */

export interface DecodedPng {
  readonly width: number
  readonly height: number
  /** 3 for RGB, 4 for RGBA. */
  readonly channels: number
  readonly data: Buffer
}

export interface DiffRegion {
  readonly x: number
  readonly y: number
  readonly fraction: number
}

export interface PixelComparison {
  readonly width: number
  readonly height: number
  readonly sizeMismatch?: {
    readonly reference: { readonly width: number; readonly height: number }
    readonly actual: { readonly width: number; readonly height: number }
  }
  readonly comparedPixels: number
  readonly differingPixels: number
  /** 0..1, over the compared area. */
  readonly differingFraction: number
  readonly maxChannelDelta: number
  readonly regions: readonly DiffRegion[]
  readonly complete: boolean
}

export function decodePng(buffer: Buffer): DecodedPng

export function comparePngs(
  reference: DecodedPng,
  actual: DecodedPng,
  options?: { tolerance?: number; grid?: number },
): PixelComparison

export function comparePngBuffers(
  referenceBuffer: Buffer,
  actualBuffer: Buffer,
  options?: { tolerance?: number; grid?: number },
): PixelComparison
