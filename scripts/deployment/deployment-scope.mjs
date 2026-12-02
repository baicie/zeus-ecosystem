/**
 * What one deployment is allowed to touch, decided once, before anything moves.
 *
 * ## Why this module exists
 *
 * On 2026-12-01 a Playground deployment — one product, one service, one compose
 * project — stopped and renamed all four production containers. The engine had
 * the right scope (`transactionServices: ['playground']`) and never used it for
 * the operation that matters: `capturePreviousState` walked the whole layout,
 * `stopPreviousContainers` stopped what was captured, and the rollback tried to
 * repair three services it had no business holding.
 *
 * The fix is not a narrower loop. A scope that one function reads and another
 * ignores is a scope that will be ignored again the next time somebody adds a
 * function. So the scope is computed once from the approved plan and the
 * measured production topology, frozen, hashed, and passed to every mutating
 * path — capture, backup, stop, compose, rollback, recovery, cleanup.
 *
 * ## Why it is derived and not declared
 *
 * The plan says which products this deployment publishes. The topology says
 * which compose project, file, services, ports and data directories those
 * products run under. Neither alone is a scope: the plan does not know that
 * `ai-host` publishes no host port, and the topology does not know that this
 * particular deployment is the Playground's. The scope is the intersection, and
 * the intersection is checked against both.
 *
 * ## What the global layout is still for
 *
 * Reading. `inspectProductionContainers` describes the whole host, Caddy's
 * upstreams name every product, and a port conflict is a fact about the host
 * rather than about this deployment. Those readers keep the full layout. What
 * they must not do is decide what gets stopped, backed up, removed or restored —
 * that is `scope.resources`, and nothing else.
 */
import { createHash } from 'node:crypto'

export const SCOPE_SCHEMA = 'zeus.ecosystem.deployment-scope/v1'

/**
 * The transaction key each product is tracked under.
 *
 * These are the keys `previous.containers` has always used, and every mutating
 * path speaks them. `ai-host` is `aiHost` because that is what the transaction
 * wrote before there was a scope; renaming it now would invalidate every
 * previous-state record on the host.
 */
export const PRODUCT_TRANSACTION_KEY = {
  playground: 'playground',
  admin: 'admin',
  'ai-host': 'aiHost',
  'ai-workbench': 'workbench',
}

/** The compose *service* name each product declares, which is not the product id. */
export const PRODUCT_COMPOSE_SERVICE = {
  playground: 'playground',
  admin: 'admin',
  'ai-host': 'ai-host',
  'ai-workbench': 'ai-workbench',
}

/**
 * The layout keys a unit owns.
 *
 * `layout.containers` is keyed by transaction key, so this is the same
 * vocabulary under a different name — kept separate because the two are filled
 * from different places (the layout file versus the transaction's `names`).
 */
const UNIT_TRANSACTION_KEYS = {
  playground: ['playground'],
  admin: ['admin'],
  /*
   * One key, because the unit is one service.
   *
   * It used to be `aiHost` and `workbench`: the workbench proxied `/ai-host/`
   * to a companion Host, so the two had to be replaced together. With BYOK the
   * reader's provider is the upstream and the unit is the workbench alone —
   * `aiHost` is no longer in the AI unit's scope, which is what stops a
   * deployment from touching a Host that is not deployed.
   */
  ai: ['workbench'],
  'full-stack': ['playground', 'admin', 'aiHost', 'workbench'],
}

/** The layout `ports` keys a unit is reachable on, for its own health checks. */
const UNIT_PORT_KEYS = {
  playground: ['playgroundHost', 'playgroundSandbox'],
  admin: ['admin'],
  ai: ['workbench'],
  'full-stack': ['playgroundHost', 'playgroundSandbox', 'admin', 'workbench'],
}

