# CI ownership across the three repositories

Which repository runs which check, and why. Written down because the same
question has been answered three different ways during the migration, and each
answer added a workflow none of the others knew about.

The rule underneath: a check lives where the thing it tests lives. A framework
regression belongs to `zeus`, a component defect to `zeus-ui`, a product
behaviour to `zeus-ecosystem`.

## `baicie/zeus` — the framework

| Workflow | Answers |
| --- | --- |
| `ci.yml` | Does the framework typecheck, unit-test, build and pass its own browser fixtures? Does the package contract hold? Do the release gates still exist? |
| `compiler-native.yml` | Does the Rust compiler build on every platform, and do the native binaries load? |
| `component-host-rc.yml` | Is a release candidate internally consistent — version, pairing, artifacts? |
| `component-host-bench.yml` | Did a performance change move the component host? |
| `devtools-release.yml` | Publish the independently versioned packages (`vite-plugin`, `devtools-consumer`, `create-zeus`). |
| `release.yml`, `release-canary.yml` | The fixed release group, and its canary channel. |
| `docs.yml` | The documentation site builds. |
| `playground-image.yml`, `playground-pages.yml` | The Playground image and its published demo. |
| `host-deployment-prepare.yml`, `host-deployment-stage2.yml` | Host provisioning. |
| `repair-dist-tags.yml`, `repair-native-latest.yml` | Manual repair entry points. |

Nothing here tests a product. `check:admin` is the last exception and is
documented as such below.

## `baicie/zeus-ui` — the components

| Workflow | Answers |
| --- | --- |
| `ci.yml` | Do the components typecheck, unit-test and build? |
| component browser gates | Does each component behave in three engines — `check-dialog-interaction` covers focus trapping, Escape and ARIA. |

## `baicie/zeus-ecosystem` — the products

| Workflow | Answers |
| --- | --- |
| `published-consumer.yml` | Can a third party install the published pair and use it? |
| `ai-apps.yml` | Do the AI apps typecheck, unit-test, build, and pass their browser gates? Does Admin? Does the host serve its protocol after a restart? |
| `app-images.yml` | Does each image build, start, answer health, stay within budget, and record its evidence? |
| `ci.yml` | Do the repository's own policies hold, and is the deployment plan contract intact? |
| `core-smoke.yml` | Does the published Core still serve a consumer of this repository? |
| `published-pair-preflight.yml` | Is the published pair internally consistent before a consumer run? |
| `product-deployment.yml` | Is a deployment environment ready (preflight), and does the stack work (rehearse)? **Manual only; it cannot deploy.** |

## Runner images: pinned, never `ubuntu-latest`

On 2026-11-24 `ubuntu-latest` resolved to 26.04 and Playwright refused to
install — `Playwright does not support chromium on ubuntu26.04-x64`. The job
died before printing anything useful and read like a network stall.

Only the job that launches a browser was fixed at the time. The other four kept
`ubuntu-latest` because they do not launch one and the promotion had not
affected them. **"It did not break" is why they still carried a moving tag**,
and a dependency that may change operating system each month makes the next
failure unattributable. All seven now say `ubuntu-24.04`.

## What the deployment workflow deliberately cannot do

`product-deployment.yml` has three jobs — `guard`, `preflight`, `rehearse` —
and no fourth. There is no `deploy` option, no job that runs
`deploy:production`, and no input that reaches production. The production entry
point is an operator running `pnpm deploy:production`, which itself demands
`--confirm production`, an approved layout digest, and a correctly-permissioned
secrets file.

Putting a button on production deployment adds a second, weaker confirmation in
front of the real one, and the weaker one is the one people press.

Every input to the workflow is an enumerated value or a string that must match
exactly (`<stage> <environment>`). No hostname, no credential, no shell
fragment. The deployment target comes from repository variables, which need
repository-admin rights to change.

## Not verified

- The new and changed workflows have not run on GitHub. `product-deployment.yml`
  is new; the four runner changes swap a label. Both were checked locally for
  structure only.
- `product-deployment.yml` reads `vars.ZEUS_DEPLOYMENT_LAYOUT` and four
  `vars.ZEUS_*_IMAGE` variables that **are not set in this repository yet**.
  Until they are, the `preflight` job fails at the step that writes the layout,
  naming the missing variable. That is the intended failure, but it means the
  workflow cannot pass as the repository stands.
- Whether the `production` environment has required reviewers is a GitHub-side
  setting this repository cannot inspect.

## The one exception, and why it is still there

`check:admin` in `zeus` drives `examples/admin` in three engines. It is a
product test in the framework repository, which the rule above says should not
exist.

It stays because it is the only browser coverage of that application, and the
application has not been deleted. Splitting it is the work that precedes the
deletion, not the deletion itself:

- **The `gallery-*` block** duplicates `zeus-ui`'s `check-dialog-interaction`,
  which covers focus trapping, Escape and ARIA and requires every engine. The
  Core copy adds nothing. Measured: `grep -c 'gallery-' check-admin.ts` → 41
  occurrences. That is a count of mentions, not of assertions — the file has
  111 `expect(` calls in total and the two numbers measure different things.
  An earlier version of this file called 41 "assertions", which is the kind of
  number that looks measured and is not.
- **The product-page block** is covered by `zeus-ecosystem`'s
  `check-admin-browser` — sign-in, user list, search, detail navigation,
  session restore, error page — with assertions on real effects rather than on
  rendered markup. This line previously said "26 assertions"; that number does
  not correspond to anything in the file and has been removed rather than
  re-guessed.
- **The remainder** — the capability matrix, the audit table, the reports page —
  had no coverage anywhere. Three scenarios were added to
  `check-admin-browser` so they do now.

What is left is small enough to extract into a minimal fixture, and that is the
next step. Deleting `check:admin` before the extraction would remove the only
coverage those pages have.

## What does not belong in any of them

- A product assertion in `zeus` or `zeus-ui`.
- A framework regression test in `zeus-ecosystem` — that repository consumes
  published packages and cannot see the framework's internals.
- A workflow that exists to run one script the `ci.yml` of the same repository
  already runs.
