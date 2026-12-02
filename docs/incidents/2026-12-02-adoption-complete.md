# The Playground, Admin and AI adoptions

**Date** 2026-12-02
**Outcome** all three units adopted · three sites serving · 11 engine defects fixed
**Supersedes the status line of** [`2026-12-02-playground-adoption-attempts.md`](./2026-12-02-playground-adoption-attempts.md)

---

## 1. What is running

| Unit | Image | Site |
| --- | --- | --- |
| playground | `ccr…/playground@sha256:562a804b…` | https://playground.moonbyte.top:8443/ |
| admin | `ccr…/admin@sha256:02232023…` | https://admin.moonbyte.top:8443/ |
| ai | `ccr…/ai-workbench@sha256:5a3ba00c…` | https://ai.moonbyte.top:8443/ |

Each has a journal at `COMMITTED`, an `adopted.json` record naming the digest it
runs, and a previous-state snapshot kept for rollback. The orphaned `ai-host`
container is stopped and kept — the AI unit no longer deploys it, and removing
it is a later decision.

## 2. The path there

Eleven defects, each found by a deployment that failed on it. They are worth
reading together because nine of them share one shape: **a value that a producer
computes correctly and a consumer never receives**, or **a rule applied to the
wrong noun**.

| # | Defect | How it surfaced |
| --- | --- | --- |
| 1 | `--abandon-journal` parsed, never forwarded | every run refused on a closed journal |
| 2 | `scopeOwnsContainer` called, never imported | rollback threw `ReferenceError` |
| 3 | rename record's id passed to the wrong removal | the candidate removal was refused by construction |
| 4 | `lookup` answered in the wrong `dns.lookup` shape | every online acceptance: `Invalid IP address: undefined` |
| 5 | snapshot replay used the deployment's env file | rollback restarted the candidate |
| 6 | `writePreviousState` rebuilt its document field by field | the snapshot path never reached the rollback |
| 7 | plan reference compared to a bare digest as strings | `PLAN_STALE` for the image that was running |
| 8 | `composeFiles` outranked `composeFile` | the replay ran the candidate's template, no `nginx.conf` mount, 502 |
| 9 | legacy compose cannot spell `repo@digest` | the replay pinned a tag that pointed elsewhere |
| 10 | acceptance counted results against the full stack | a unit with all products green was `NOT_ACCEPTED` |
| 11 | acceptance located the login by its Chinese label | `getByLabel('邮箱')` on an en-US page |

Plus three that were specific to the AI unit after BYOK: the composer's test id
changed, BYOK is pre-selected so its menu item is hidden, and three separate
code paths still probed `/ai-host/` on a build that has no Host.

## 3. What made it slow

Each attempt cost a production outage and a manual restore. The rollback was
being debugged by the thing it was supposed to protect, which is the same
position the 2026-12-01 incident put the operator in.

What would have helped, in order:

1. **Run one deployment against a host that is allowed to break.** The
   isolation matrix existed and had never driven a failure through the real
   transaction.
2. **Read the branch, not the symptom.** Defect 8 was found by adding one line
   that printed the snapshot decision; every prior attempt had reasoned from the
   container's mount list.
3. **Check the producer and the consumer.** Nine of the eleven are a value that
   one function computed and another never read.

## 4. Verification

- `node --test scripts/__tests__/deployment/*.test.mjs` — 194 passing.
- Each fix has a test that fails when the fix is removed, verified by removing
  it.
- Browser checks against the deployed sites: zero failed responses and zero page
  errors on all three; the Playground's preview frame loads from
  `panel.moonbyte.top`; the AI workbench shows the BYOK composer with no Host
  mode offered.

## 5. Not done

- The AI unit's previous image could not roll back — it needs
  `zeus_ai_upstream_token`, which BYOK removed. The adoption record names the
  image it deploys; there is no older image that would run.
- The `ai-host` container is stopped, not removed.
- `deploy:simulate` has an undefined `productionUnit` and cannot run; it was
  not needed for this work but is broken.
- The delivery pipeline still requires all four product images at one commit to
  publish any of them, which is why the AI image was pushed by hand.