/** The layout `dataDirs` keys a unit may read, write, back up or restore. */
/**
 * The data directory key each product owns on the host, when it owns one.
 *
 * ## Why this is keyed by product and not by unit
 *
 * It was a unit → keys map, which is a second copy of a fact the topology
 * already states: `dataDirectories` is a field on every unit. When the AI unit
 * stopped being stateful, the topology said so and this map still handed it
 * `/home/ubuntu/zeus-ai/data` — so a deployment would have created, mounted and
 * backed up a directory for a unit that keeps nothing.
 *
 * The map below says only which *layout* key a product's directory lives in —
 * a fact about the layout file's shape, which the topology cannot know. Whether
 * the unit has one at all comes from the topology.
 */
const PRODUCT_DATA_KEY = {
  admin: 'admin',
  'ai-host': 'ai',
}

/**
 * The manifest products each unit serves.
 *
 * The Playground image serves two: it hosts the native lab and the WebC studio.
 * That one-to-many mapping is why "products" and "manifest products" are
 * different fields — the acceptance manifest lists four products while the
 * Playground deployment publishes one image.
 */
const UNIT_MANIFEST_PRODUCTS = {
  playground: ['native-lab', 'webc-studio'],
  admin: ['admin'],
  ai: ['ai-workbench'],
  'full-stack': ['webc-studio', 'native-lab', 'admin', 'ai-workbench'],
}

export class ScopeError extends Error {
  constructor(problems) {
    super(`the deployment scope is not valid: ${problems.join('; ')}`)
    this.name = 'ScopeError'
    this.problems = problems
  }
}

/**
 * The canonical JSON the scope digest covers.
 *
 * Sorted keys and no whitespace, because the hash has to be reproducible from
 * the journal on a host that reads it back with a different Node version. A
 * digest over `JSON.stringify` of an object with insertion-order keys would
 * differ between the writer and the recovery reader for no reason at all.
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/**
 * Builds the immutable scope for one deployment.
 *
 * ## Inputs, and why each is required
 *
 *   * `unit` — the approved plan's unit. Not a CLI string: the plan is what a
 *     human approved, and a flag that disagrees with it is the failure the
 *     plan exists to catch.
 *   * `topology` — the measured production topology. The compose project, the
 *     compose file and the service list come from here, not from a guess.
 *   * `layout` — the full production layout, used only to resolve container
 *     names, ports, data directories and product URLs *for this unit*.
 *   * `products` — the products the plan publishes. Checked against the unit's
 *     own product list.
 *
 * Every problem is collected rather than thrown on the first one: a scope that
 * is wrong in three ways should say so in one message, because the operator is
 * about to change the plan, not the host.
 */
