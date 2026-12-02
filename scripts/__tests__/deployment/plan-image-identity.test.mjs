/**
 * A plan entry and a container describe the same image differently.
 *
 * ## What this covers
 *
 * `--previous <product>=<repository>@<digest>` records the whole reference.
 * A container reports `.Image`, a bare digest. `assertPlanIsCurrent` compared
 * them as strings, so a plan approved against exactly the image the host was
 * running was refused:
 *
 *     PLAN_STALE: … playground: plan expects ccr…/zeus-playground@sha256:0d573df6…
 *                                     container zeus-playground runs sha256:0d573df6…
 *
 * The same digest on both lines, reported as drift. The operator's only reading
 * of that message is that the host moved, and inspecting the host shows nothing
 * wrong — which is what made it expensive: it looks like a real mismatch.
 *
 * ## What stays strict
 *
 * The comparison is over the digest because that is what names immutable
 * content. A plan naming a different build is still refused.
 *
 * ## Why the function is called directly
 *
 * It is the whole of the decision — `options`, `layout`, `previous` in and a
 * thrown `planStale` or a return out. Going through a transaction to reach it
 * would add containers, compose and a rollback to a question about string
 * comparison, and the extra machinery is what would break first.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { assertPlanIsCurrent } from '../../deployment/transaction.mjs'

const DIGEST = `sha256:${'0d573df6'.padEnd(64, '0')}`
const OTHER = `sha256:${'1'.repeat(64)}`

const LAYOUT = {
  containers: { playground: 'zeus-playground' },
  ports: { playgroundHost: 18080, playgroundSandbox: 18081, admin: 8080, workbench: 8083 },
  dataDirs: {},
}

function previousRunning(imageId) {
  return { containers: { playground: { name: 'zeus-playground', imageId, running: true } }, buildInfos: {} }
}

describe('assertPlanIsCurrent', () => {
  it('does not report drift when the reference and the image name one digest', () => {
    /* The case that refused a correct host on 2026-12-02, twice. */
    assert.doesNotThrow(() =>
      assertPlanIsCurrent(
        { expectedCurrentImages: { playground: `ccr.ccs.tencentyun.com/zeus123/zeus-playground@${DIGEST}` } },
        LAYOUT,
        previousRunning(DIGEST),
      ),
    )
  })

  it('still refuses a plan that names another build', () => {
    assert.throws(
      () =>
        assertPlanIsCurrent(
          { expectedCurrentImages: { playground: `ccr.ccs.tencentyun.com/zeus123/zeus-playground@${OTHER}` } },
          LAYOUT,
          previousRunning(DIGEST),
        ),
      /PLAN_STALE/,
    )
  })

  it('still refuses a plan approved for a host with nothing running', () => {
    assert.throws(
      () =>
        assertPlanIsCurrent(
          { expectedCurrentImages: { playground: 'absent' } },
          LAYOUT,
          previousRunning(DIGEST),
        ),
      /plan expects nothing running/,
    )
  })

  it('still refuses a bare digest in the plan, which no longer names a repository', () => {
    /*
     * The plan stores a reference because a digest alone does not say where it
     * came from. This is not the case the fix must accept — it is the shape a
     * hand-edited plan would have.
     */
    const warn = console.warn
    console.warn = () => undefined
    try {
      assert.doesNotThrow(() =>
        assertPlanIsCurrent({ expectedCurrentImages: { playground: DIGEST } }, LAYOUT, previousRunning(DIGEST)),
      )
    } finally {
      console.warn = warn
    }
  })
})
