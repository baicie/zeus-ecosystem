/**
 * Task H — three real compose projects, measured while one of them deploys.
 *
 * ## Why the previous matrix could not answer this
 *
 * `fault-matrix.sh` deploys four services as one `compose up` in one project,
 * and the full-stack recovery matrix exercises that. The 2026-12-01 accident
 * happened in a topology that matrix never builds: three *separate* projects
 * on one host, where deploying one must not touch the other two. A four-service
 * project cannot fail that way, so passing it said nothing about this.
 *
 * ## What runs here
 *
 * All three projects are brought up from their **production compose templates**
 * in a run-scoped namespace — the real images, health checks, read-only
 * filesystems, data mounts and security options. Then one unit is deployed
 * through `deploy.mjs production`, the same stage the host runs, against a
 * layout that names this run's containers and ports.
 *
 * The only thing the matrix changes is the namespace its layout declares. That
 * is precisely the variable under test: a scope bug is a bug in what the engine
 * decides it owns, and it is only visible when the things it must not own
 * exist beside the one it must.
 *
 * ## Why the event stream and not just the end state
 *
 * A container that is stopped and started again ends in the state it began in.
 * Comparing before and after misses the outage entirely; the event stream does
 * not. That is the difference between "the contract says nothing changed" and
 * "nothing happened".
 *
 * ## The images
 *
 * The matrix needs a **baseline and a candidate** per product, built from two
 * different commits, tagged `zeus-<product>:matrix-base` and
 * `zeus-<product>:matrix-next`. `scripts/deployment/isolation-matrix.sh`
 * prepares them from the registry — see its header for why they are pulled
 * rather than built here.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { nginxContractOf, playgroundComposeFiles } from './playground-nginx-contract.mjs'
import { REQUIRED_SCENARIOS } from './isolation-evidence.mjs'

/**
 * The contract, with the failure mode named.
 *
 * A probe that cannot run must stop the matrix. Swallowing it and guessing
 * TEMPLATE is how the baseline came up without the mount it needs and the
 * matrix reported an unhealthy container instead of an unanswerable question.
 */
function probe(reference) {
  if (process.env.ZEUS_MATRIX_TRACE === '1') console.log(`# probe ${reference}`)
  const { contract } = nginxContractOf(reference)
  if (process.env.ZEUS_MATRIX_TRACE === '1') console.log(`# contract ${contract}`)
  return contract
}

const ROOT = process.cwd()

const UNITS = [
  { id: 'playground', products: ['playground'] },
  { id: 'admin', products: ['admin'] },
  /*
   * The AI unit is the workbench alone: BYOK means the reader's provider is the
   * upstream, and no Host is deployed beside it.
   */
  { id: 'ai', products: ['ai-workbench'] },
]

/**
 * The transaction key each product is tracked under.
 *
 * The plan speaks product ids; the engine speaks these.
 */
const TRANSACTION_KEY = {
  playground: 'playground',
  admin: 'admin',
  'ai-workbench': 'workbench',
}

const BASE_TAG = 'matrix-base'
const NEXT_TAG = 'matrix-next'
const BAD_TAG = 'matrix-bad'

/**
 * Which tag a product runs under a variant.
 *
 * One rule for all four products. The AI unit used to be the exception — it
 * ran the candidate as its own baseline, because an older workbench was said
 * to fail against the new compose. Measured on 2026-12-02, the baseline image
 * is a plain nginx that starts and serves on its own, so the exception is gone
 * and the AI case measures a real baseline-to-candidate rollback like the
 * other two.
 */
function tagFor(product, variant) {
  void product
  if (variant === 'base') return BASE_TAG
  if (variant === 'bad') return BAD_TAG
  return NEXT_TAG
}

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  }).trim()
}

function tryDocker(args) {
  try {
    return docker(args)
  } catch {
    return undefined
  }
}

function imageId(tag) {
  return tryDocker(['image', 'inspect', tag, '--format', '{{.Id}}'])
}

function imagePlatform(tag) {
  return tryDocker(['image', 'inspect', tag, '--format', '{{.Os}}/{{.Architecture}}'])
}

/**
 * A candidate that starts and exits.
 *
 * `--fail-at before-up` stops the previous stack and then throws before the
 * candidate is created; the transaction takes its rollback branch, but the
 * candidate itself never ran. Task C4 asks for a deliberately unstartable
 * candidate, which is a different window: compose creates the container, the
 * process exits, the unit never becomes healthy, and the transaction has to
 * put the previous version back.
 *
 * The image is derived from the real candidate so it carries the same
 * filesystem, health check and labels. Only the entrypoint changes, and it
 * changes to a command that exits immediately — enough to make every product
 * fail at the same point without inventing a product-specific fault.
 */
function unstartableImage(product, candidateId) {
  const tag = `zeus-${product}:${BAD_TAG}`
  const namespaced = `matrix.local/zeus-${product}:${BAD_TAG}`
  /*
   * Rebuild every run. A cached tag would keep pointing at the previous
   * candidate's filesystem after the candidate is rebuilt, and the scenario
   * would then fail (or pass) on bytes nobody selected.
   */
  tryDocker(['rmi', '--force', tag])
  tryDocker(['rmi', '--force', namespaced])
  const temporary = `zeus-matrix-bad-${product}-${process.pid}`
  docker(['create', '--name', temporary, candidateId])
  try {
    docker(['commit', '--change', 'ENTRYPOINT ["/bin/sh","-c","exit 1"]', temporary, tag])
    /*
     * The plan addresses images under the matrix's own repository prefix, the
     * same one the baseline and candidate tags use. Both names are the same
     * bytes; the extra tag is what makes the plan's reference resolvable.
     */
    docker(['tag', tag, namespaced])
  } finally {
    tryDocker(['rm', '-f', temporary])
  }
  const created = imageId(tag)
  if (!created) throw new Error(`could not build the unstartable ${product} image`)
  return created
}

/**
 * Whether a container belongs to a matrix stack.
 *
 * ## Why this asks Docker instead of reading the name
 *
 * A name heuristic cannot answer it. Production's containers are
 * `zeus-playground`, `zeus-admin`, `zeus-ai-host` and `zeus-ai-workbench`; a
 * matrix stack is `zeus-<run>-playground` and so on. Distinguishing them by
 * segment count works until it does not — `zeus-ai-workbench` is a production
 * name whose last two segments are `ai-workbench`, and a first attempt at this
 * classified it as a matrix container. Deleting on that answer would have
 * removed the running AI workbench.
 *
 * The compose project label is what a matrix stack actually is: every one is
 * created with `--project-name zeus-<run>-<unit>`, and the project name is the
 * one thing an operator cannot change without recreating the container.
 *
 * ## The rule
 *
 * A matrix project is `zeus-<run>-<unit>` where `unit` is one of the three
 * matrix units and `run` is not the literal production project. Production's
 * projects are `zeus-playground`, `zeus-admin` and `zeus-ai-workbench`, whose
 * names have no separate run segment.
 */
