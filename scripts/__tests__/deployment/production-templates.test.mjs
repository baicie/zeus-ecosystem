/**
 * The production templates state what the images actually need.
 *
 * ## Why these are tests and not a lint
 *
 * Every case below is a defect that shipped: a variable the transaction wrote
 * and no template read, a port left to an image default that differs between
 * builds, a dist path hardcoded to the nginx layout. Each was invisible in
 * production because the host's defaults happened to be correct, and each
 * would have surfaced during a cutover as a container that started and served
 * nothing.
 *
 * They are cheap to check and they check the thing that was wrong: that the
 * template and the code agree on a name.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'

const root = process.cwd()
const read = file => readFileSync(join(root, file), 'utf8')

describe('the Admin template', () => {
  const template = read('infra/deployment/production/admin/compose.yml')

  test('pins the port the server listens on', () => {
    /*
     * Production's image listens on 8080 and an image built from the same
     * Dockerfile at another commit listened on 8787. The mapping and the health
     * check both say 8080, so an image whose default is 8787 starts, serves
     * nothing, and fails its health check with no error in its own log.
     */
    assert.match(template, /^\s+PORT: '8080'$/m, 'the template must pin PORT')
  })

  test('maps the published port to the port the server uses', () => {
    assert.match(template, /'127\.0\.0\.1:\$\{ZEUS_ADMIN_PORT:-8080\}:8080'/)
    assert.match(template, /fetch\('http:\/\/127\.0\.0\.1:8080\/api\/health'\)/)
  })

  test('mounts its data directory from the variable the code writes', () => {
    /*
     * The transaction wrote `ZEUS_ADMIN_VOLUME`; the template reads
     * `ZEUS_ADMIN_DATA_DIR`. Production fell back to its default, which is the
     * same path — so the bug was invisible there and wrong everywhere else.
     */
    assert.match(template, /\$\{ZEUS_ADMIN_DATA_DIR:-/)
  })

  test('declares the bootstrap switch explicitly', () => {
    /*
     * Admin refuses to open a database with no users unless this is `true`, and
     * the template omitted it entirely — so a first deployment onto an empty
     * data directory could not start.
     */
    assert.match(template, /ZEUS_ADMIN_BOOTSTRAP: \$\{ZEUS_ADMIN_BOOTSTRAP:-false\}/)
  })
})

