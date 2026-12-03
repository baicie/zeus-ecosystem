/**
 * Reads the containers a unit currently runs, from the daemon on the host.
 *
 * ## Where this runs
 *
 * On the host, next to the daemon. `deploy.mjs production` is not a remote
 * orchestrator: it reads the production data directories, writes the Caddyfile
 * and runs `docker compose` against them, so it has to be executed where those
 * paths exist. That is why this calls `docker` directly rather than over SSH —
 * a reader that reached across a network would be measuring a different machine
 * from the one the rest of the deployment touches.
 *
 * ## Why this is separate from the transaction's own inspection
 *
 * The transaction inspects containers while it is deploying — after the lock is
 * taken, after the journal exists. The snapshot has to be taken *before* any of
 * that, because its whole purpose is to describe the state the deployment is
 * about to replace. Doing it first means a failure between the two still leaves
 * a record of what was there.
 *
 * ## What is read, and why each field
 *
 *   * `configDigest` — what a rollback restores. A tag may since have moved.
 *   * `containerId` — the identity the isolation check compares.
 *   * `wasRunning` — a container that was already stopped is not one this
 *     deployment stopped, and a rollback must not start it.
 *   * networks and mounts — a rollback recreates the container and has to
 *     attach it to the same network and the same data.
 */
import { execFileSync } from 'node:child_process'

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim()
}

function tryInspect(name) {
  try {
    return JSON.parse(docker(['inspect', name, '--format', '{{json .}}']))
  } catch {
    return undefined
  }
}

/**
 * The running containers of one production unit.
 *
 * `products` is the unit's product list; the container name for each comes from
 * the layout's `containers` map, because the transaction and the layout use the
 * same names and a guessed one would inspect nothing.
 */
export function inspectProductionContainers({ unit, products }) {
  const out = []

  for (const product of products) {
    const name = containerNameFor(product)
    const container = tryInspect(name)

    if (!container) {
      /*
       * Absent is recorded rather than skipped.
       *
       * A unit whose container is missing is a unit that is already down, and a
       * snapshot that omits it describes a stack that never ran. The failure
       * this prevents is adopting a broken unit and calling the adoption
       * successful because every service it *did* find came up.
       */
      out.push({
        serviceId: serviceIdFor(product),
        containerName: name,
        present: false,
      })
      continue
    }

    const image = (() => {
      try {
        return JSON.parse(docker(['image', 'inspect', container.Image, '--format', '{{json .}}']))
      } catch {
        return undefined
      }
    })()

    out.push({
      serviceId: serviceIdFor(product),
      containerId: container.Id,
      containerName: String(container.Name ?? name).replace(/^\//, ''),
      imageReference: image?.RepoDigests?.find(entry => entry.includes('@')) ?? container.Config?.Image ?? '',
      configDigest: container.Image,
      wasRunning: container.State?.Running === true,
      health: container.State?.Health?.Status,
      startedAt: container.State?.StartedAt,
      composeProject: container.Config?.Labels?.['com.docker.compose.project'],
      networks: Object.keys(container.NetworkSettings?.Networks ?? {}),
      mounts: (container.Mounts ?? []).map(mount => `${mount.Type}:${mount.Source}:${mount.Destination}`),
      ports: Object.entries(container.HostConfig?.PortBindings ?? {}).map(
        ([containerPort, bindings]) =>
          `${(bindings ?? []).map(binding => `${binding.HostIp ?? '0.0.0.0'}:${binding.HostPort}`).join(',')}->${containerPort}`,
      ),
    })
  }

  return out
}

/** The container name each product runs under in production. */
function containerNameFor(product) {
  return {
    playground: 'zeus-playground',
    admin: 'zeus-admin',
    'ai-host': 'zeus-ai-host',
    'ai-workbench': 'zeus-ai-workbench',
  }[product] ?? `zeus-${product}`
}

/** The service id inside the compose file, which is not the product id for AI. */
function serviceIdFor(product) {
  return {
    playground: 'playground',
    admin: 'admin',
    'ai-host': 'ai-host',
    'ai-workbench': 'ai-workbench',
  }[product] ?? product
}