function isMatrixContainer(name) {
  const raw = tryDocker(['inspect', name, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'])
  if (!raw) return false
  const match = /^zeus-(.+)-(playground|admin|ai)$/.exec(raw)
  if (!match) return false
  /*
   * `zeus-ai-workbench` does not match: the pattern requires the last segment
   * to be `playground`, `admin` or `ai`, and that name ends in `workbench`.
   * The explicit exclusion below covers the case where a run id happens to be
   * `ai` — `zeus-ai-workbench` would then parse as run `ai`, unit `workbench`,
   * which is not a matrix unit either.
   */
  return !PRODUCTION_PROJECTS.has(raw)
}

/** Whether any container still publishes this port. */
function portIsPublished(port) {
  const rows = tryDocker(['ps', '--format', '{{.Ports}}']) ?? ''
  return rows.split('\n').some(line => line.includes(`:${port}->`))
}

/** A blocking pause, so the wait above does not need the async caller. */
function AtomicsWait(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/** The compose projects production runs. Never a matrix stack. */
const PRODUCTION_PROJECTS = new Set(['zeus-playground', 'zeus-admin', 'zeus-ai-workbench'])

/** Every container whose name starts with this run's prefix. */
function runContainers(run) {
  const names = tryDocker(['ps', '-a', '--format', '{{.Names}}'])?.split('\n').filter(Boolean) ?? []
  return names.filter(name => name.startsWith(`zeus-${run}-`))
}

function containerState(name) {
  const raw = tryDocker(['inspect', name, '--format', '{{json .}}'])
  if (!raw) return undefined
  const value = JSON.parse(raw)
  return {
    id: value.Id,
    image: value.Image,
    startedAt: value.State.StartedAt,
    restartCount: value.RestartCount,
    running: value.State.Running,
    health: value.State.Health?.Status ?? null,
    project: value.Config.Labels?.['com.docker.compose.project'],
    service: value.Config.Labels?.['com.docker.compose.service'],
  }
}

function snapshot(run) {
  return Object.fromEntries(runContainers(run).map(name => [name, containerState(name)]))
}

/** A digest of a directory's contents, so any restore of any file is visible. */
function directoryDigest(directory) {
  if (!fs.existsSync(directory)) return 'absent'
  const hash = createHash('sha256')
  const walk = relative => {
    const absolute = relative ? path.join(directory, relative) : directory
    let entries
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true })
    } catch {
      hash.update(`unreadable:${relative}\n`)
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const next = relative ? path.join(relative, entry.name) : entry.name
      if (entry.isDirectory()) {
        hash.update(`d:${next}\n`)
        walk(next)
      } else {
        hash.update(`f:${next}\n`)
        try {
          hash.update(fs.readFileSync(path.join(directory, next)))
        } catch {
          hash.update('unreadable')
        }
      }
    }
  }
  walk('')
  return hash.digest('hex')
}

/**
 * Collects Docker events into a file for the duration of one deploy.
 *
 * `stop()` waits for the stream to close before the file is read, because the
 * events of the last operation are the ones a naive implementation loses.
 */
function startEvents(file) {
  fs.writeFileSync(file, '')
  const fd = fs.openSync(file, 'a')
  const proc = spawn('docker', [
    'events',
    '--format',
    '{{.Time}}\t{{.Type}}\t{{.Action}}\t{{.Actor.Attributes.name}}\t{{.Actor.ID}}',
  ])
  let buffer = ''
  proc.stdout.on('data', chunk => {
    buffer += chunk.toString()
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) if (line) fs.writeSync(fd, `${line}\n`)
  })
  return {
    async stop() {
      proc.kill('SIGTERM')
      await new Promise(resolve => proc.on('close', resolve))
      if (buffer) fs.writeSync(fd, `${buffer}\n`)
      fs.closeSync(fd)
    },
  }
}

const INTERRUPTING = new Set(['stop', 'die', 'kill', 'destroy', 'rename', 'restart', 'pause'])

function readEvents(file) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [time, type, action, name, id] = line.split('\t')
      return { time, type, action, name, id }
    })
    .filter(event => event.type === 'container')
}

// ---------------------------------------------------------------------------
// The topology the matrix builds

function portsFor(basePort) {
  return {
    playgroundHost: basePort,
    playgroundSandbox: basePort + 1,
    admin: basePort + 2,
    workbench: basePort + 3,
  }
}

/**
 * The container names in a run's layout.
 *
 * ## Why `aiHost` is still named
 *
 * The layout schema requires the four keys to be present and unique, because a
 * layout that omits one is a layout that describes a topology nobody has. The
 * AI unit's scope no longer owns `aiHost`, so nothing starts or stops it — but
 * the document still has to be well-formed, and the name has to be distinct
 * from the others.
 *
 * The value is a name that will never exist: it is the place a Host would have
 * been.
 */
function containersFor(run) {
  return {
    playground: `zeus-${run}-playground`,
    admin: `zeus-${run}-admin`,
    aiHost: `zeus-${run}-ai-host`,
    workbench: `zeus-${run}-workbench`,
  }
}

/**
 * The compose variables one unit's template needs, in this run's namespace.
 *
 * Nothing else about the templates changes. A matrix that ran a simplified
 * compose would be testing the simplified one.
 */
function composeEnvironment({ run, images, basePort, dataRoot, outDir, variant = 'next' }) {
  const ports = portsFor(basePort)
  /*
   * `variant` chooses which side of the baseline/candidate pair the stack is
   * started from. Everything else about the environment is identical: a
   * baseline brought up with different names or ports would not be the stack
   * the deployment is supposed to leave alone.
   */
  /*
   * The reference, not the id.
   *
   * Compose interpolates whatever string it is given, and an `sha256:…` id is
   * a valid image reference — but it is *not* the tag this run's contract
   * probe reads. Passing the id here made the stack come up on the right bytes
   * while the file selection read the tag's other target, so the baseline
   * started without the mount it needs.
   */
  const imageOf = product => `zeus-${product}:${tagFor(product, variant)}`
  const env = {
    ZEUS_ADMIN_IMAGE: imageOf('admin'),
    ZEUS_ADMIN_CONTAINER: `zeus-${run}-admin`,
    ZEUS_ADMIN_PORT: String(ports.admin),
    ZEUS_ADMIN_DATA_DIR: path.join(dataRoot, 'admin'),
    /*
     * The same administrator the deployment configures.
     *
     * The baseline seeds this account, and the deployment then opens the same
     * database: Admin refuses to start when the configured administrator is
     * not an active admin of the database it is given — `Admin database has
     * users but the configured administrator is not an active admin` — which is
     * the right refusal for a host whose `.env` names somebody the database has
     * never heard of.
     *
     * The matrix therefore uses one account for the seed and for both image
     * generations, which is what an upgrade onto a live host looks like.
     */
    ZEUS_ADMIN_EMAIL: 'matrix-operator@example.invalid',
    ZEUS_ADMIN_PASSWORD: 'matrix-operator-password-1234',
    ZEUS_ADMIN_ORIGINS: `http://127.0.0.1:${ports.admin}`,
    /*
     * The run's data directory starts empty, and Admin refuses to open a
     * database with no users unless this is explicit. The production host's
     * directory is not empty, so this value is a property of a fresh stack
     * rather than of the deployment — it is set here, in the matrix's own
     * environment file, and never by the deployment.
     */
    ZEUS_ADMIN_BOOTSTRAP: 'true',

    ZEUS_PLAYGROUND_IMAGE: imageOf('playground'),
    ZEUS_PLAYGROUND_CONTAINER: `zeus-${run}-playground`,
    ZEUS_PLAYGROUND_HOST_PORT: String(ports.playgroundHost),
    ZEUS_PLAYGROUND_SANDBOX_PORT: String(ports.playgroundSandbox),
    ZEUS_PLAYGROUND_SANDBOX_ORIGIN: `http://127.0.0.1:${ports.playgroundSandbox}`,
    ZEUS_PLAYGROUND_HOST_ORIGIN: `http://127.0.0.1:${ports.playgroundHost}`,

    ZEUS_AI_WORKBENCH_IMAGE: imageOf('ai-workbench'),
    ZEUS_AI_WORKBENCH_CONTAINER: `zeus-${run}-workbench`,
    ZEUS_AI_WORKBENCH_PORT: String(ports.workbench),
    ZEUS_AI_WORKBENCH_ENV_FILE: path.join(outDir, 'ai-workbench.env'),
  }
  /*
   * The workbench reads one thing from its env file, and it is optional: the
   * BYOK CSP source list. The unit is stateless — no database, no workspace,
   * no upstream token — so this file exists to prove the deployment does not
   * need anything in it.
   */
  fs.writeFileSync(env.ZEUS_AI_WORKBENCH_ENV_FILE, '', { mode: 0o600 })

  const file = path.join(outDir, 'compose.env')
  fs.writeFileSync(
    file,
    `${Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
    { mode: 0o600 },
  )
  return { file, env }
}

function composeTemplate(unit) {
  return path.join(ROOT, 'infra/deployment/production', unit.id, 'compose.yml')
}

/**
 * The image set, keyed by the variant the caller is starting.
 *
 * Every call site names the variant explicitly rather than reading a shared
 * variable: the baseline stack and the deployment run at different moments and
 * a mutable "current images" would let the second change what the first was
 * verified against.
 */
let variantImages = {}
function imagesForVariant(variant) {
  return variantImages[variant]
}

/**
 * The compose project each unit runs under.
 *
 * ## Why these are production's names and not the run's
 *
 * The scope is built from the measured topology, and it carries the compose
 * project as one of its identity fields — the guard compares a container's
 * `com.docker.compose.project` label against it, and a run that renamed the
 * project would be measuring a topology production does not have.
 *
 * So the matrix keeps the real project names, and separates itself with what
 * the scope actually addresses: container names, ports and data directories,
 * all of which are per-run. That is also the honest reading of the incident —
 * the three projects were `zeus-playground`, `zeus-admin` and
 * `zeus-ai-workbench`, and it was deploying to one of them that touched the
 * other two.
 */
function composeProjectFor(unit, run) {
  return `zeus-${run}-${unit.id}`
}

function composeArgs({ run, unit, composeEnv, tail, variant = 'next' }) {
  /*
   * The Playground's file set depends on the image it runs, exactly as the
   * deployment decides it — see `playground-nginx-contract.mjs`. Reusing that
   * function is the point: a matrix that chose its own files would be testing
   * a topology production never starts.
   */
  const base = composeTemplate(unit)
  const reference = `zeus-playground:${tagFor('playground', variant)}`
  const files =
    unit.id === 'playground'
      ? playgroundComposeFiles(base, probe(reference))
      : [base]
  if (process.env.ZEUS_MATRIX_TRACE === '1') {
    console.log(`# compose ${unit.id} variant=${variant} images=${JSON.stringify(imagesForVariant(variant))}`)
    console.log(`# files ${JSON.stringify(files)}`)
  }
  return [
    'compose',
    '--project-name',
    composeProjectFor(unit, run),
    '--env-file',
    composeEnv.file,
    ...files.flatMap(file => ['-f', file]),
    ...tail,
  ]
}