export function buildDeploymentScope({ unit, topology, layout, products, projectName }) {
  const problems = []

  if (typeof unit !== 'string' || unit.length === 0) {
    throw new ScopeError(['the deployment unit is missing'])
  }

  const topologyUnit =
    unit === 'full-stack'
      ? {
          /*
           * `full-stack` is the host-validation shape and it is not in the
           * topology, because the topology describes production. It gets a
           * synthetic unit whose project name is the one the host-validation
           * compose has always used.
           */
          products: ['playground', 'admin', 'ai-host', 'ai-workbench'],
          /*
           * ## A caller may run the full-stack shape under its own project
           *
           * The production units take their project name from the topology,
           * which describes what is actually running and must not be renamed.
           * `full-stack` is not a production unit — it is the local integration
           * shape — and a simulation runs it under a run-scoped project so two
           * runs, or a run and a leftover, cannot see each other's containers.
           *
           * Refusing the name produced a scope that expected
           * `zeus-host-validation` while the compose had created
           * `zeus-simulate-…`, so the first cleanup of a simulated deployment
           * was refused by the guard as a foreign project.
           */
          composeProject: projectName ?? 'zeus-host-validation',
          composeFile: 'infra/deployment/host-validation/compose.yml',
          services: ['playground', 'admin', 'ai-host', 'ai-workbench'],
          startOrder: ['playground', 'admin', 'ai-host', 'ai-workbench'],
          stopOrder: ['ai-workbench', 'ai-host', 'admin', 'playground'],
          /*
           * `full-stack` is the host-validation shape: it runs the AI Host, so
           * the AI data directory is part of what it owns. Naming the two
           * here is what lets the layout check below compare like with like —
           * an empty list said "this shape owns no data directory" while the
           * layout it is given has two.
           */
          dataDirectories: ['/home/ubuntu/zeus-admin/data', '/home/ubuntu/zeus-ai/data'],
          expectedPorts: [],
          legacyAdoption: false,
          stateful: true,
        }
      : topology?.units?.[unit]

  if (!topologyUnit) {
    throw new ScopeError([
      `${JSON.stringify(unit)} is not a deployment unit; known: full-stack, ${Object.keys(topology?.units ?? {}).join(', ')}`,
    ])
  }

  const unitProducts = topologyUnit.products ?? []
  const plannedProducts = Array.isArray(products) ? products : []

  if (plannedProducts.length === 0) {
    problems.push('the plan publishes no products')
  }

  /*
   * The plan's products must be exactly the unit's.
   *
   * A subset is not a narrower deployment, it is an incomplete one: an AI unit
   * that publishes only the workbench loses the host its `/ai-host/` proxy
   * needs, and the workbench comes up healthy while every command fails.
   */
  for (const product of plannedProducts) {
    if (!unitProducts.includes(product)) {
      problems.push(`${product} is not part of the ${unit} unit (it runs ${unitProducts.join(', ')})`)
    }
  }
  for (const product of unitProducts) {
    if (!plannedProducts.includes(product)) {
      problems.push(`the ${unit} unit runs ${product} and the plan does not publish it`)
    }
  }

  const transactionKeys = UNIT_TRANSACTION_KEYS[unit] ?? []
  if (transactionKeys.length === 0) problems.push(`the ${unit} unit owns no transaction keys`)

  const containers = layout?.containers ?? {}
  const containerNames = {}
  for (const key of transactionKeys) {
    const name = containers[key]
    if (typeof name !== 'string' || name.length === 0) {
      problems.push(`the layout has no container name for ${key}`)
      continue
    }
    containerNames[key] = name
  }

  /*
   * Compose services and transaction keys are two vocabularies for the same
   * set. Two keys may not share one service (nothing does today, and allowing
   * it would make the reverse map ambiguous when recovery reads a container
   * back).
   */
  const services = unit === 'full-stack'
    ? topologyUnit.services
    : [...(topologyUnit.services ?? [])]
  if (services.length === 0) problems.push(`the ${unit} unit declares no compose services`)

  const serviceToKey = {}
  for (const product of unitProducts) {
    const key = PRODUCT_TRANSACTION_KEY[product]
    const service = PRODUCT_COMPOSE_SERVICE[product]
    if (!key || !service) {
      problems.push(`${product} has no transaction key or compose service`)
      continue
    }
    if (!transactionKeys.includes(key)) {
      problems.push(`${product} maps to transaction key ${key}, which the ${unit} unit does not own`)
      continue
    }
    if (!services.includes(service)) {
      problems.push(`${product} maps to compose service ${service}, which the ${unit} unit does not declare`)
      continue
    }
    serviceToKey[service] = key
  }

  /*
   * Data directories this unit actually owns, from the topology.
   *
   * A stateless unit contributes none — the AI unit is the workbench alone and
   * keeps nothing server-side — so a deployment of it creates no directory,
   * mounts none, and backs none up. That is decided here, once, rather than by
   * every consumer remembering which units are stateful.
   */
  const dataDirectories = {}
  for (const product of unitProducts) {
    const key = PRODUCT_DATA_KEY[product]
    if (key === undefined) continue
    const dir = layout?.dataDirs?.[key]
    if (typeof dir !== 'string' || dir.length === 0) {
      problems.push(`the layout has no data directory for ${key}`)
      continue
    }
    /*
     * ## A unit with no declared data directory owns none
     *
     * The topology says which host directories a unit has. A unit that
     * declares none — the AI unit, whose workbench keeps everything in the
     * reader's browser — must not be handed one by a layout, because a
     * deployment would then create, mount and back up a directory for a unit
     * that keeps nothing.
     *
     * A unit that *does* declare directories is not compared by path here. The
     * layout names where its directories are, and a rehearsal or a matrix run
     * legitimately points at a different root than production; demanding the
     * production path would refuse every run that is not production. What
     * matters is that the unit has a directory at all, and that a unit with
     * none does not get one.
     */
    if ((topologyUnit.dataDirectories ?? []).length === 0) {
      problems.push(`${key}: the ${unit} unit declares no data directory, so a layout must not name one`)
      continue
    }
    dataDirectories[key] = dir
  }

  const portKeys = UNIT_PORT_KEYS[unit] ?? []
  const portNumbers = []
  for (const key of portKeys) {
    const port = layout?.ports?.[key]
    if (typeof port !== 'number') {
      problems.push(`the layout has no port for ${key}`)
      continue
    }
    portNumbers.push(port)
  }

  if (problems.length > 0) throw new ScopeError(problems)

  const manifestProducts = UNIT_MANIFEST_PRODUCTS[unit] ?? []
  const productsForUrls = {}
  for (const product of plannedProducts) {
    const url = layout?.products?.[product]
    if (typeof url === 'string') productsForUrls[product] = url
  }

  const scope = Object.freeze({
    schema: SCOPE_SCHEMA,
    deploymentUnit: unit,
    products: Object.freeze([...plannedProducts]),
    transactionKeys: Object.freeze([...transactionKeys]),
    composeProject: topologyUnit.composeProject,
    composeFile: topologyUnit.composeFile,
    services: Object.freeze([...services]),
    serviceToKey: Object.freeze({ ...serviceToKey }),
    containerNames: Object.freeze({ ...containerNames }),
    dataDirectories: Object.freeze({ ...dataDirectories }),
    expectedPorts: Object.freeze([...portNumbers]),
    manifestProducts: Object.freeze([...manifestProducts]),
    startOrder: Object.freeze([...(topologyUnit.startOrder ?? services)]),
    stopOrder: Object.freeze([...(topologyUnit.stopOrder ?? services)]),
    /*
     * Whether the unit was adopted from a topology this repository did not
     * create. It decides whether a rollback replays the previous compose or
     * restarts the previous images in ours — a first adoption has no "ours"
     * that has ever run.
     */
    legacyAdoption: topologyUnit.legacyAdoption === true,
    stateful: topologyUnit.stateful === true,
  })

  const scopeSha256 = `sha256:${createHash('sha256').update(canonicalJson(scope)).digest('hex')}`
  return Object.freeze({ ...scope, scopeSha256 })
}

