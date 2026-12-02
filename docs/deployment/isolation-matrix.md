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
| `candidate-startup-failure` | `before-up` | the candidate never runs; the previous stack returns |
| `after-health-failure` | `after-health` | the candidate is healthy and acceptance refuses it — the 2026-12-02 path |
| `sigkill-after-previous-stop` | `before-up` | killed with the previous stack down |
| `sigkill-before-acceptance-commit` | `after-acceptance` | killed at the last moment before commit |
| `sigkill-during-recovery` | `after-backup` | killed with backups made and nothing switched |

The `sigkill` names describe the *window* the failure leaves the host in. The
injection is the transaction's own `--fail-at`, which reaches the transaction
through `stageIsolation` only: the `production` stage refuses it outright, and
the isolation run uses a topology copy whose project names, state directories,
data directories and ports all carry the run id.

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

## 5. What has actually been run

2026-12-02: the matrix was extended to the eighteen cases and refused to start
because the only images available were two tags for the same build. Baseline
images were then built from `b7fd3a4` so the comparison is real; the run that
uses them is the next step, and its report is the evidence.