describe('the AI template', () => {
  const template = read('infra/deployment/production/ai/compose.yml')

  test('declares the workbench and no Host', () => {
    /*
     * The unit used to be two services: the workbench proxied `/ai-host/` to a
     * companion Host, and they were replaced together. With BYOK the reader's
     * provider is the upstream, so the Host is not deployed — and a template
     * that still declared it would start a service nothing talks to, on a
     * database nothing reads.
     */
    assert.match(template, /^\s{2}ai-workbench:$/m)
    assert.doesNotMatch(template, /^\s{2}ai-host:$/m, 'the Host service must not be declared')
  })

  test('has no proxy token to inject', () => {
    /*
     * `ZEUS_AI_UPSTREAM_TOKEN` was the credential nginx sent to the Host on
     * every `/ai-host/` request. There is no Host and no proxy, so there is no
     * token — and a template that still required one would refuse to start a
     * deployment that has nothing to authenticate.
     */
    assert.doesNotMatch(template, /ZEUS_AI_UPSTREAM_TOKEN/)
    assert.doesNotMatch(template, /ZEUS_AI_TOKENS/)
    assert.doesNotMatch(template, /ZEUS_AI_TENANTS/)
  })

  test('exposes only the BYOK CSP knob', () => {
    assert.match(template, /ZEUS_BYOK_CONNECT_SRC: \$\{ZEUS_BYOK_CONNECT_SRC:-\}/)
  })

  test('does not require the adopted host’s leftover env file', () => {
    /*
     * `workbench.env` on the host this unit was adopted from holds one
     * variable, `ZEUS_AI_UPSTREAM_TOKEN`, which the BYOK template has no
     * consumer for. Declaring the file as required made its absence fatal:
     * every stack that is not that one host — the isolation matrix's
     * run-scoped projects, a fresh environment — died at `docker compose up`
     * with `env file … not found`, which is a deployment refused for the
     * absence of a file it does not read. Six matrix scenarios on
     * 2026-12-02.
     *
     * `required: false` keeps the file's variables when it exists and lets
     * the unit start when it does not.
     */
    assert.match(template, /ZEUS_AI_WORKBENCH_ENV_FILE:-\/home\/ubuntu\/zeus-ai\/workbench\.env/)
    assert.match(template, /required: false/)
  })

  test('is read-only with a writable render target', () => {
    assert.match(template, /read_only: true/)
    assert.match(template, /^\s+- \/etc\/nginx\/conf\.d$/m)
  })

  test('publishes one loopback port', () => {
    assert.match(template, /'127\.0\.0\.1:\$\{ZEUS_AI_WORKBENCH_PORT:-8083\}:80'/)
    const ports = template.match(/^\s+- '127\.0\.0\.1:/gm) ?? []
    assert.equal(ports.length, 1, 'one service, one published port')
  })
})

describe('the Playground template', () => {
  const template = read('infra/deployment/production/playground/compose.yml')

  test('keeps the container read-only with a writable render target', () => {
    assert.match(template, /read_only: true/)
    assert.match(template, /^\s+- \/etc\/nginx\/conf\.d$/m, 'the render target must be a tmpfs')
  })

  test('does not mount over the path the image renders into', () => {
    /*
     * A mount over `/etc/nginx/conf.d/default.conf` is what stopped the first
     * unit deployment: the entrypoint could not write its template there. The
     * mount lives in the legacy override, which the deployment passes only for
     * an image that has no template.
     */
    assert.doesNotMatch(template, /:\/etc\/nginx\/conf\.d\/default\.conf/, 'the base template must not mount that path')
  })

  test('passes both origins explicitly', () => {
    /*
     * The image has defaults, and a default is a snapshot of what production
     * looked like when the image was built. Naming them makes the deployment
     * the statement of record.
     */
    assert.match(template, /ZEUS_SANDBOX_ORIGIN:/)
    assert.match(template, /ZEUS_PLAYGROUND_HOST_ORIGIN:/)
  })

  test('the legacy override adds exactly the one mount', () => {
    const override = read('infra/deployment/production/playground/compose.legacy-nginx.yml')
    assert.match(override, /:\/etc\/nginx\/conf\.d\/default\.conf:ro/)
    assert.doesNotMatch(override, /^\s+image:/m, 'the override must not restate the image')
    assert.doesNotMatch(override, /^\s+read_only:/m, 'the override must not restate the filesystem')
  })
})

describe('the production stage and the transaction', () => {
  const deploy = read('scripts/deploy.mjs')
  const transaction = read('scripts/deployment/transaction.mjs')

  test('the transaction is given the unit, the topology and the products', () => {
    for (const field of ['deploymentUnit', 'topology', 'products']) {
      assert.match(deploy, new RegExp(`${field}:`), `the production options must carry ${field}`)
    }
  })

  test('the acceptance account is named the way the transaction reads it', () => {
    /*
     * `acceptEmail` vs `acceptanceEmail`. Only the Admin unit reads the value,
     * and only the Admin unit was never exercised end to end.
     */
    assert.match(deploy, /acceptanceEmail: values\.email/)
    assert.match(transaction, /options\.acceptanceEmail/)
  })

  test('the secrets file reaches the runtime configuration', () => {
    assert.match(deploy, /productionEnvFile: resolve\(values\['env-file'\]\)/)
  })

  test('the build-info path is derived, not hardcoded', () => {
    /*
     * The provenance writer hardcoded the nginx path. Admin serves from
     * `/app/dist`, so a production Admin deployment died before it stopped
     * anything.
     */
    assert.doesNotMatch(deploy, /'\/usr\/share\/nginx\/html\/build-info\.json'/)
    assert.match(deploy, /staticTarget\(/)
  })
})
