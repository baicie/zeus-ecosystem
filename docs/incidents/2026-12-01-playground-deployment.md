# Incident: a Playground deployment took down Admin and AI

**Date** 2026-12-01
**Duration of the outage** approximately 2 minutes between the first wrong stop
and the operator's manual rebuild; the Admin and AI endpoints returned 502 for
that window
**Severity** production outage, two of three public products
**Status** service restored · data integrity `DATA_LOSS_UNKNOWN` · defects **partly**
fixed — see [`2026-12-02-playground-adoption-attempts.md`](./2026-12-02-playground-adoption-attempts.md),
which found two of the fixes incomplete: the rollback could not remove a
container it had renamed, and the snapshot replay restarted the candidate
· production adoption **completed 2026-12-02** — see
[`2026-12-02-adoption-complete.md`](./2026-12-02-adoption-complete.md)

---

## 1. What happened

A deployment of the Playground unit — one product, one service, one compose
project — ran with a correctly approved plan, a correct layout and a correct
scope. It:

1. renamed and stopped **all four** production containers;
2. started a new Playground container, which exited because of a nginx
   configuration mount;
3. entered automatic rollback, which judged Admin, AI Host and AI Workbench
   `FOREIGN_PROJECT` and correctly **refused to repair them**;
4. then removed all three in its stale-container pass, and restored their
   databases from the pre-deployment snapshot;
5. left the journal at `RECOVERY_REQUIRED`.

Admin and AI were gone. The Playground came back because rollback replayed its
own previous compose successfully.

The operator rebuilt Admin and AI by hand from their original compose files and
environment files. All three public endpoints answered within minutes.

---

## 2. Why it happened

### 2.1 The scope existed and was not used

`stageProduction` passed `transactionServices: ['playground']`. Exactly one
function read it — the reverse plan check. Everything that actually moved
something read the full layout:

| Path | What it read | Consequence |
| --- | --- | --- |
| `capturePreviousState` | every container in the layout | a previous-state record naming four services |
| `stopPreviousContainers` | that record | four containers renamed and stopped |
| `waitForHealth` | all four products' URLs | a Playground deployment waited on Admin's health |
| `assertPortOwnership` | every port on the host | a Playground deployment refused because Admin held 8080 |
| `backupDatabases` | `previous.containers` | Admin's and AI's databases captured and restored |
| rollback cleanup | every name in the layout | three foreign containers removed |

### 2.2 A refusal that did not terminate anything

The rollback *did* detect the foreign containers:

```
refusing to repair containers this deployment does not own:
  admin: FOREIGN_PROJECT; aiHost: FOREIGN_PROJECT; workbench: FOREIGN_PROJECT
```

and twelve lines later ran `docker rm -f` on all three. The refusal was a log
line, not a decision — the cleanup loop re-decided from a container **name**,
and a name is a string an operator can give any container.

### 2.3 A comparison that could not succeed

The stale-container pass read:

```js
if (actual && actual !== previousImages[nameToKey(layout, name)]) { remove(name) }
```

For a service outside the deployment, `previousImages` has no entry. The
comparison is `sha256:… !== undefined`, which is true for every foreign
container, which authorised its removal.

### 2.4 The candidate could not have started anyway

The new image's entrypoint renders `/etc/nginx/templates/default.conf.template`
into `/etc/nginx/conf.d/default.conf`. Production mounted the host's
`nginx.conf` over that exact path, read-only. The render failed and the
container exited:

```
20-envsubst-on-templates.sh: can't create /etc/nginx/conf.d/default.conf: Read-only file system
```

The old image has no `/etc/nginx/templates/` directory, so the render was a
no-op there — which is why the conflict only appeared on the first upgrade.

---

## 3. Why the existing tests did not catch it

`fault-matrix.sh` and the recovery matrix deploy **four services as one compose
up in one project**. That project cannot fail the way production did, because
every service in it belongs to the deployment. Passing those matrices said
nothing about a topology of three separate projects, and they were treated as
sufficient evidence for deploying into one.

The scope tests that did exist asserted that `transactionServices` was passed —
which it was. Nothing asserted that a service outside it was never stopped.

---

## 4. What changed