/**
 * Recomputes the digest of a scope document read back from a journal.
 *
 * A recovery must not trust the embedded `scopeSha256` just because it is
 * there: the whole point of the digest is that the document beside it can be
 * checked. This strips the digest field, hashes what remains, and returns the
 * value the document claims so the caller can compare it with the journal.
 */
export function scopeDocumentSha256(scope) {
  const { scopeSha256: _recorded, ...body } = scope ?? {}
  return `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`
}

/**
 * Refuses a scope document that is not the one this transaction wrote.
 *
 * `recoverFromJournal` runs after the original process is gone. Its journal is
 * the only record of what the deployment owned, so a scope that does not hash
 * to the recorded value — or that names a different unit — is a reason to
 * stop, not a puzzle to solve by falling back to the full layout.
 */
export function assertScopeDocument(scope, { expectedSha256, expectedUnit } = {}) {
  const problems = []
  if (scope?.schema !== SCOPE_SCHEMA) {
    problems.push(`the scope is not a ${SCOPE_SCHEMA} document`)
  }
  if (typeof expectedUnit === 'string' && scope?.deploymentUnit !== expectedUnit) {
    problems.push(
      `the scope names the ${String(scope?.deploymentUnit)} unit, but the journal names ${expectedUnit}`,
    )
  }
  const actual = scopeDocumentSha256(scope)
  if (typeof scope?.scopeSha256 !== 'string' || scope.scopeSha256 !== actual) {
    problems.push(`the scope document hashes to ${actual}, not its recorded ${String(scope?.scopeSha256)}`)
  }
  if (typeof expectedSha256 === 'string' && actual !== expectedSha256) {
    problems.push(`the scope document hashes to ${actual}, but the journal records ${expectedSha256}`)
  }
  if (problems.length > 0) throw new ScopeError(problems)
  return true
}

