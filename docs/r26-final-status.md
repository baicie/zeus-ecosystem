# R26.Final — status at the end of the 2026-12-02 session

**Baseline** `bb3a162` (zeus-ecosystem), `836171b8` (zeus), `b84eca3e` (zeus-ui)
**Production** all three units adopted, three sites serving, observation open

---

## What is true right now

### Production

| Unit | Image | Container | Started (UTC) | Restarts |
| --- | --- | --- | --- | --- |
| playground | `562a804b` | `c28c2789` | 08:04:36 | 0 |
| admin | `02232023` | `98fe1b6b` | 08:30:40 | 0 |
| ai | `5a3ba00c` | `55bfb645` | 09:15:50 | 0 |

Each has a `COMMITTED` journal and an `adopted.json` naming the digest it runs.
`ai-host` is stopped and kept.

### Observation

Opened 08:04:36Z — the earliest of the three actual container start times, not
a document commit. Minimum 48 hours. One sample taken: three 200s, Admin's
`integrity_check` ok, zero restarts, no anomalies.

`node scripts/deployment/observe.mjs` takes another. It writes nothing to the
host and restarts nothing.

### Engineering

`node --test scripts/__tests__/deployment/*.test.mjs` — 224 passing.

---

## Tasks

### A — production state and incident closure · **done**

Measured from the host, not from the documents: container ids, image ids,
digests, projects, health, `StartedAt`, restart counts, mounts, networks. All
three match their adoption records.

The incident index was corrected — the 2026-12-01 report still said "production
adoption not started" — without touching the failure records themselves.

`DATA_LOSS_UNKNOWN` stands. The 48 audit rows are all from 2026-11-16, fifteen
days before the incident, which is *consistent with* no loss and is not proof of
it. There is no pre-incident snapshot to compare against.

### B — `deploy:simulate` · **done, executed**

Three defects, each hidden behind the previous: three undeclared variables, a
scope that pinned a project name the simulation did not use, and a Playground
build that needs three sandbox origins nobody supplied.

`deploy:local` now runs end to end: four images built, four containers started,
four products `LOCAL_VALIDATED`, `STAGE2_LOCAL_INTEGRATION_PASS`.

### C — isolation matrix · **scenarios added, run in progress**

`REQUIRED_SCENARIOS` asked for one scenario per unit. Six now, and the verdict
had to change with them — `targetAcceptance === 'PASS'` made a scenario that
injected a failure unpassable by construction.

The matrix refused to run three times, each refusal correct:

1. two tags for one image — a deployment that replaced nothing proves nothing
2. no free port range
3. `matrix.local/…` tags missing — the matrix addresses images by digest under
   its own prefix

Baseline images were built from `b7fd3a4` so the comparison is real. The run is
executing; its report is the evidence and is not in this document.

### D — AI BYOK contract · **done**

23 checks pass against a real browser and a deterministic HTTP gateway: vault
creation, provider save, **the API key's absence from every browser store**,
streaming, history ordering, stop, five error statuses, four malformed streams,
reasoning deltas not shown as the answer, lock/unlock, wrong passphrase
rejected, conversations surviving a reload, zero page errors.

Three separate code paths were probing `/ai-host/` in a build that has no Host;
each is fixed and each was found by a real deployment, not by a test.

`LIVE_BLOCKED`: no commercial provider was contacted. A fixture stream is not a
provider that answered.

### E — AI rollback baseline · **baseline recorded, restore script ready**

`infra/deployment/production/ai/byok-baseline.json` records the digest,
platform, revision, compose shape and runtime configuration.

`CURRENT_VERSION_RESTORE` is implemented and not yet run: it pulls the digest,
checks its id, serves it, destroys the container, recreates it from the same
digest and compares the two responses.

`BYOK_CROSS_VERSION` is `NOT_RUN`. There is one BYOK image, and running it twice
is not an upgrade.

### F — independent product release · **done**

`--unit` and `--products` select a publication set derived from the contract.
`preflightRelease` no longer loops over the constant despite taking the
argument, and `publish-images` no longer builds its plan from it.

Verified by dry run: `--unit ai` plans `ai-workbench` alone.

### G — adoption lifecycle · **state machine added**

`legacyAdoption: true` describes how the projects were created and never
changes; reading it as "first adoption" made every later deployment replay the
adoption sequence. `adoptionState` derives LEGACY / ADOPTED / DRIFTED / UNKNOWN
from the record, the committed journals and what the containers report. Eleven
tests.

`adopted.json` now names the candidate the transaction ran rather than the
plan's — two different derivations that were being conflated.

### H — evidence · **partly**

The identity split is in place: product source, product artifact, delivery
tooling, runtime topology and evidence run are recorded separately rather than
being forced to agree.

Release evidence has not been regenerated for this session's commits; the
isolation report the bundle would carry is the one still running.

### I — observation · **open**

See above. Status stays `IN_PROGRESS` until 48 hours elapse.

### J — cleanup · **not started**

`ai-host` stays stopped and its data stays in place. The conditions in J4 are
not all met and this session does not meet them: the historical data's
responsibility is not fully classified, and the observation period is open.

---

## What this session did not establish

- A green isolation report. The run is in progress; until it finishes there is
  no evidence that the failure paths stay inside their units.
- `CURRENT_VERSION_RESTORE`. The script exists and has not been executed.
- Any cross-version capability for AI, which needs a second BYOK release.
- A live provider check, for want of credentials.
- 48 hours of observation.
