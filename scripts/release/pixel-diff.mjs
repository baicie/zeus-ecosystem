/**
 * Pixel comparison that can say how much, not just whether.
 *
 * ## Why this exists
 *
 * The three visual gates answer "are the pixel bytes identical" — a hash
 * comparison. That answer is correct and unusable for a decision: two runs of
 * one build on one machine differ by a few hundred anti-aliased pixels, and a
 * hash calls that a difference. The gates knew it and recorded `NOT_RUN` for
 * the pixel half in the cases where a comparison would have been misleading,
 * which left the visual acceptance with nothing measured at all.
 *
 * This module measures: decode both PNGs, compare per pixel with a per-channel
 * tolerance, and report the fraction that differ and where they are. A caller
 * can then apply a threshold per scenario instead of a global one, and quote
 * the number it decided on.
 *
 * ## Why a decoder rather than a dependency
 *
 * The images are screenshots from one browser: 8-bit, non-interlaced, RGB or
 * RGBA, no palette. That is a small subset of PNG and `node:zlib` already does
 * the hard part (inflate). Pulling in a native image library for it would add a
 * build step to a release gate that has to run on three platforms.
 *
 * ## What it refuses
 *
 * A format it does not decode is an error, not a zero difference. Reporting
 * "identical" because the decoder bailed is the classic way a comparison gate
 * passes everything.
 */
import { inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Channels per pixel for the colour types that are decoded. */
const CHANNELS = { 2: 3, 6: 4 }

/**
 * Decodes a PNG into `{ width, height, channels, data }`.
 *
 * Supports bit depth 8, colour types 2 (RGB) and 6 (RGBA), and all five filter
 * types. Anything else throws with the reason, because a caller that silently
 * got no pixels would compare them as equal.
 */
export function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('not a PNG (bad signature)')
  }

  let offset = 8
  let header
  const idat = []

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const body = buffer.subarray(offset + 8, offset + 8 + length)

    if (type === 'IHDR') {
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bitDepth: body[8],
        colorType: body[9],
        compression: body[10],
        filter: body[11],
        interlace: body[12],
      }
    } else if (type === 'IDAT') {
      idat.push(body)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }

  if (!header) throw new Error('PNG has no IHDR')
  if (header.bitDepth !== 8) throw new Error(`unsupported bit depth ${header.bitDepth} (only 8)`)
  if (header.interlace !== 0) throw new Error('interlaced PNG is not supported')
  if (!(header.colorType in CHANNELS)) throw new Error(`unsupported colour type ${header.colorType} (only 2 and 6)`)
  if (header.compression !== 0 || header.filter !== 0) throw new Error('unsupported PNG compression/filter method')

  const channels = CHANNELS[header.colorType]
  const stride = header.width * channels
  const raw = inflateSync(Buffer.concat(idat))
  const expected = header.height * (stride + 1)
  if (raw.length < expected) {
    throw new Error(`PNG data is short: ${raw.length} bytes for ${header.width}x${header.height}`)
  }

  const pixels = Buffer.alloc(header.height * stride)
  let previous = Buffer.alloc(stride)

  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const out = pixels.subarray(y * stride, (y + 1) * stride)
    unfilter(filter, line, previous, out, channels)
    previous = out
  }

  return { width: header.width, height: header.height, channels, data: pixels }
}

/** The five PNG row filters, applied in place into `out`. */
function unfilter(filter, line, previous, out, channels) {
  const length = line.length
  switch (filter) {
    case 0:
      line.copy(out)
      return
    case 1:
      for (let i = 0; i < length; i += 1) {
        out[i] = (line[i] + (i >= channels ? out[i - channels] : 0)) & 0xff
      }
      return
    case 2:
      for (let i = 0; i < length; i += 1) out[i] = (line[i] + previous[i]) & 0xff
      return
    case 3:
      for (let i = 0; i < length; i += 1) {
        const left = i >= channels ? out[i - channels] : 0
        out[i] = (line[i] + ((left + previous[i]) >> 1)) & 0xff
      }
      return
    case 4:
      for (let i = 0; i < length; i += 1) {
        const left = i >= channels ? out[i - channels] : 0
        const upperLeft = i >= channels ? previous[i - channels] : 0
        out[i] = (line[i] + paeth(left, previous[i], upperLeft)) & 0xff
      }
      return
    default:
      throw new Error(`unknown PNG filter type ${filter}`)
  }
}