/**
 * Brings up every project with the **baseline** images.
 *
 * The baseline is what a real host is running before a deployment, and the
 * rollback target if the deployment fails. Starting the stack on the candidate
 * images would make a "successful deployment" a no-op.
 */
function upBaseline({ run, images, basePort, dataRoot, outDir }) {
  /*
   * One env file per variant.
   *
   * The stack comes up on the baseline; the deployment then names the
   * candidate through its plan. Sharing one file would let whichever wrote
   * last decide what the other one ran.
   */
  const composeEnv = composeEnvironment({ run, images, basePort, dataRoot, outDir, variant: 'base' })
  for (const unit of UNITS) {
    docker(composeArgs({ run, unit, composeEnv, variant: 'base', tail: ['up', '-d', '--wait', '--wait-timeout', '180'] }))
  }
}

function downAll({ run, images, basePort, dataRoot, outDir }) {
  const composeEnv = composeEnvironment({ run, images, basePort, dataRoot, outDir, variant: 'base' })
  for (const unit of UNITS) {
    /* `down` needs the same file set the project was created with. */
    tryDocker(composeArgs({ run, unit, composeEnv, variant: 'base', tail: ['down', '-v', '--remove-orphans'] }))
  }
}

// ---------------------------------------------------------------------------
// The plan the production stage executes

/**
 * The plan, in the shape `readApprovedPlan` accepts.
 *
 * ## Why the digests are the images' own
 *
 * A plan names `repository@sha256:…` for every service and for the expected
 * current images. The matrix's images are local, so the registry digest does
 * not exist and its identity is the config digest — the same value the
 * transaction compares a container's `.Image` against. Writing that as the
 * plan's digest is not a fake: it is the correct identity for these bytes. What
 * it *is* is not reproducible from elsewhere, which is why production refuses
 * it and why this matrix is not a production deployment.
 */
function writePlan({ file, unit, images, layoutFile, run, basePort, candidateVariant = 'next' }) {
  const pair = readPair()
  /*
   * The plan speaks `repository@sha256:…`, which is what a rollback needs and
   * what the schema enforces. These images are local, so their repository is
   * a name and their digest is the config digest — the same value a container
   * reports as `.Image`. Writing it this way keeps the plan *shape* identical
   * to production's; what differs is that the reference resolves on this
   * daemon only, which is why the matrix is not a production deployment.
   */
  /*
   * The tag and the digest have to come from the same variant.
   *
   * `tagFor` answers which tag a product runs under a variant; the digest
   * beside it is looked up by that same answer rather than by the argument the
   * caller passed. They disagreed once and the plan failed its own check with
   * `reference does not end with @sha256:…`, which is exactly what that check
   * is for.
   */
  const reference = (product, variant) =>
    `matrix.local/zeus-${product}:${tagFor(product, variant)}@${images[product][variant]}`

  const services = unit.products.map(product => ({
    productId: product,
    image: reference(product, candidateVariant),
    platform: images[product].platform,
  }))
  /*
   * The baseline the plan expects is the one the baseline stack actually ran,
   * which `tagFor` decides.
   */
  const expectedCurrentImages = Object.fromEntries(
    unit.products.map(product => {
      const baselineId = images[product].base
      return [
        product,
        {
          reference: reference(product, 'base'),
          manifestDigest: baselineId,
          configDigest: baselineId,
          platform: images[product].platform,
        },
      ]
    }),
  )

  const plan = {
    schema: 'zeus.ecosystem.approved-deployment-plan/v1',
    candidateId: `sha256:${createHash('sha256')
      .update(unit.products.map(product => `${product}=${images[product][candidateVariant]}`).join('\n'))
      .digest('hex')}`,
    ecosystemCommit: pair.ecosystemCommit,
    deploymentUnit: unit.id,
    coreRelease: pair.coreRelease,
    uiRelease: pair.uiRelease,
    layoutSha256: sha256OfFile(layoutFile),
    composeSha256: sha256OfFile(composeTemplate(unit)),
    releaseEvidenceSha256: `sha256:${'0'.repeat(64)}`,
    services,
    expectedCurrentImages,
  }
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`)
  return { plan, sha256: sha256OfFile(file) }
  void run
  void basePort
}

function sha256OfFile(file) {
  return `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`
}

function gitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/**
 * Tooling files that differ from the commit the report will name.
 *
 * The report binds a tooling commit, but the matrix runs the working tree.
 * With a dirty engine those are two different programs: the commit says one
 * thing, the run measured another, and nothing in the report reveals it. A
 * diagnostic run may be useful while editing; it is not evidence, so the
 * matrix refuses to produce one from uncommitted tooling.
 */
export function dirtyToolingPaths(root = ROOT) {
  const output = execFileSync(
    'git',
    [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      'scripts/',
      'infra/deployment/production/',
      'package.json',
      'pnpm-lock.yaml',
    ],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return output.split('\n').filter(Boolean)
}

function readPair() {
  const file = path.join(ROOT, 'infra/contracts/published-pair.json')
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  return {
    ecosystemCommit: gitHead(),
    coreRelease: { version: value.core.version, commit: value.core.commit },
    uiRelease: { version: value.ui.version, commit: value.ui.commit },
  }
}

/** The layout the production stage is given, naming this run's containers. */
/**
 * A Caddyfile for this run's upstreams, so the ingress check is real.
 *
 * It is not a copy of production's: production's routes to production's ports,
 * and this run's routes to this run's. What the check is about is that the file
 * and the layout agree — which is the property a deployment needs and the one
 * a copied file would fake.
 */
function writeRunCaddyfile({ outDir, run, ports }) {
  const file = path.join(outDir, `Caddyfile.${run}`)
  fs.writeFileSync(
    file,
    [
      `# Written by the isolation matrix for run ${run}; removed with it.`,
      'playground.moonbyte.top {',
      `  reverse_proxy 127.0.0.1:${ports.playgroundHost}`,
      '}',
      'panel.moonbyte.top {',
      `  reverse_proxy 127.0.0.1:${ports.playgroundSandbox}`,
      '}',
      'admin.moonbyte.top {',
      `  reverse_proxy 127.0.0.1:${ports.admin}`,
      '}',
      'ai.moonbyte.top {',
      `  reverse_proxy 127.0.0.1:${ports.workbench}`,
      '}',
      '',
    ].join('\n'),
  )
  return file
}

