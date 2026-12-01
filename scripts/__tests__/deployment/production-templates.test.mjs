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

  test('mounts its data directory from the variable the code writes', () => {
    assert.match(template, /\$\{ZEUS_AI_DATA_DIR:-/)
  })

  test('takes the deployment\'s token set ahead of the host env file', () => {
    /*
     * The deployment generates a token per run and writes it into the env file
     * it hands compose. The service also names a long-lived `host.env`. Compose
     * resolves `environment` ahead of `env_file`, so naming both here is what
     * makes the deployment's token the one the Host validates.
     *
     * Without it the stack starts on the host's tokens while the workbench's
     * upstream token is the deployment's — every command 401, both containers
     * healthy.
     */
    assert.match(template, /ZEUS_AI_TOKENS: \$\{ZEUS_AI_TOKENS:-\}/)
    assert.match(template, /ZEUS_AI_UPSTREAM_TOKEN: \$\{ZEUS_AI_UPSTREAM_TOKEN:-\}/)
    assert.match(template, /env_file:\n\s+- \$\{ZEUS_AI_HOST_ENV_FILE:/)
  })

  test('declares one database path, and the transaction reads the same name', () => {
    /*
     * The transaction read `ZEUS_AI_TENANTS` and fell back to `/data/ai.sqlite`,
     * while production declares `ZEUS_AI_DB: /data/ai-host.sqlite`. The backup
     * therefore captured a file nothing was using.
     */
    assert.match(template, /ZEUS_AI_DB: \/data\/ai-host\.sqlite/)
    const transaction = read('scripts/deployment/transaction.mjs')
    assert.match(transaction, /env\.ZEUS_AI_DB/, 'the backup must resolve the same variable')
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
