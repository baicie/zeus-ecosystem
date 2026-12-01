/**
 * The three compose projects production actually runs.
 *
 * ## Why this is data and not code
 *
 * Each unit has a compose project, a compose file, a working directory, a set of
 * services and a set of ports, and every one of those was measured on the host
 * rather than invented. Writing them into a function would make them a second
 * copy of what `docker inspect` says, and the two would drift the first time
 * somebody redeployed by hand.
 *
 * ## Why three units and not one stack
 *
 * The repository can build, verify and deploy four products as one `compose up`
 * — `host-validation/compose.yml` does exactly that — and it is the wrong shape
 * for production. One stack means deploying the Playground restarts Admin's
 * database container, and a failure in the AI unit takes the Playground down
 * with it. The products already run as three independent projects on the host;
 * the engine adopts that shape rather than replacing it.
 *
 * What the engine centralises is everything above the container: the images, the
 * plan, the contract, the compose templates, the backups, the transaction, the
 * recovery and the evidence. Not the runtime layout.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const TOPOLOGY_SCHEMA = 'zeus.ecosystem.production-topology/v1'
export const TOPOLOGY_FILE = 'infra/deployment/production/topology.json'

/** The unit ids, in the order a first adoption should attempt them. */
export const ADOPTION_ORDER = ['playground', 'admin', 'ai']

export function readTopology(root) {
  const file = join(resolve(root), TOPOLOGY_FILE)
  if (!existsSync(file)) throw new Error(`${file} is missing; the deployment engine cannot know what production runs`)

  const topology = JSON.parse(readFileSync(file, 'utf8'))
  const { errors } = validateTopology(topology)
  if (errors.length > 0) {
    throw new Error(`production topology ${file} is invalid: ${errors.join('; ')}`)
  }
  return topology
}

/**
 * Checks the topology against itself and against the product contract.
 *
 * The checks that matter are the ones that would otherwise be discovered by a
 * deployment: a unit naming a product that does not exist, two units claiming
 * one compose project, a service listed in `stopOrder` that is not in the set.
 */
