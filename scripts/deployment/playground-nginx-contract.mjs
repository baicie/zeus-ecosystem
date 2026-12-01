/**
 * Whether an image supplies its own nginx configuration or needs the host's.
 *
 * ## Why this has to be measured rather than assumed
 *
 * Two generations of the Playground image exist on the production host, and
 * they need opposite things at `/etc/nginx/conf.d/default.conf`:
 *
 *   * built **after** the template moved into the image — the entrypoint
 *     renders `/etc/nginx/templates/default.conf.template` there, and a
 *     read-only mount over the path makes the render fail and the container
 *     exit;
 *   * built **before** it — `/etc/nginx/conf.d` is empty, nothing listens, and
 *     the only way the container serves anything is the host file mounted in.
 *
 * The first is the candidate; the second is the rollback target. A deployment
 * that assumes either one cannot deploy onto a host that has the other, and the
 * 2026-12-01 incident was exactly that: the candidate was assumed to work under
 * the old mount.
 *
 * ## How it is measured
 *
 * By asking the image. `docker run --entrypoint sh <image> -c 'test -d …'`
 * starts the image's own filesystem and reads it — the same bytes the
 * deployment is about to run, not a tag or a label that could describe a
 * different build. Nothing in the image runs beyond `sh` and `test`.
 *
 * A `HEALTHCHECK`-style label would be cheaper and is not used: a label is
 * metadata an image can carry while its contents disagree, and this decision
 * has to follow the contents.
 */
import { spawnSync } from 'node:child_process'

export const NGINX_CONTRACT = Object.freeze({
  /** The image renders its own configuration; mount nothing over it. */
  TEMPLATE: 'TEMPLATE',
  /** The image needs the host configuration mounted over the path. */
  MOUNT: 'MOUNT',
})

/** Where the nginx image's entrypoint looks for templates. */
const TEMPLATE_DIRECTORY = '/etc/nginx/templates'

/**
 * Reads an image's nginx contract.
 *
 * Returns `{ contract, why }`. An image that cannot be run at all is an error
 * rather than a default: guessing here is how a container is started with the
 * wrong contract and reports a healthy stack that serves nothing.
 */
export function nginxContractOf(imageReference, { docker = defaultDocker } = {}) {
  const result = docker([
    'run',
    '--rm',
    '--network',
    'none',
    '--read-only',
    '--entrypoint',
    'sh',
    imageReference,
    '-c',
    `if [ -d ${TEMPLATE_DIRECTORY} ]; then echo TEMPLATE; elif [ -s /etc/nginx/conf.d/default.conf ]; then echo MOUNT; else echo NONE; fi`,
  ])

  if (result.status !== 0) {
    throw new Error(
      `cannot read the nginx contract of ${imageReference}: ${String(result.stderr ?? '').trim().slice(0, 300)}`,
    )
  }

  const answer = String(result.stdout ?? '').trim()
  if (answer === 'TEMPLATE') {
    return {
      contract: NGINX_CONTRACT.TEMPLATE,
      why: `${imageReference} carries ${TEMPLATE_DIRECTORY}`,
    }
  }
  if (answer === 'MOUNT') {
    return {
      contract: NGINX_CONTRACT.MOUNT,
      why: `${imageReference} carries its own default.conf`,
    }
  }
  if (answer === 'NONE') {
    /*
     * No template and no configuration: the image cannot serve without the
     * mount, so MOUNT is the only contract that can make it work.
     */
    return {
      contract: NGINX_CONTRACT.MOUNT,
      why: `${imageReference} has neither a template nor a default.conf; it requires the host configuration`,
    }
  }

  throw new Error(`the nginx contract probe for ${imageReference} answered ${JSON.stringify(answer)}`)
}

function defaultDocker(args) {
  return spawnSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * The compose files a Playground deployment passes, for an image.
 *
 * The base file is always first. The override is appended only when the image
 * needs the mount, which is the whole point: compose cannot express "mount this
 * volume only for some images", and an override file is the mechanism that can.
 */
export function playgroundComposeFiles(baseCompose, contract) {
  if (contract === NGINX_CONTRACT.MOUNT) {
    return [baseCompose, baseCompose.replace(/compose\.yml$/, 'compose.legacy-nginx.yml')]
  }
  return [baseCompose]
}