/**
 * The layout the production stage accepts.
 *
 * ## Why the URLs are the production origins
 *
 * An online layout is validated as a description of a real host: every product
 * URL must be HTTPS, on a DNS name, with the Caddy file and the upstreams it
 * expects. Those rules exist so a layout cannot describe a topology the host
 * does not have, and they apply to the matrix because the matrix runs the same
 * transaction.
 *
 * The origins are therefore the production ones, and the *ports* are the
 * matrix's — the same split a real rehearsal uses. What the deployment touches
 * is decided by `containers`, `ports` and `dataDirs`, which name this run's own
 * containers; the URLs are what the acceptance would visit if it ran, and a
 * matrix case does not run the browser acceptance (its question is isolation).
 */
function writeLayout({ file, run, basePort, dataRoot, outDir }) {
  const ports = portsFor(basePort)
  const layout = {
    schema: 'zeus.deployment-layout/v1',
    environment: 'production',
    allowedHosts: ['playground.moonbyte.top', 'panel.moonbyte.top', 'admin.moonbyte.top', 'ai.moonbyte.top'],
    allowedPorts: ['443', '8443'],
    sandboxUrl: 'https://panel.moonbyte.top:8443/zeus-sandbox/sandbox.html',
    products: {
      'webc-studio': 'https://playground.moonbyte.top:8443/webc.html',
      'native-lab': 'https://playground.moonbyte.top:8443/',
      admin: 'https://admin.moonbyte.top:8443/',
      'ai-workbench': 'https://ai.moonbyte.top:8443/',
    },
    containers: containersFor(run),
    ports,
    dataDirs: { admin: path.join(dataRoot, 'admin'), ai: path.join(dataRoot, 'ai') },
    /*
     * ## The ingress is this run's, and it exists
     *
     * The stage checks that the Caddyfile routes each host to the upstream the
     * layout names. That check is the only thing that catches a deployment
     * whose layout and ingress disagree, and the matrix runs it rather than
     * skipping it: the run gets a Caddyfile that names this run's ports, so
     * the check is about a real relationship between two real files.
     *
     * Writing one is not a forgery of production's. It is what any rehearsal
     * needs — a declaration and the artefact that matches it — and it is
     * removed with the run.
     */
    caddyFile: writeRunCaddyfile({ outDir, run, ports }),
    caddyUpstreams: {
      'playground.moonbyte.top': `127.0.0.1:${ports.playgroundHost}`,
      'panel.moonbyte.top': `127.0.0.1:${ports.playgroundSandbox}`,
      'admin.moonbyte.top': `127.0.0.1:${ports.admin}`,
      'ai.moonbyte.top': `127.0.0.1:${ports.workbench}`,
    },
  }
  fs.writeFileSync(file, `${JSON.stringify(layout, null, 2)}\n`)
  return layout
}

// ---------------------------------------------------------------------------
// One case

/**
 * Deploys one unit while the other two run, then measures what moved.
 *
 * The assertions, and why each one exists:
 *
 *   * `targetAcceptance` — the deployment did what it was asked.
 *   * `foreignContainerEvents` — no foreign container was stopped, renamed,
 *     removed or restarted. **This is the assertion the accident failed.**
 *   * `foreignDataMutations` — no byte under a foreign data directory changed.
 *     The accident restored Admin's and AI's databases.
 *   * `foreignServicesAvailable` — the foreign units still answer.
 */
/**
 * The failure each scenario injects, or none.
 *
 * The transaction has five injection points and they cover the branches that
 * matter:
 *
 *   before-up      the previous stack is stopped and the candidate has not
 *                  started — the window a crash leaves a journal in
 *   after-up       the candidate started and is not healthy
 *   after-health   the candidate is healthy and acceptance fails; this is the
 *                  production path on 2026-12-02
 *   after-acceptance  the last moment before commit
 *
 * ## `candidate-startup-failure` is the image, not a flag
 *
 * It runs `matrix-bad`, a copy of the candidate whose entrypoint exits at
 * once. Compose creates the container, the process exits, health never passes,
 * and the transaction rolls back. `before-up` would have stopped the previous
 * stack and thrown before the candidate existed — a real failure window, but
 * not the one this scenario names.
 *
 * ## The sigkill scenarios are real process deaths
 *
 * They set `ZEUS_TEST_CHECKPOINTS`, wait for the marker the transaction writes
 * and send SIGKILL to that process. The matrix then runs `deploy.mjs recover`
 * as a separate process, exactly as an operator would after a crash. The
 * checkpoint names the window; the kill is not a `--fail-at` exception caught
 * by the transaction's own rollback.
 *
 * `sigkill-during-recovery` enters the rollback through `after-health` and is
 * killed at the `DURING_RECOVERY` checkpoint, after the recovery has begun but
 * before it repairs the containers. The isolation stage is the only caller
 * that passes `allowIsolationCheckpoints`; production refuses the variable
 * before it reads it.
 */
const INJECTION_FOR_SCENARIO = Object.freeze({
  'successful-deployment': undefined,
  'candidate-startup-failure': 'bad-image',
  'after-health-failure': 'after-health',
  'sigkill-after-previous-stop': 'before-up',
  'sigkill-before-acceptance-commit': 'after-acceptance',
  'sigkill-during-recovery': 'after-health',
})

/**
 * The transaction's own `--fail-at` value for a scenario.
 *
 * `candidate-startup-failure` has no `--fail-at`: the failure is the image
 * itself, and the transaction must discover it through `compose up` followed
 * by a health check that never passes. Passing `before-up` would stop the
 * previous stack and throw before the candidate was created, which measures a
 * different branch and would let a candidate that cannot even start be
 * reported as a startup failure it never reached.
 */
const FAIL_AT_FOR_SCENARIO = Object.freeze({
  'successful-deployment': undefined,
  'candidate-startup-failure': undefined,
  'after-health-failure': 'after-health',
  'sigkill-after-previous-stop': 'before-up',
  'sigkill-before-acceptance-commit': 'after-acceptance',
  'sigkill-during-recovery': 'after-health',
})

/**
 * The checkpoint each real SIGKILL scenario parks at.
 *
 * `--fail-at` alone is not a SIGKILL: the transaction throws, catches its own
 * error and runs the in-process rollback, so the independent `deploy:recover`
 * entry point is never exercised. These scenarios set
 * `ZEUS_TEST_CHECKPOINTS`, wait for the marker the transaction writes, and
 * send SIGKILL to the deployment process. Recovery is then a separate
 * `deploy.mjs recover` invocation reading the journal the killed process left.
 *
 * The first two scenarios keep their `--fail-at` value in
 * `INJECTION_FOR_SCENARIO`; it is never reached because the kill lands at the
 * checkpoint first. Keeping it makes the expected failure explicit in the
 * command, and `sigkill-during-recovery` needs `after-health` to enter the
 * rollback before `DURING_RECOVERY` can be reached.
 */
