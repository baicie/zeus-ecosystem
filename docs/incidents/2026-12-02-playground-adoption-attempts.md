# Incident: the Playground adoption, attempted twice

**Date** 2026-12-02
**Attempts** two, both failed acceptance
**Outage** the first attempt left Playground down for ~4 minutes; the second left
it serving an image whose preview could not load
**Severity** production degradation, one of three public products
**Status** superseded — all three units were adopted later the same day; see
[](./2026-12-02-adoption-complete.md)

---

## 1. What was attempted

Production has run three compose projects since before this repository owned
them. The deployment engine can take one over — `legacyAdoption` — by capturing
the running topology, renaming the existing containers to preserve them, starting
the candidate, and rolling back to the preserved set if anything fails.

The Playground is the smallest unit and the one with the most evidence, so it
went first.

## 2. First attempt

The engine captured the previous topology, renamed `zeus-playground` to
`zeus-playground-r44-rollback-<stamp>`, started the candidate, and it became
healthy. Acceptance then failed:

```
Invalid IP address: undefined
```

That message names nothing in the repository. It was the acceptance transport:
its custom `lookup` callback answered in the `dns.lookup` single-address form
while Node had asked for the array form, so Node read `undefined` as the address
and failed at the socket layer. Every online acceptance had been dying this way —
none had ever reached a product.

The rollback then failed too, and this is the important part:

```
refusing to remove zeus-playground-r44-rollback-<stamp>:
  … is not one of this deployment's containers
```

The rollback could not remove the container it had renamed itself. `nameToKey`
looks names up in `layout.containers`, which holds layout names, and the renamed
form is not one of them; the removal carried no service key, so the guard refused
it. The new container was already gone, the old one was unreachable, and the host
served nothing until the original compose file was applied by hand.

The guard's rule was right. The call site did not give it the facts that would
have identified the container — and the rename record had carried the container
id all along.

## 3. Second attempt

Both defects were fixed and tested, and the acceptance environment was built on
the host (Playwright and Chromium; the host had neither). The second attempt got
much further — five acceptance checks passed:

```
HTTP 200 · HSTS + nosniff · build-info verified · CI provenance matched · sandbox CSP default-src none
```

and then failed on the last one:

```
playground sandbox frame is missing; frames seen: …, chrome-error://chromewebdata/
```

The image had been built with `VITE_ZEUS_SANDBOX_URL=http://127.0.0.1:8081/…` —
the value CI uses to check the image locally. That value is compiled into the
bundle, so the production page framed `127.0.0.1:8081` and the browser refused.

The rollback ran again and this time renamed the previous container back
successfully — the fix worked. Then it replayed the previous compose, which
resolved `${ZEUS_PLAYGROUND_IMAGE}` from the deployment's runtime env file. That
file held the candidate image, so `compose up` removed the container the rollback
had just restored and started the candidate again. The rollback reported

```
the service set is not the previous one: playground=sha256:f9bd0f0e…
```

about an image it had failed on, as though it had not tried.

The function's own comment said the snapshot's digests were "pinned into the
environment the snapshot's compose reads". The code passed the file through
untouched.

## 4. Where production stands

- Playground serves the candidate build (`c508b035` / rc.8). The page and the
  editor work; **the preview does not**, because the bundle's sandbox URL points
  at loopback.
- Admin, AI Workbench and the AI Host were never touched by either attempt.
- The rollback assets — the previous compose snapshot and the original container
  images — are on disk under `~/.zeus/deploy-state/previous/playground/`.

## 5. What was wrong with the engine

| Defect | Effect | Fixed by |
| --- | --- | --- |
| `--abandon-journal` parsed but never forwarded to the transaction | The operator's closure could not unblock a host; every deployment refused | `3cebcd5` |
| `scopeOwnsContainer` called but never imported | `discoverRenamed` threw `ReferenceError` on any rollback with a rename to discover | `9e3974c` |
| The rename record's container id was passed to the wrong removal | The candidate removal was refused by construction | `9e3974c` |
| `lookup` callback answered in the wrong `dns.lookup` shape | Every online acceptance failed with `Invalid IP address: undefined` | `64dbf53` |
| Snapshot replay passed the deployment's env file through | The rollback restarted the candidate instead of the previous image | `f283147` |

Each has a test that fails when the fix is removed.

## 6. What was wrong with the approach

The first attempt ran against production with a rollback path that had never
been executed end to end. The evidence chain looked complete — scope, mutation
guard, isolation matrix, nginx contract, all tested — and none of it covered the
path a *failed* deployment takes. The accident of 2026-12-01 was in that path,
and the response to it tested the guard's rules without testing that the rollback
could still move.

The second attempt ran with the acceptance environment missing. The engine
refused to guess and said so, which was correct; the operator should have read
"the acceptance cannot run here" as "this host cannot deploy yet" rather than as
a product defect to work around.

## 7. Not done

- The Playground has not been adopted. It runs the candidate image without a
  journal, a scope, or an adoption record, because both transactions ended in
  rollback.
- `ai-host` still runs on the host although the AI unit no longer deploys it.
  Its retirement is part of the AI adoption, not this one.
- A production build of the Playground needs its sandbox URL from the deployment
  topology, not from whoever ran the build. That is a delivery-pipeline defect,
  recorded here and not yet fixed.
