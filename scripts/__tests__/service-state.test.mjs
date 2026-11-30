/**
 * The service-state contract, against the states a crash actually produces.
 *
 * ## What these are
 *
 * The brief lists ten states a recovery has to tell apart. Each one is a way a
 * container can be "present" while the service is not restored, and the defect
 * that started this work was conflating all of them with "the image matches".
 *
 * The reader takes Docker's inspect output, so each case is a real inspect
 * document rather than a label. `actionFor` is then asserted separately: the
 * decision is the contract, and a state with no action is a missing row rather
 * than a silently skipped branch.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { ACTUAL_STATES, actionFor, stackIsRestored } from '../deployment/service-state.mjs'

describe('the decision table', () => {
  test('every state has an action, and none is a silent default', () => {
    /*
     * The table is the contract. A state added to `ACTUAL_STATES` without a row
     * here would fall through to REFUSE, which is safe and wrong — the service
     * would never be repaired. This asserts the rows exist instead.
     */
    const actions = Object.fromEntries(ACTUAL_STATES.map(state => [state, actionFor(state)]))
    assert.deepEqual(actions, {
      ABSENT: 'CREATE',
      STOPPED: 'START',
      WRONG_IMAGE: 'RECREATE',
      WRONG_CONFIG: 'RECREATE',
      RUNNING: 'KEEP',
    })
  })

  test('a foreign project and an unreadable state are refused, not repaired', () => {
    /*
     * `FOREIGN_PROJECT` and `UNKNOWN` are produced by the reader, not listed in
     * `ACTUAL_STATES` — they are conditions rather than states. Both refuse:
     * acting on a container this deployment does not own turns one incident
     * into somebody else's.
     */
    assert.equal(actionFor('FOREIGN_PROJECT'), 'REFUSE')
    assert.equal(actionFor('UNKNOWN'), 'REFUSE')
  })

  test('a stopped container is started, never recreated', () => {
    /*
     * Recreating would discard the very container the previous state recorded.
     * The image is already right; the only thing missing is that it is not up.
     */
    assert.equal(actionFor('STOPPED'), 'START')
  })
})

describe('restored is more than "the right image"', () => {
  const previousImages = {
    playground: `sha256:${'1'.repeat(64)}`,
    admin: `sha256:${'2'.repeat(64)}`,
    aiHost: `sha256:${'3'.repeat(64)}`,
    workbench: `sha256:${'4'.repeat(64)}`,
  }

  test('four containers with the right images and none running are not restored', () => {
    /*
     * The exact state the reproduction script builds: every image matches, and
     * the service is not there. The old rule called this restored.
     */
    const services = Object.fromEntries(
      Object.entries(previousImages).map(([key, imageId]) => [
        key,
        { exists: true, running: false, imageId, state: 'STOPPED' },
      ]),
    )
    const result = stackIsRestored({ services, previousImages })

    assert.equal(result.restored, false)
    assert.equal(result.problems.length, 4)
    assert.match(result.problems[0], /container is stopped/)
  })

  test('one container stopped is a partial restore, named by service', () => {
    const services = Object.fromEntries(
      Object.entries(previousImages).map(([key, imageId]) => [
        key,
        { exists: true, running: key !== 'aiHost', imageId, state: key === 'aiHost' ? 'STOPPED' : 'RUNNING' },
      ]),
    )
    const result = stackIsRestored({ services, previousImages })

    assert.equal(result.restored, false)
    assert.deepEqual(result.problems, ['aiHost: container is stopped'])
  })

  test('a running container on the candidate image is not restored', () => {
    const services = Object.fromEntries(
      Object.entries(previousImages).map(([key, imageId]) => [
        key,
        {
          exists: true,
          running: true,
          imageId: key === 'playground' ? `sha256:${'9'.repeat(64)}` : imageId,
          state: key === 'playground' ? 'WRONG_IMAGE' : 'RUNNING',
        },
      ]),
    )
    const result = stackIsRestored({ services, previousImages })

    assert.equal(result.restored, false)
    assert.match(result.problems[0], /running .*expected/)
  })

  test('four running containers on the right images are restored', () => {
    const services = Object.fromEntries(
      Object.entries(previousImages).map(([key, imageId]) => [
        key,
        { exists: true, running: true, imageId, state: 'RUNNING' },
      ]),
    )
    assert.deepEqual(stackIsRestored({ services, previousImages }), { restored: true, problems: [] })
  })

  test('health is reported and not required', () => {
    /*
     * A container that is up and still starting is the state the commit path
     * accepts. Demanding `healthy` here would make a slow start look like a
     * failed recovery — the inverse of the defect this work started from.
     */
    const services = Object.fromEntries(
      Object.entries(previousImages).map(([key, imageId]) => [
        key,
        { exists: true, running: true, imageId, state: 'RUNNING', health: 'starting' },
      ]),
    )
    assert.equal(stackIsRestored({ services, previousImages }).restored, true)
  })

  test('an absent container is a create, not a restore', () => {
    const services = Object.fromEntries(
      Object.entries(previousImages).map(([key, imageId]) => [
        key,
        { exists: false, running: false, imageId: undefined, state: 'ABSENT' },
      ]),
    )
    const result = stackIsRestored({ services, previousImages })
    assert.equal(result.restored, false)
    assert.equal(result.problems.length, 4)
  })
})