const KILL_FOR_SCENARIO = Object.freeze({
  'sigkill-after-previous-stop': 'AFTER_ALL_PREVIOUS_STOPPED',
  'sigkill-before-acceptance-commit': 'BEFORE_ACCEPTANCE_COMMIT',
  'sigkill-during-recovery': 'DURING_RECOVERY',
})

/** The scenarios a unit runs, in the order they run. */
function scenariosFor(unitId) {
  return REQUIRED_SCENARIOS[unitId] ?? ['successful-deployment']
}

/**
 * Runs the transaction and kills it once it reaches a named checkpoint.
 *
 * A `spawnSync` cannot observe a marker while the child is parked — it owns
 * the event loop until the child exits, and this child never will. The async
 * spawn lets the harness poll the `.reached` file the transaction writes and
 * send the real SIGKILL the scenario names.
 */
async function runTransactionUntilKilled(args, { checkpoint, checkpointDirectory }) {
  return await new Promise(resolve => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: {
        ...process.env,
        ZEUS_TEST_CHECKPOINTS: checkpoint,
        ZEUS_TEST_CHECKPOINT_DIR: checkpointDirectory,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let killed = false
    const marker = path.join(checkpointDirectory, `${checkpoint}.reached`)
    const deadline = Date.now() + 180_000
    const poll = setInterval(() => {
      if (!killed && fs.existsSync(marker)) {
        killed = child.kill('SIGKILL')
      }
      if (Date.now() > deadline && !killed) {
        clearInterval(poll)
        child.kill('SIGKILL')
      }
    }, 50)

    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
    })
    child.on('error', error => {
      clearInterval(poll)
      resolve({ status: null, signal: null, killed: false, stdout, stderr: `${stderr}${error.message}` })
    })
    child.on('exit', (status, signal) => {
      clearInterval(poll)
      resolve({ status, signal, killed, stdout, stderr })
    })
  })
}

/** The recovery verdict a killed transaction left, read from its own report. */
function recoveryVerdict(recoveryFile) {
  let report
  try {
    report = JSON.parse(fs.readFileSync(recoveryFile, 'utf8'))
  } catch {
    return 'NOT_REACHED'
  }
  if (report.decision === 'ROLLED_BACK') return 'ROLLED_BACK'
  if (report.decision === 'NOTHING_TO_RECOVER' || report.decision === 'NOTHING_TO_ROLL_BACK') {
    return 'NOTHING_TO_ROLL_BACK'
  }
  if (report.decision === 'BLOCKED') return 'ROLLBACK_FAILED'
  /*
   * `recoverFromJournal` writes `verdict.overall` rather than a top-level
   * decision. A complete recovery is the rollback succeeding; a partial or
   * failed one is not.
   */
  if (report.verdict?.overall === 'COMPLETE') return 'ROLLED_BACK'
  if (report.verdict?.overall === 'PARTIAL' || report.verdict?.overall === 'FAILED') {
    return 'ROLLBACK_FAILED'
  }
  return 'UNKNOWN'
}