export function validateTopology(topology, { products } = {}) {
  const errors = []

  if (topology?.schema !== TOPOLOGY_SCHEMA) {
    errors.push(`schema must be ${TOPOLOGY_SCHEMA}, got ${JSON.stringify(topology?.schema)}`)
    return { errors }
  }

  const units = topology.units ?? {}
  const ids = Object.keys(units)
  if (ids.length === 0) errors.push('the topology declares no units')

  const projects = new Map()
  const ports = new Map()

  for (const [id, unit] of Object.entries(units)) {
    const at = `units.${id}`

    if (!Array.isArray(unit.products) || unit.products.length === 0) {
      errors.push(`${at}.products must be a non-empty array`)
    }
    if (typeof unit.composeProject !== 'string' || unit.composeProject === '') {
      errors.push(`${at}.composeProject is required`)
    } else {
      /*
       * Two units on one compose project is not a naming problem — it is a
       * unit boundary that does not exist. `compose up` in one would reconcile
       * the other's services.
       */
      if (projects.has(unit.composeProject)) {
        errors.push(`${at}.composeProject ${JSON.stringify(unit.composeProject)} is also used by units.${projects.get(unit.composeProject)}`)
      }
      projects.set(unit.composeProject, id)
    }

    if (typeof unit.composeFile !== 'string' || !unit.composeFile.startsWith('/')) {
      errors.push(`${at}.composeFile must be an absolute path on the host`)
    }
    if (typeof unit.workingDirectory !== 'string' || !unit.workingDirectory.startsWith('/')) {
      errors.push(`${at}.workingDirectory must be an absolute path on the host`)
    }

    if (!Array.isArray(unit.services) || unit.services.length === 0) {
      errors.push(`${at}.services must be a non-empty array`)
    } else {
      for (const field of ['startOrder', 'stopOrder']) {
        const order = unit[field]
        if (!Array.isArray(order)) {
          errors.push(`${at}.${field} must be an array`)
          continue
        }
        /* A start or stop order that names a service the unit does not run. */
        for (const service of order) {
          if (!unit.services.includes(service)) {
            errors.push(`${at}.${field} names ${JSON.stringify(service)}, which is not in services`)
          }
        }
        for (const service of unit.services) {
          if (!order.includes(service)) {
            errors.push(`${at}.${field} omits ${JSON.stringify(service)}; a partial order is an undefined order`)
          }
        }
      }
    }

    if (!Array.isArray(unit.expectedPorts) || unit.expectedPorts.length === 0) {
      errors.push(`${at}.expectedPorts must be a non-empty array`)
    } else {
      for (const port of unit.expectedPorts) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          errors.push(`${at}.expectedPorts contains ${JSON.stringify(port)}, which is not a port`)
          continue
        }
        /*
         * Two units publishing one host port is how a deployment of the
         * Playground kills the Admin container: the second `compose up` cannot
         * bind, and the first stays stopped.
         */
        if (ports.has(port)) {
          errors.push(`${at}.expectedPorts ${port} is also published by units.${ports.get(port)}`)
        }
        ports.set(port, id)
      }
    }

    if (!Array.isArray(unit.dataDirectories)) errors.push(`${at}.dataDirectories must be an array`)
    if (!Array.isArray(unit.legacyEnvFiles)) errors.push(`${at}.legacyEnvFiles must be an array`)

    if (unit.stateful === true && (unit.dataDirectories ?? []).length === 0) {
      errors.push(`${at} is stateful but names no dataDirectories; a backup needs to know what to copy`)
    }

    /*
     * Products, when the caller supplies the contract.
     *
     * A unit that names a product this repository does not build is a plan that
     * cannot be filled in. The reverse — a product no unit runs — is reported
     * too, because a product nobody deploys is a product nobody releases.
     */
    if (products) {
      const known = new Set((products.products ?? []).map(product => product.productId))
      for (const product of unit.products ?? []) {
        if (!known.has(product)) {
          errors.push(`${at}.products names ${JSON.stringify(product)}, which is not a product`)
        }
      }
    }
  }

  if (products) {
    const covered = new Set(Object.values(units).flatMap(unit => unit.products ?? []))
    for (const product of products.products ?? []) {
      /*
       * A product with `deploymentUnit: null` is built and tested but not
       * deployed. The reference AI Host is one: the production AI unit is the
       * workbench alone, and the Host remains as the implementation of the
       * `/ai-host/` protocol and the fixture its contract tests drive.
       *
       * A product with a unit that no topology entry runs is still an error —
       * that is a contract that says "this is deployed" about something
       * nothing deploys.
       */
      if (product.deploymentUnit === null) continue
      if (!covered.has(product.productId)) {
        errors.push(`product ${product.productId} is deployed by no unit`)
      }
    }
  }

  return { errors }
}

/** The unit a product belongs to, or `undefined`. */
export function unitOfProduct(topology, productId) {
  for (const [id, unit] of Object.entries(topology.units ?? {})) {
    if ((unit.products ?? []).includes(productId)) return id
  }
  return undefined
}

/** The products of one unit, in start order where the unit declares one. */
export function unitProducts(topology, unitId) {
  const unit = topology.units?.[unitId]
  if (!unit) return undefined

  const order = unit.startOrder ?? []
  const products = unit.products ?? []
  return [...products].sort((left, right) => {
    const leftIndex = order.indexOf(left)
    const rightIndex = order.indexOf(right)
    return (leftIndex === -1 ? Infinity : leftIndex) - (rightIndex === -1 ? Infinity : rightIndex)
  })
}

/**
 * Whether a plan's unit and its products agree with the topology.
 *
 * A plan that names the `admin` unit and three products would stop services
 * outside its own project, which is the failure the unit boundary exists to
 * prevent.
 */
export function checkPlanUnit({ topology, unitId, products }) {
  const problems = []
  const unit = topology.units?.[unitId]

  if (!unit) {
    return { problems: [`${JSON.stringify(unitId)} is not a deployment unit; known: ${Object.keys(topology.units ?? {}).join(', ')}`] }
  }

  const expected = new Set(unit.products ?? [])
  const actual = new Set(products ?? [])

  for (const product of actual) {
    if (!expected.has(product)) {
      problems.push(`${product} is not part of the ${unitId} unit (it deploys ${[...expected].join(', ')})`)
    }
  }
  for (const product of expected) {
    if (!actual.has(product)) {
      problems.push(`the ${unitId} unit deploys ${product}, and the plan does not name it`)
    }
  }

  return { unit, problems }
}