function paeth(left, above, upperLeft) {
  const estimate = left + above - upperLeft
  const toLeft = Math.abs(estimate - left)
  const toAbove = Math.abs(estimate - above)
  const toUpperLeft = Math.abs(estimate - upperLeft)
  if (toLeft <= toAbove && toLeft <= toUpperLeft) return left
  return toAbove <= toUpperLeft ? above : upperLeft
}

/**
 * Compares two decoded images and reports the differing fraction.
 *
 * ## The three numbers
 *
 *   * `differingFraction` — pixels whose channels all fall within `tolerance`
 *     count as the same. A tolerance of 0 is exact equality.
 *   * `regions` — a coarse 16×16 grid of which cells contain differences, so a
 *     report can say *where* rather than only *how much*. A diff concentrated
 *     in one strip (a clock, a latency readout) looks nothing like a diff
 *     spread over the layout.
 *   * `maxChannelDelta` — the worst single-channel difference, which separates
 *     anti-aliasing (small) from "a different colour was used" (large).
 *
 * Two images of different sizes are not compared into a fraction: the smaller
 * is compared against the top-left of the larger and the size mismatch is
 * reported separately, because a layout that changed height is a different
 * finding from a layout that moved a button.
 */
export function comparePngs(reference, actual, { tolerance = 0, grid = 16 } = {}) {
  const width = Math.min(reference.width, actual.width)
  const height = Math.min(reference.height, actual.height)
  const channels = Math.min(reference.channels, actual.channels)

  const cellsAcross = Math.ceil(width / grid)
  const cellsDown = Math.ceil(height / grid)
  const cells = new Uint32Array(cellsAcross * cellsDown)
  const cellTotals = new Uint32Array(cellsAcross * cellsDown)

  let differing = 0
  let maxChannelDelta = 0

  for (let y = 0; y < height; y += 1) {
    const rowA = y * reference.width * reference.channels
    const rowB = y * actual.width * actual.channels
    const cellRow = Math.floor(y / grid) * cellsAcross
    for (let x = 0; x < width; x += 1) {
      const a = rowA + x * reference.channels
      const b = rowB + x * actual.channels
      let different = false
      for (let channel = 0; channel < channels; channel += 1) {
        /* Alpha is ignored when either image has no alpha channel. */
        if (channels === 4 && channel === 3) continue
        const delta = Math.abs(reference.data[a + channel] - actual.data[b + channel])
        if (delta > maxChannelDelta) maxChannelDelta = delta
        if (delta > tolerance) different = true
      }
      const cell = cellRow + Math.floor(x / grid)
      cellTotals[cell] += 1
      if (different) {
        differing += 1
        cells[cell] += 1
      }
    }
  }

  const compared = width * height
  const regions = []
  for (let index = 0; index < cells.length; index += 1) {
    if (cells[index] === 0) continue
    regions.push({
      x: (index % cellsAcross) * grid,
      y: Math.floor(index / cellsAcross) * grid,
      fraction: cellTotals[index] === 0 ? 0 : cells[index] / cellTotals[index],
    })
  }
  regions.sort((left, right) => right.fraction - left.fraction)

  return {
    width,
    height,
    sizeMismatch:
      reference.width !== actual.width || reference.height !== actual.height
        ? {
            reference: { width: reference.width, height: reference.height },
            actual: { width: actual.width, height: actual.height },
          }
        : undefined,
    comparedPixels: compared,
    differingPixels: differing,
    differingFraction: compared === 0 ? 0 : differing / compared,
    maxChannelDelta,
    regions: regions.slice(0, 12),
    complete: compared === reference.width * reference.height && compared === actual.width * actual.height,
  }
}

/** Decodes and compares two PNG files' bytes. */
export function comparePngBuffers(referenceBuffer, actualBuffer, options = {}) {
  return comparePngs(decodePng(referenceBuffer), decodePng(actualBuffer), options)
}