/** Whether a transaction key is inside this deployment's scope. */
export function scopeOwnsKey(scope, key) {
  return (scope?.transactionKeys ?? []).includes(key)
}

/** Whether a compose service is inside this deployment's scope. */
export function scopeOwnsService(scope, service) {
  return (scope?.services ?? []).includes(service)
}

/** Whether a container name is inside this deployment's scope. */
export function scopeOwnsContainer(scope, name) {
  return Object.values(scope?.containerNames ?? {}).includes(name)
}

/** Whether a data directory is inside this deployment's scope. */
export function scopeOwnsDataDirectory(scope, directory) {
  return Object.values(scope?.dataDirectories ?? {}).includes(directory)
}

/**
 * Refuses a compose file that declares services outside the scope.
 *
 * ## Why this is read from compose and not from the file
 *
 * `compose.yml` is a template with `:?`-guarded variables; guessing its
 * services with a YAML parser would read the defaults and miss an override the
 * env file supplies. `docker compose config --services` is the same resolution
 * the daemon will perform, so it is the only answer that predicts what is
 * about to happen.
 */
export function assertComposeServicesMatchScope(scope, actualServices) {
  const expected = [...scope.services].sort()
  const actual = [...(actualServices ?? [])].sort()
  const problems = []
  for (const service of actual) {
    if (!expected.includes(service)) {
      problems.push(`${service} is in the compose file and not in the ${scope.deploymentUnit} scope`)
    }
  }
  for (const service of expected) {
    if (!actual.includes(service)) {
      problems.push(`${service} is in the ${scope.deploymentUnit} scope and not in the compose file`)
    }
  }
  if (problems.length > 0) {
    throw new ScopeError(problems)
  }
  return true
}

/**
 * The layout view one unit is allowed to act on.
 *
 * The full layout is still the description of production; this is the part of
 * it a mutating path may use. Fields are present-and-empty rather than absent,
 * because the functions that consume them index into them and `undefined.admin`
 * is a crash far from the decision that caused it.
 */
export function scopedLayout(layout, scope) {
  const containers = {}
  for (const [key, name] of Object.entries(scope.containerNames)) containers[key] = name

  const legacyContainers = {}
  for (const [key, name] of Object.entries(layout?.legacyContainers ?? {})) {
    if (scopeOwnsKey(scope, key)) legacyContainers[key] = name
  }

  const dataDirs = { ...scope.dataDirectories }
  /*
   * Only the ports this unit publishes.
   *
   * `layout.ports` is the whole host's map. A port-conflict check over it asks
   * about ports this deployment never intended to publish, and on a host
   * running three projects another unit always holds one — which reads as
   * "somebody else is on my port" for a port that is not mine.
   */
  const ports = {}
  for (const key of Object.keys(layout?.ports ?? {})) {
    if (!(scope.expectedPorts ?? []).includes(layout.ports[key])) continue
    ports[key] = layout.ports[key]
  }

  const products = {}
  for (const [key, url] of Object.entries(layout?.products ?? {})) {
    if (scope.products.includes(key)) products[key] = url
  }

  return {
    ...layout,
    containers,
    legacyContainers,
    dataDirs,
    ports,
    products,
  }
}

/**
 * Refuses a previous-state record that describes services outside the scope.
 *
 * A record is not a scope. The accident's previous-state named four containers
 * for a one-container deployment, and a recovery that trusts the record would
 * repeat the same out-of-scope repair. This is checked on read, at the point
 * the record is about to be used, because a record written by an older build
 * cannot be fixed by changing today's writer.
 */
export function assertPreviousStateInScope(scope, previous) {
  const keys = Object.keys(previous?.containers ?? {})
  const outside = keys.filter(key => !scopeOwnsKey(scope, key))
  if (outside.length > 0) {
    throw new ScopeError([
      `the previous state records ${outside.join(', ')}, which the ${scope.deploymentUnit} unit does not own`,
    ])
  }
  return true
}
