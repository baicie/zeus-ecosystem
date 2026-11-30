/**
 * What a candidate *is*, in one place, so two readers cannot disagree.
 *
 * ## Why this is its own module
 *
 * `candidateIdentity` lived in `release-candidate.mjs`, and the visual
 * acceptance needed it too. Importing the aggregate from the acceptance made a
 * cycle — `release-candidate` imports the acceptance reader to answer its
 * `design-review` dimension, and the acceptance imports the aggregate to
 * compute the id — which deadlocked when the acceptance was the entry point:
 * the dynamic `import()` returned a module whose `buildCandidate` was still
 * undefined, and the top-level `await` never settled.
 *
 * A leaf module both sides import is the fix. This one imports only
 * `node:crypto`, so it cannot participate in a cycle.
 *
 * ## What the id covers
 *
 * A timestamp is not an identity: two runs of the same tree an hour apart would
 * get different ids, and a run of a changed tree would keep the same one. The
 * id is a digest over the things that decide what gets deployed — the ecosystem
 * commit, the lockfile, the published pair, and the four images if they are
 * known. Recompute it and the same inputs give the same id.
 */
import { createHash } from 'node:crypto'

export function candidateIdentity({ commit, lockfileSha256, pair, images }) {
  const imageLines = Object.entries(images ?? {})
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([product, digest]) => `${product}=${digest}`)
  const material = [
    `ecosystem=${commit}`,
    `lockfile=${lockfileSha256 ?? 'unknown'}`,
    `core=${pair?.core?.commit ?? 'unknown'}`,
    `ui=${pair?.ui?.commit ?? 'unknown'}`,
    ...imageLines,
  ].join('\n')
  return {
    candidateId: `sha256:${createHash('sha256').update(material).digest('hex')}`,
    ecosystemCommit: commit,
    lockfileSha256: lockfileSha256 ?? null,
    coreCommit: pair?.core?.commit ?? null,
    uiCommit: pair?.ui?.commit ?? null,
    images: images ?? {},
  }
}