**The scope is a value.** `buildDeploymentScope` computes one immutable scope
from the approved unit and the measured topology, hashes it, persists it in the
journal, and every mutating path reads it. A previous-state record wider than
the scope is refused when it is read, so a journal from an older build cannot
repeat the incident.

**Mutations go through one gate.** `mutation-guard.mjs` performs the operation;
there is no exported way to perform one that skips the check. Ownership is the
compose project label and — where the transaction recorded one — the container
id. A refusal throws, is audited with `REFUSED` and `not attempted`, and the
operation does not run.

**Two image generations, one compose.** The nginx contract is read from the
image itself; the legacy mount is a compose override passed only for an image
that needs it. The CSP is unchanged.

**Seven defects found while wiring it up**, each of which would have broken the
production cutover in its own way:

- `assertPortOwnership` checked every port on the host, not the unit's;
- the Admin template never pinned `PORT`, and image defaults differ (8080 vs 8787);
- the transaction wrote `ZEUS_ADMIN_VOLUME`/`ZEUS_AI_VOLUME`, which no template
  reads — production silently used its own defaults;
- `writeProductionProvenance` hardcoded the nginx dist path, so a production
  Admin deployment died before stopping anything;
- `acceptEmail` vs `acceptanceEmail`: the production stage passed one name, the
  transaction read the other, and only the Admin unit reads it;
- `readImageBuildInfo` took no root, so it resolved against the caller's cwd;
- `apps/*/src/` is not a git pathspec. `git diff` matched nothing, so a commit
  that changed three Admin source files was reported `EQUIVALENT`. The import
  closure covered it by accident, which is why it looked healthy.

---

## 5. Evidence

**Isolation matrix** — three real compose projects from the production
templates, one deployment at a time through the real transaction, measured
against Docker's event stream:

| unit | target | foreign container events | foreign data mutations | foreign available |
| --- | --- | --- | --- | --- |
| playground | PASS | 0 | 0 | yes |
| admin | PASS | 0 | 0 | yes |
| ai | PASS | 0 | 0 | yes |

**Regression tests** — `incident-2026-12-01.test.mjs` reproduces the decision
sequence with a recorder where Docker would be and asserts the foreign
operations were never issued. 477 tests pass.

**Production** was not touched by any of the above: all four containers have
been up continuously since the manual recovery and all three endpoints answer.

---

## 6. Data

| product | check | result |
| --- | --- | --- |
| Admin | `PRAGMA integrity_check` | ok |
| Admin | users / sessions / audit rows | 1 / 0 / 48, newest **2026-11-16** — before the incident |
| AI | both `ai-host.sqlite` and `ai.sqlite` integrity | ok |
| AI | seeded replay events | 3 per database; `ZEUS_AI_PUBLIC_REPLAY=true` refuses writes |
| AI | workspace archive | 3 entries, intact |

The four containers were restarted from the image ids recorded in
`previous-state.json`, with their data directories mounted from the same host
paths. That is **consistent with** no loss. It is not proof: no snapshot exists
from before the incident to compare against, so the closure says
`DATA_LOSS_UNKNOWN` and keeps the question open rather than closing it.

---

## 7. Incident journal

The journal is left exactly as the transaction wrote it — `RECOVERY_REQUIRED`,
`deploymentUnit: full-stack`, no scope — and the new recovery refuses it
permanently. A closure document
(`~/.zeus/deploy-state/incidents/<deployId>.closure.json`) records what was
restored, by whom, against which evidence, and which questions remain open.

Editing the journal to `ROLLED_BACK` would have unblocked the host and told the
next process a story nobody verified.

---

## 8. Not done — as of 2026-12-01

This section records the state at the time of the incident. The production
cutover was completed on 2026-12-02; see
[`2026-12-02-adoption-complete.md`](./2026-12-02-adoption-complete.md). The
observation period opened then and is tracked in `docs/r26-final-status.md`.
The failure record above is unchanged.

- **The production cutover has not started.** The Playground, Admin and AI
  units have all been deployed to in an isolated topology and all pass; none has
  been deployed to on the real host since the incident.
- **The observation period has not run.** It starts when a unit is actually
  adopted, and no unit has been.
- **The old compose files and container assets are kept** until an observation
  period ends.
