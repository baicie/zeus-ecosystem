/**
 * What adoption state a unit is actually in.
 *
 * ## Why the boolean is not the answer
 *
 * `topology.json` carries `legacyAdoption: true` for all three units, and it
 * stays true: it describes how the projects were *created*, not what state they
 * are in now. Reading it as "this deployment is a first adoption" makes every
 * later deployment behave like an adoption — capture the previous topology,
 * rename the previous containers, replay the previous compose — which is the
 * right sequence the first time and unnecessary work afterwards.
 *
 * Worse, it cannot detect the state that actually needs attention: a unit whose
 * containers no longer match its adoption record. That is drift, and a boolean
 * that says "legacy" forever cannot express it.
 *
 * ## The four states
 *
 *   LEGACY    no committed adoption record and no journal: the project exists
 *             and this repository has not deployed it
 *   ADOPTED   a committed journal and an adoption record whose digests are the
 *             images the containers run
 *   DRIFTED   an adoption record exists and the running images are not its
 *   UNKNOWN   the facts needed to decide are missing or unreadable
 *
 * The decision is made from three things the host and the repository already
 * record — the adoption record, the committed journals, and what the containers
 * report — and never from a constant.
 */

export const ADOPTION_STATES = Object.freeze(['LEGACY', 'ADOPTED', 'DRIFTED', 'UNKNOWN'])

/**
 * @param {object} input
 * @param {string} input.unit
 * @param {object|undefined} input.adoption      the parsed adopted.json, if any
 * @param {Array<object>} input.journals         journals for this unit
 * @param {object|undefined} input.running       `{ [product]: imageDigest }` measured from the host
 * @param {string|undefined} input.why           why a measurement is missing
 */
export function adoptionState({ unit, adoption, journals = [], running, why }) {
  const committed = journals.filter(journal => journal?.phase === 'COMMITTED')

  if (why) {
    return { state: 'UNKNOWN', why, unit }
  }
  if (!running || Object.keys(running).length === 0) {
    return {
      state: 'UNKNOWN',
      why: 'no container state was measured; the adoption cannot be compared with what is running',
      unit,
    }
  }

  if (!adoption) {
    /*
     * No record. Two different situations, and the difference decides whether
     * a deployment may proceed: a project this repository never touched is
     * LEGACY and a first adoption is the right thing to do; a project with a
     * committed journal but no record is a repository whose record was lost,
     * and that is UNKNOWN — adopting it again would capture a topology this
     * repository itself produced.
     */
    if (committed.length > 0) {
      return {
        state: 'UNKNOWN',
        why: `a committed journal exists for ${unit} but no adoption record does; the record was lost or never written`,
        unit,
      }
    }
    return { state: 'LEGACY', why: 'no adoption record and no committed journal', unit }
  }

  const products = adoption.products ?? {}
  const entries = Object.entries(products)
  if (entries.length === 0) {
    return { state: 'UNKNOWN', why: 'the adoption record names no products', unit }
  }

  /*
   * The record has to name the candidate the committed journal recorded.
   *
   * Product digests alone were not enough: all three production records written
   * by the pre-fix code carry the approved plan's candidate, while their
   * journals carry the transaction's. The images matched, so the old reader
   * called the unit ADOPTED and would have deployed against a record that no
   * journal can explain. The comparison is skipped when either side does not
   * record a candidate, so records written before that field existed remain
   * readable rather than becoming silently invalid.
   */
  const latestCommitted = committed[0]
  if (!latestCommitted) return { state: 'UNKNOWN', why: 'the adoption has no COMMITTED journal', unit }
  if (
    typeof adoption.candidateId === 'string' &&
    typeof latestCommitted?.candidateId === 'string' &&
    adoption.candidateId !== latestCommitted.candidateId
  ) {
    return {
      state: 'DRIFTED',
      why:
        `the adoption names candidate ${adoption.candidateId.slice(7, 19)}, ` +
        `the latest committed journal names ${latestCommitted.candidateId.slice(7, 19)}`,
      unit,
      committedJournals: committed.length,
    }
  }

  const drifted = []
  for (const [product, recorded] of entries) {
    const actual = running[product]
    if (actual === undefined) {
      drifted.push(`${product}: the adoption names it, nothing is running`)
      continue
    }
    /*
     * The record stores the manifest digest; a container reports its image id,
     * which on a single-platform image is the same value. Where they differ the
     * comparison is the deployment's own — `assertPlanIsCurrent` accepts the
     * config or the manifest digest for exactly this reason.
     */
    if (actual !== recorded && actual !== adoption.configDigests?.[product]) {
      drifted.push(`${product}: adopted ${String(recorded).slice(7, 19)}, running ${String(actual).slice(7, 19)}`)
    }
  }
  for (const product of Object.keys(running)) {
    if (!(product in products)) drifted.push(`${product}: running and not in the adoption`)
  }

  if (drifted.length > 0) {
    return { state: 'DRIFTED', why: drifted.join('; '), unit, committedJournals: committed.length }
  }
  return {
    state: 'ADOPTED',
    why: `${committed.length} committed journal(s); the running images are the adopted ones`,
    unit,
    committedJournals: committed.length,
  }
}

/**
 * Whether a unit in this state may be deployed by the ordinary path.
 *
 * ADOPTED is the ordinary path: the record matches what runs, so the deployment
 * captures the previous state it can see and the rollback target is the record.
 * LEGACY takes the adoption path — capture, rename, replay — because there is
 * nothing else to reproduce.
 *
 * DRIFTED and UNKNOWN refuse. A deployment onto a host whose running images are
 * not the adopted ones would either overwrite the thing that drifted or record
 * a rollback target that is not what was running.
 */
export function mayDeploy({ state }) {
  return state === 'ADOPTED' || state === 'LEGACY'
}
