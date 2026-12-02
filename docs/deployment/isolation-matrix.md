# Running the isolation matrix

**What it proves:** a deployment of one unit cannot reach another unit's
containers or data, on the success path *and* on every failure path the
transaction has.

**What it does not prove:** that a version upgrade is compatible. The matrix
compares two image sets, and a cross-version rehearsal is `deploy:rehearsal`,
not this.

---

## 1. Prerequisites

Four products, two tags each:

```
zeus-playground:matrix-base      zeus-playground:matrix-next
zeus-admin:matrix-base           zeus-admin:matrix-next
zeus-ai-host:matrix-base         zeus-ai-host:matrix-next
zeus-ai-workbench:matrix-base    zeus-ai-workbench:matrix-next
```

The matrix refuses to start when any is missing, and refuses when `base` and
`next` are the same image — two tags for one image cannot show that a
deployment replaced anything, and a run that tried would report isolation on a
deployment that never happened.

### Building them

`next` is the tree you are testing:

```
pnpm --filter @zeus-ecosystem/playground exec vite build --base /playground/
node scripts/release/build-image.mjs --product playground --tag matrix-next
node scripts/release/build-image.mjs --product admin --tag matrix-next
node scripts/release/build-image.mjs --product ai-host --tag matrix-next
node scripts/release/build-image.mjs --product ai-workbench --tag matrix-next
```

`base` is any earlier tree, built with its own commit in the identity so the
two images differ:

```
ZEUS_APP_COMMIT=<earlier-sha> node scripts/release/build-image.mjs \
  --product admin --tag matrix-base
```

The Playground also needs the sandbox build arguments, the same three the
Dockerfile requires:

```
VITE_ZEUS_SANDBOX_URL=http://127.0.0.1:8081/sandbox.html \
VITE_ZEUS_SANDBOX_ORIGIN=http://127.0.0.1:8081 \
VITE_ZEUS_PLAYGROUND_HOST_ORIGINS=http://127.0.0.1:8080 \
ZEUS_APP_COMMIT=<earlier-sha> node scripts/release/build-image.mjs \
  --product playground --tag matrix-base
```

## 2. Running

```
ZEUS_MATRIX_OUT=/tmp/matrix-out node scripts/deployment/isolation-matrix.mjs
```

Eighteen cases: three units, six scenarios each.

| Scenario | Injects | What it is for |
| --- | --- | --- |
| `successful-deployment` | none | the happy path stays inside its project |
| `candidate-startup-failure` | `matrix-bad` image | the candidate is created and exits before health; the previous stack returns |
| `after-health-failure` | `after-health` | the candidate is healthy and acceptance refuses it — the 2026-12-02 path |
| `sigkill-after-previous-stop` | real SIGKILL at `AFTER_ALL_PREVIOUS_STOPPED` | killed with the previous stack down |
| `sigkill-before-acceptance-commit` | real SIGKILL at `BEFORE_ACCEPTANCE_COMMIT` | killed at the last moment before commit |
| `sigkill-during-recovery` | real SIGKILL at `DURING_RECOVERY` | killed after the rollback began and before it repaired containers |

The `sigkill` names describe the *window* the failure leaves the host in. Those
three cases set `ZEUS_TEST_CHECKPOINTS`, wait for the marker the transaction
writes and send SIGKILL to the deployment process. Recovery is then a separate
`deploy.mjs recover` invocation reading the journal the dead process left — a
`--fail-at` exception caught by the transaction's own rollback would not
exercise that entry point.

`candidate-startup-failure` derives `matrix-bad` from the real candidate:
the same filesystem and labels, with an entrypoint that exits immediately.
Compose creates the container, it exits, health never passes, and the
transaction restores the previous stack.

Checkpoints are accepted through `stageIsolation` only. The production stage
refuses `ZEUS_TEST_CHECKPOINTS` before it reads it, and the isolation run uses
a topology copy whose project names, state directories, data directories and
ports all carry the run id.

## 3. What a case asserts

- **The failure happened** — a scenario that injects a failure and then reports
  a successful deployment was not exercising the scenario.
- **The unit came back** — `targetRecovery` is `ROLLED_BACK`.
- **No foreign container moved** — no stop, kill, die, rename, destroy or
  restart on a container outside the unit, read from the Docker event stream.
- **No foreign data moved** — the foreign data directories are the same bytes.
- **The foreign units still answer** — both other units serve a 200.

A successful deployment is expected to pass acceptance. A failure scenario is
expected to fail it — reading `PASS` as the requirement for every row made the
failure rows unpassable by construction, which is why the verdict was changed
in the same commit that added them.

## 4. Reading the report

`<out>/isolation-matrix.json` carries `passed`, the run id and every case.
`deploymentIsolationPasses` re-derives the verdict from the rows, so a report
that says `passed: true` next to a foreign mutation fails when read by the
release candidate.

A report from an earlier tooling commit is not evidence for this one: the
release candidate compares `toolingCommit` and `scopePolicySha256` against its
own.

The release evidence file is written from the matrix, not hand-edited:

```
node scripts/deployment/write-isolation-evidence.mjs \
  --matrix temp/deploy/isolation-r26-final/isolation-matrix.json
```

It refuses a diagnostic selection, a non-passing run, a missing unit/scenario
or a report whose cases do not re-derive as 18 PASS rows.

## 5. What has actually been run

2026-12-02: the matrix was extended to eighteen cases. A first complete run
was 2 PASS / 16 FAIL; all four defects it exposed were fixed, and a re-run was
started.

2026-12-03: `ZEUS_MATRIX_RUN=r26final3` passed 18/18 on tooling commit
`da7ddbc30c51` — a macOS arm64 Docker engine against `linux/arm64` baseline and
candidate images. All three SIGKILL cases recorded `processKilled: true` at
their named checkpoint and were recovered by a separate `deploy:recover`
process. Every failure case recorded `failureActuallyInjected: true`; the three
startup-failure cases used `candidateVariant: "bad"`. In all 18 cases
`foreignContainerEvents` and `foreignDataMutations` were empty and every
foreign unit kept answering. The report records the host platform; it does not
claim the run was on Linux AMD64.