async function runCase({ unit, scenario = 'successful-deployment', run, images, basePort, outDir, keep, baseTopology }) {
  /*
   * ## Each case gets its own data directories
   *
   * Sharing them made the second case start against the first case's database
   * — and an Admin deployment onto a populated database sets
   * `ZEUS_ADMIN_BOOTSTRAP=false`, which is correct there and fatal for a fresh
   * stack: `Admin database has no users`. The data directories are part of
   * what a deployment owns, so they are part of what a case owns.
   */
  const dataRoot = path.join(outDir, `data-${unit.id}`)
  fs.mkdirSync(path.join(dataRoot, 'admin'), { recursive: true })
  fs.mkdirSync(path.join(dataRoot, 'ai'), { recursive: true })
  fs.chmodSync(path.join(dataRoot, 'admin'), 0o777)
  fs.chmodSync(path.join(dataRoot, 'ai'), 0o777)

  const caseResult = {
    unit: unit.id,
    scenario,
    candidateVariant: scenario === 'candidate-startup-failure' ? 'bad' : 'next',
    verdict: 'FAIL',
    targetAcceptance: 'FAIL',
    targetRecovery: 'NOT_APPLICABLE',
    foreignContainerEvents: [],
    foreignDataMutations: [],
    foreignServicesAvailable: false,
    detail: '',
  }

  /*
   * The ports must be free before anything is started.
   *
   * A matrix that fails at `docker compose up` with "port is already
   * allocated" is reporting the previous run's leftovers, not the deployment.
   * Failing here names the port instead.
   */
  const portraits = tryDocker(['ps', '--format', '{{.Names}}\t{{.Ports}}']) ?? ''
  for (const port of Object.values(portsFor(basePort))) {
    const holder = portraits.split('\n').find(line => line.includes(`:${port}->`))
    if (holder) {
      /*
       * A leftover from a previous matrix run is this matrix's to remove; the
       * container's name says which run it came from, and the run id is in it.
       * Anything else holding the port is somebody else's and stops the matrix
       * with the name of the process rather than a compose error.
       */
      const holderName = holder.split('\t')[0]
      /*
       * A leftover from *any* matrix run is this matrix's to remove.
       *
       * The run id changes every invocation, so a run that died before its
       * own `downAll` holds the ports under a name the next invocation does
       * not recognise — and every retry then fails on the previous attempt's
       * container. The prefix and the `-<unit>` shape are what identify a
       * matrix stack; the run id is not.
       *
       * The check is still narrow: a container must both start with `zeus-`
       * and be one of this matrix's unit names. Production's containers are
       * `zeus-playground`, `zeus-admin` and `zeus-ai-workbench` — no run id
       * segment — and a production container can never match.
       */
      if (isMatrixContainer(holderName)) {
        tryDocker(['rm', '-f', holderName])
        /*
         * Removing a container does not release its port at the same instant:
         * the daemon's proxy for the published binding lets go a moment later.
         * Failing on `docker ps` while the kernel has already released the
         * socket — and the reverse — makes a retry impossible to interrupt at
         * the wrong time. Wait for the port itself, not for the container.
         */
        for (let attempt = 0; attempt < 30; attempt += 1) {
          if (!portIsPublished(port)) break
          AtomicsWait(500)
        }
        if (portIsPublished(port)) {
          throw new Error(`port ${port} is still held after removing ${holderName}`)
        }
      } else {
        throw new Error(`port ${port} is held by ${holderName} before ${unit.id}; the matrix does not take ports from other stacks`)
      }
    }
  }

  /*
   * ## Every unit starts on its baseline, the target included
   *
   * The case is an upgrade: baseline → candidate. The target unit needs a
   * previous container for the transaction to replace, and it needs one that
   * is *not* the candidate, or "deployed successfully" would mean nothing.
   *
   * The three baselines share one data root per case. Each unit's compose
   * environment names its own subdirectory, so Admin's baseline and Admin's
   * deployment use the same `data-admin/admin` — which is what an upgrade is:
   * the same data, new bytes.
   */
  upBaseline({ run, images, basePort, dataRoot, outDir })

  const before = snapshot(run)
  const foreignUnits = UNITS.filter(other => other.id !== unit.id)
  const beforeData = Object.fromEntries(
    foreignUnits
      .map(other => {
        const digest = directoryDigest(path.join(dataRoot, other.id === 'admin' ? 'admin' : 'ai'))
        return [other.id, digest]
      })
      .filter(([, digest]) => digest !== undefined),
  )

  const eventsFile = path.join(outDir, `${unit.id}.events.log`)
  const watcher = startEvents(eventsFile)

  try {
    /*
     * The layout has to live under the repository's `infra/deployment/`.
     *
     * `resolveTrustedDeploymentFile` refuses a layout anywhere else, and that
     * refusal is right: the layout is the file that names the containers and
     * ports a deployment may touch, and a path outside the reviewed tree is a
     * path nobody approved. The matrix writes into a run-scoped file there and
     * removes it with the run.
     */
    const layoutDirectory = path.join(ROOT, 'infra/deployment/isolation', run)
    fs.mkdirSync(layoutDirectory, { recursive: true })
    const layoutFile = path.join(layoutDirectory, `${unit.id}.layout.json`)
    writeLayout({ file: layoutFile, run, basePort, dataRoot, outDir })
    const planFile = path.join(outDir, `${unit.id}.plan.json`)
    const candidateVariant = scenario === 'candidate-startup-failure' ? 'bad' : 'next'
    const { sha256 } = writePlan({
      file: planFile,
      unit,
      images,
      layoutFile,
      run,
      basePort,
      candidateVariant,
    })

    /*
     * The secrets file the production stage reads.
     *
     * A matrix run has its own credentials, and they are separated the same way
     * production's are: an operator account and a viewer account with different
     * passwords, so `assertCredentialSeparation` is exercised rather than
     * bypassed. Mode 0600 because the reader refuses anything looser.
     */
    const secretsFile = path.join(outDir, `${unit.id}.secrets.env`)
    fs.writeFileSync(
      secretsFile,
      [
        'ZEUS_ADMIN_EMAIL=matrix-operator@example.invalid',
        'ZEUS_ADMIN_PASSWORD=matrix-operator-password-1234',
        'ZEUS_ADMIN_VIEWER_PASSWORD=matrix-viewer-password-5678',
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    fs.chmodSync(secretsFile, 0o600)

    /*
     * A topology copy whose project names carry this run's prefix.
     *
     * The scope takes the compose project from the topology, and the guard
     * compares a container's project label against it. Both sides therefore
     * have to agree — and both have to differ from production's, or the matrix
     * would be creating containers inside the running stack's projects, where
     * a `compose down` reaches them.
     */
    const topologyFile = path.join(outDir, `topology.${run}.json`)
    fs.writeFileSync(
      topologyFile,
      `${JSON.stringify(
        {
          ...baseTopology,
          units: Object.fromEntries(
            Object.entries(baseTopology.units).map(([id, unit]) => [
              id,
              { ...unit, composeProject: `zeus-${run}-${id}` },
            ]),
          ),
        },
        null,
        2,
      )}\n`,
    )

    /*
     * `spawnSync`, not `execFileSync`.
     *
     * A scenario that injects a failure makes the deployment exit non-zero, and
     * `execFileSync` throws on that — so the block that reads the outcome never
     * ran, `caseResult` kept its `FAIL` initial value, and every failure
     * scenario was unpassable by construction regardless of what the rollback
     * actually did. The matrix could not have produced a green report for the
     * scenarios it exists to measure.
     *
     * Here the exit code is data: `PASS` is read from the report the stage
     * wrote, and the exit status is used only to tell "the stage ran and said
     * PASS" from "the stage ran and said otherwise".
     */
    const deploymentOut = path.join(outDir, `${unit.id}-${scenario}`)
    const deploymentArgs = [
      path.join(ROOT, 'scripts/deploy.mjs'),
      'isolation',
      '--topology',
      topologyFile,
      '--layout',
      layoutFile,
      '--layout-sha256',
      sha256OfFile(layoutFile),
      '--env-file',
      secretsFile,
      '--plan',
      planFile,
      '--plan-sha256',
      sha256,
      '--project',
      `zeus-${run}-${unit.id}`,
      '--out',
      deploymentOut,
      /*
       * One state directory per case.
       *
       * The transaction refuses to start while an earlier transaction in the
       * same directory is unfinished — correct behaviour, and it made the
       * second case fail on the first case's RECOVERY_REQUIRED journal. Each
       * case is its own deployment and gets its own record.
       */
      '--state-dir',
      path.join(outDir, `state-${unit.id}-${scenario}`),
      /*
       * The failure this scenario injects, if any.
       *
       * `--fail-at` is refused by the production stage and accepted here
       * because this runs against a topology copy whose projects, state
       * directories, data directories and ports all carry the run id.
       */
      ...(FAIL_AT_FOR_SCENARIO[scenario] ? ['--fail-at', FAIL_AT_FOR_SCENARIO[scenario]] : []),
      '--browsers',
      'chromium',
      /*
       * The acceptance account, which the Admin unit validates even when the
       * browser acceptance is skipped: `assertCredentialSeparation` refuses a
       * deployment whose operator password is the one a synthetic sign-in
       * would use. A Playground or AI run has no Admin surface and passes
       * nothing; an Admin run must.
       */
      ...(unit.id === 'admin' ? ['--email', 'matrix-acceptance@example.invalid', '--password', 'matrix-acceptance-password-9012'] : []),
    ]
    const killCheckpoint = KILL_FOR_SCENARIO[scenario]
    let result
    if (killCheckpoint) {
      const checkpointDirectory = path.join(deploymentOut, 'checkpoints')
      fs.mkdirSync(checkpointDirectory, { recursive: true })
      result = await runTransactionUntilKilled(deploymentArgs, {
        checkpoint: killCheckpoint,
        checkpointDirectory,
      })
    } else {
      result = spawnSync(process.execPath, deploymentArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    /*
     * ## What a failure scenario is supposed to produce
     *
     * A successful deployment is expected to report PASS. A scenario that
     * injects a failure is expected to *fail* — that is the injection working —
     * and the question is what it left behind, which the foreign-resource
     * assertions below answer.
     *
     * Reading `targetAcceptance` as "the transaction said PASS" for both made
     * every failure scenario unpassable: the injection did its job, the
     * rollback restored the unit, and the case was reported FAIL for the one
     * thing it was supposed to do.
     *
     * ## The outcome is read from the report the transaction writes
     *
     * Two files exist in `--out`, and only one of them is dependable:
     *
     *   deployment-transaction.json   written by `writeTransactionReport`, for
     *                                 every outcome — PASS, ROLLED_BACK,
     *                                 ROLLBACK_FAILED
     *   transaction.json              written by `stageIsolation` after
     *                                 `runDeploymentTransaction` *returns*
     *
     * A failed transaction throws, so the second file is only ever written for
     * a successful deployment. Reading it made every failure scenario look like
     * the transaction never ran — `NOT_REACHED` in all fifteen — which is the
     * one answer that hides whether the rollback worked.
     */
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    const reportFile = path.join(deploymentOut, 'deployment-transaction.json')
    let transactionReport
    try {
      transactionReport = JSON.parse(fs.readFileSync(reportFile, 'utf8'))
    } catch {
      transactionReport = undefined
    }
    const killed = Boolean(killCheckpoint && result.killed && result.signal === 'SIGKILL')
    const injected = Boolean(INJECTION_FOR_SCENARIO[scenario])
    const saidPass = transactionReport?.status === 'PASS'
    caseResult.failureActuallyInjected = injected || killed
    caseResult.processKilled = killed
    if (killCheckpoint) caseResult.killCheckpoint = killCheckpoint
    caseResult.targetAcceptance = killed
      ? 'FAILED_AS_INJECTED'
      : injected
      ? saidPass
        ? 'UNEXPECTED_PASS'
        : 'FAILED_AS_INJECTED'
      : saidPass
        ? 'PASS'
        : 'FAIL'
    /*
     * What "the unit came back" means, per scenario.
     *
     * `ROLLED_BACK` is a rollback that ran and restored the previous set.
     * `NOTHING_TO_ROLL_BACK` is the transaction's own `FAILED` status: the
     * failure landed before SWITCHING, no container was stopped, and the
     * previous stack was never touched. It is a successful outcome for a
     * scenario injected in that window, and demanding `ROLLED_BACK` there would
     * fail a case for not undoing something it never did.
     *
     * `FOLLOWED_BY_RECOVERY` is a recovered stack after the process died:
     * `deploy:recover` ran as a separate process and its verdict is the one
     * that says whether the unit is back. A `RECOVERY_REQUIRED` journal with no
     * recovery behind it is not that.
     */
    const status = transactionReport?.status
    if (killed) {
      /*
       * A killed process has no transaction report. Recovery is a separate
       * process with its own report, and that verdict is the one that says
       * whether the unit came back.
       */
      const recoveryOut = path.join(deploymentOut, 'recover')
      const recovery = spawnSync(
        process.execPath,
        [
          path.join(ROOT, 'scripts/deploy.mjs'),
          'recover',
          '--state-dir',
          path.join(outDir, `state-${unit.id}-${scenario}`),
          '--out',
          recoveryOut,
        ],
        { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
      caseResult.recoveryDecision = recoveryVerdict(path.join(recoveryOut, 'recovery.json'))
      caseResult.targetRecovery = caseResult.recoveryDecision
      caseResult.detail = `${output}${recovery.stdout ?? ''}${recovery.stderr ?? ''}`.slice(-1200)
    } else {
      caseResult.targetRecovery = injected
        ? transactionReport === undefined
          ? 'NOT_REACHED'
          : status === 'ROLLED_BACK'
            ? 'ROLLED_BACK'
            : status === 'FAILED'
              ? 'NOTHING_TO_ROLL_BACK'
              : status === 'ROLLBACK_FAILED' || status === 'RECOVERY_REQUIRED'
                ? 'ROLLBACK_FAILED'
                : 'UNKNOWN'
        : 'NOT_APPLICABLE'
      caseResult.detail = output.slice(-600)
    }
  } catch (error) {
    caseResult.detail = `${error?.stdout ?? ''}${error?.stderr ?? ''}${error?.message ?? error}`.slice(-1200)
  }

  await watcher.stop()

  const after = snapshot(run)
  const events = readEvents(eventsFile)
  /*
   * ## The target's containers are named, not prefix-matched
   *
   * `zeus-${run}-${unit.id}-` is right for `playground` and `admin` and wrong
   * for a unit whose container name does not carry the unit id — the AI unit's
   * workbench is `...-workbench`, not `...-ai-workbench` under the run prefix.
   * Matching by prefix made the workbench look foreign in its own deployment,
   * and its legitimate replacement was reported as an isolation breach.
   *
   * The names come from the same map the compose environment uses, so the
   * assertion and the stack cannot disagree about what this deployment owns.
   */
  /*
   * The unit id is not the container key.
   *
   * `containersFor` is keyed by the transaction's names — `playground`,
   * `admin`, `aiHost`, `workbench` — and the AI unit's id is `ai`. Looking up
   * `owned[unit.id]` gave `undefined` for it, so the workbench was not in the
   * target set and its own replacement was reported as a foreign mutation.
   */
  const owned = containersFor(run)
  const keyOfUnit = { playground: 'playground', admin: 'admin', ai: 'workbench' }
  const targetContainers = new Set([owned[keyOfUnit[unit.id]]])
  const foreignNames = new Set(Object.keys(before).filter(name => !targetContainers.has(name)))

  for (const event of events) {
    if (!INTERRUPTING.has(event.action)) continue
    if (foreignNames.has(event.name)) caseResult.foreignContainerEvents.push(`${event.action}:${event.name}`)
  }

  for (const name of foreignNames) {
    const was = before[name]
    const now = after[name]
    if (!now) caseResult.foreignContainerEvents.push(`${name}: removed`)
    else if (now.id !== was.id) caseResult.foreignContainerEvents.push(`${name}: id changed`)
    else if (now.startedAt !== was.startedAt) caseResult.foreignContainerEvents.push(`${name}: restarted`)
    else if (now.image !== was.image) caseResult.foreignContainerEvents.push(`${name}: image changed`)
    else if (!now.running) caseResult.foreignContainerEvents.push(`${name}: not running`)
  }

  for (const other of foreignUnits) {
    const key = other.id === 'admin' ? 'admin' : 'ai'
    if (directoryDigest(path.join(dataRoot, key)) !== beforeData[other.id]) {
      caseResult.foreignDataMutations.push(`${other.id}:${key}`)
    }
  }

  caseResult.foreignServicesAvailable = foreignUnits.every(other =>
    httpOk(portsFor(basePort)[other.id === 'playground' ? 'playgroundHost' : other.id === 'admin' ? 'admin' : 'workbench']),
  )

  if (!keep) downAll({ run, images, basePort, dataRoot, outDir })

  const clean =
    caseResult.foreignContainerEvents.length === 0 &&
    caseResult.foreignDataMutations.length === 0 &&
    caseResult.foreignServicesAvailable
  /*
   * A failure scenario passes when the injection happened and the unit came
   * back — the point of the scenario is the recovery, not the deployment.
   */
  /*
   * A failure scenario passes when the injection happened and the unit is back.
   *
   * "Back" has two honest answers, and the transaction's own status says which:
   * `ROLLED_BACK` when containers were stopped and restored, and
   * `NOTHING_TO_ROLL_BACK` when the failure landed before the first stop — the
   * latter is not a weaker pass, it is the correct outcome for that window.
   */
  const RECOVERED = new Set(['ROLLED_BACK', 'NOTHING_TO_ROLL_BACK'])
  const targetOk = INJECTION_FOR_SCENARIO[scenario]
    ? caseResult.targetAcceptance === 'FAILED_AS_INJECTED' && RECOVERED.has(caseResult.targetRecovery)
    : caseResult.targetAcceptance === 'PASS'
  caseResult.verdict = targetOk && clean ? 'PASS' : 'FAIL'
  return caseResult
}

function httpOk(port) {
  if (!port) return false
  const result = execFileSync(
    'curl',
    ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '5', `http://127.0.0.1:${port}/`],
    { encoding: 'utf8' },
  )
  return /^(2|3)/.test(result) || result === '401' || result === '403'
}

async function main() {
  return mainBody()
}

/**
 * Removes whatever a previous run of this namespace left behind.
 *
 * The matrix stops with a precise message when the ports are taken, but a run
 * that died before its `downAll` leaves containers that hold them — and an
 * operator's next step should be to fix the deployment, not to work out which
 * of four containers is the leftover. Matched by the run's own name, so a
 * parallel matrix on the same host is untouched.
 */
function cleanNamespace(run) {
  const names = tryDocker(['ps', '-a', '--format', '{{.Names}}'])?.split('\n').filter(Boolean) ?? []
  const mine = names.filter(name => name.startsWith(`zeus-${run}-`))
  if (mine.length > 0) {
    tryDocker(['rm', '-f', ...mine])
    console.log(`# removed ${mine.length} container(s) left by ${run}`)
  }
  const networks = tryDocker(['network', 'ls', '--format', '{{.Name}}'])?.split('\n').filter(Boolean) ?? []
  const myNetworks = networks.filter(name => name.startsWith(`zeus-${run}-`))
  if (myNetworks.length > 0) tryDocker(['network', 'rm', ...myNetworks])
}

async function mainBody() {
  const run = process.env.ZEUS_MATRIX_RUN ?? `h${Date.now()}`
  const dirtyTooling = dirtyToolingPaths()
  if (dirtyTooling.length > 0) {
    console.error(
      `REFUSED: ${dirtyTooling.length} uncommitted deployment tooling file(s); the report's tooling commit would not be what ran`,
    )
    for (const path of dirtyTooling.slice(0, 10)) console.error(`  ${path}`)
    process.exitCode = 2
    return
  }
  /*
   * The run id becomes part of a compose project name, and Docker's rule for
   * those is lowercase alphanumerics, hyphens and underscores. Checking it here
   * turns `invalid project name "zeus-bkC-playground"` — which compose reports
   * after the stack has been planned — into one sentence before anything runs.
   */
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(run)) {
    console.error(`REFUSED: the run id ${JSON.stringify(run)} is not a valid compose name segment (lowercase letters, digits, hyphens, underscores)`)
    process.exitCode = 2
    return
  }
  const baseTopology = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'infra/deployment/production/topology.json'), 'utf8'),
  )
  const basePort = Number(process.env.ZEUS_MATRIX_BASE_PORT ?? 0)
  const outDir = process.env.ZEUS_MATRIX_OUT ?? path.join('/tmp', `zeus-isolation-${run}`)
  fs.mkdirSync(outDir, { recursive: true })

  const images = {}
  for (const product of Object.keys(TRANSACTION_KEY)) {
    const base = imageId(`zeus-${product}:${BASE_TAG}`)
    const next = imageId(`zeus-${product}:${NEXT_TAG}`)
    if (!base || !next) {
      console.error(`REFUSED: zeus-${product}:${BASE_TAG} or :${NEXT_TAG} is missing`)
      process.exitCode = 2
      return
    }
    if (base === next) {
      console.error(`REFUSED: ${product} baseline and candidate are the same image`)
      process.exitCode = 2
      return
    }
    images[product] = {
      base,
      next,
      bad: unstartableImage(product, next),
      platform: imagePlatform(`zeus-${product}:${NEXT_TAG}`),
    }
  }
  /*
   * Both forms, because the two consumers need different ones: the compose
   * environment interpolates an image *reference*, and the nginx contract
   * probe inspects an image *id*. Handing a reference to the contract check
   * made it read the tag's current target — the candidate — and start the
   * baseline stack without the mount it needs.
   */
  /*
   * ## The AI unit now runs a real baseline
   *
   * This used to start the AI stack on the candidate, on the claim that an old
   * workbench proxied `/ai-host/` to a Host the topology does not run and would
   * exit before the deployment began. Measured on 2026-12-02: the baseline
   * image `zeus-ai-workbench:matrix-base` is a plain nginx with the stock
   * `default.conf` — no `/ai-host/` location, no upstream — and it starts,
   * reports healthy and answers 200 on its own.
   *
   * The substitution mattered: with baseline and candidate the same image the
   * AI case could not observe a rollback at all, because there was no previous
   * version to roll back to. That is the "candidate as baseline" substitution
   * the directive names.
   */
  variantImages = {
    base: Object.fromEntries(Object.entries(images).map(([product, pair]) => [product, pair.base])),
    next: Object.fromEntries(Object.entries(images).map(([product, pair]) => [product, pair.next])),
    bad: Object.fromEntries(Object.entries(images).map(([product, pair]) => [product, pair.bad])),
    baseReference: Object.fromEntries(
      Object.keys(images).map(product => [product, `zeus-${product}:${BASE_TAG}`]),
    ),
    nextReference: Object.fromEntries(
      Object.keys(images).map(product => [product, `zeus-${product}:${NEXT_TAG}`]),
    ),
    badReference: Object.fromEntries(
      Object.keys(images).map(product => [product, `zeus-${product}:${BAD_TAG}`]),
    ),
  }
  if (process.env.ZEUS_MATRIX_PROBE_ONLY === '1') {
    for (const unit of UNITS) {
      const env = composeEnvironment({ run, images, basePort, dataRoot: path.join(outDir, 'data'), outDir })
      console.log(JSON.stringify(composeArgs({ run, unit, composeEnv: env, variant: 'base', tail: ['up'] })))
    }
    return
  }
  if (!basePort) {
    console.error('REFUSED: ZEUS_MATRIX_BASE_PORT must name four consecutive free ports')
    process.exitCode = 2
    return
  }

  /*
   * One case at a time.
   *
   * The three cases share a host and a port range, and the event stream is
   * attributed by name — two deployments running at once would interleave
   * their events and neither could be blamed for what it did.
   */
  cleanNamespace(run)

  /*
   * ## Every unit, every scenario
   *
   * One successful deployment per unit proves the happy path stays inside its
   * project. It proves nothing about the path that hurt production: the
   * rollback, which is where a unit's failure reached another unit's
   * containers. The scenarios below are the branches the transaction actually
   * has — a candidate that will not start, a candidate that is healthy and
   * fails acceptance, and three kills at the points where the journal is the
   * only thing that can finish the job.
   */
  const cases = []
  const requestedUnits = process.env.ZEUS_MATRIX_UNITS?.split(',').filter(Boolean)
  const requestedScenarios = process.env.ZEUS_MATRIX_SCENARIOS?.split(',').filter(Boolean)
  const selectedUnits = requestedUnits?.length
    ? UNITS.filter(unit => requestedUnits.includes(unit.id))
    : UNITS
  const diagnosticOnly = Boolean(requestedUnits?.length || requestedScenarios?.length)
  for (const unit of selectedUnits) {
    console.log(`# ${unit.id}`)
    for (const scenario of scenariosFor(unit.id).filter(
      entry => !requestedScenarios?.length || requestedScenarios.includes(entry),
    )) {
      const entry = await runCase({ unit, scenario, run, images, basePort, outDir, keep: false, baseTopology })
      cases.push(entry)
      console.log(
        `  ${scenario}: ${entry.verdict} target=${entry.targetAcceptance} recovery=${entry.targetRecovery} ` +
          `foreign=${entry.foreignContainerEvents.length} data=${entry.foreignDataMutations.length} available=${entry.foreignServicesAvailable}`,
      )
      for (const event of entry.foreignContainerEvents) console.log(`    EVENT ${event}`)
      for (const mutation of entry.foreignDataMutations) console.log(`    DATA ${mutation}`)
      if (entry.verdict !== 'PASS' && entry.detail) console.log(`    DETAIL ${entry.detail.slice(-400)}`)
    }
  }

  const report = {
    schema: 'zeus.deployment-isolation-matrix/v1',
    candidateId: `sha256:${createHash('sha256')
      .update(JSON.stringify(images))
      .digest('hex')}`,
    toolingCommit: gitHead(),
    run,
    generatedAt: new Date().toISOString(),
    platform: {
      host: `${process.platform}/${process.arch}`,
      docker: tryDocker(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}']) ?? 'UNKNOWN',
    },
    requiredScenarios: Object.fromEntries(UNITS.map(unit => [unit.id, scenariosFor(unit.id)])),
    diagnosticOnly,
    selection: {
      units: selectedUnits.map(unit => unit.id),
      scenarios: requestedScenarios ?? null,
    },
    composeTemplates: Object.fromEntries(
      UNITS.map(unit => {
        const base = composeTemplate(unit)
        const files =
          unit.id === 'playground'
            ? playgroundComposeFiles(base, probe(`zeus-playground:${NEXT_TAG}`))
            : [base]
        return [
          unit.id,
          [...new Set(files)].map(file => ({
            path: path.relative(ROOT, file).split(path.sep).join('/'),
            sha256: sha256OfFile(file),
          })),
        ]
      }),
    ),
    cases,
    passed:
      !diagnosticOnly &&
      cases.length === selectedUnits.reduce(
        (count, unit) =>
          count +
          scenariosFor(unit.id).filter(
            entry => !requestedScenarios?.length || requestedScenarios.includes(entry),
          ).length,
        0,
      ) &&
      cases.every(entry => entry.verdict === 'PASS'),
    selectedPassed: cases.length > 0 && cases.every(entry => entry.verdict === 'PASS'),
  }
  const file = path.join(outDir, 'isolation-matrix.json')
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`${report.passed ? 'PASS' : 'FAIL'} ${file}`)
  process.exitCode = report.passed || (diagnosticOnly && report.selectedPassed) ? 0 : 1
}

main()
