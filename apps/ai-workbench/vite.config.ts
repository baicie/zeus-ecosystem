import { join, resolve } from 'node:path'
import process from 'node:process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vite'
import type { Plugin } from 'vite'

import {
  collectArtifactFiles,
  createBuildInfo,
} from '../../scripts/release/build-info.mjs'

/**
 * Two builds share this config:
 *
 * - production: the shell talks to the reference Host over `/ai-host/`.
 * - demo (`ZEUS_AI_DEMO=1`, for GitHub Pages): the same source, served under
 *   `<pages>/ai/`, replaying a recording of the real Host instead of calling
 *   one. `demo-host.ts` holds the adapter; the flag only swaps the host and
 *   moves the asset base.
 */
const demo = process.env.ZEUS_AI_DEMO === '1'
const demoBase = process.env.ZEUS_AI_DEMO_BASE ?? '/zeus-demos/ai/'

/**
 * Writes the build identity next to the bundle.
 *
 * Emitted as a separate asset rather than injected into the JS: the identity
 * has to be readable by a deployment check without executing the app, and a
 * constant baked into a chunk cannot be read that way.
 *
 * `createBuildInfo` fails closed when the upstream identity cannot be
 * verified. `ZEUS_ALLOW_SYNTHETIC_IDENTITY=1` is for local runs, and the
 * resulting record is marked `synthetic` so it cannot pass as release
 * evidence.
 */
function buildInfoPlugin(): Plugin {
  return {
    name: 'zeus-build-info',
    apply: 'build',
    writeBundle(options) {
      /*
       * The repository root, not the app directory: the release contract and
       * the lockfile both live there, and `createBuildInfo` resolves them
       * relative to whatever root it is given. Passing the app directory made
       * a present contract look missing.
       */
      const root = resolve(fileURLToPath(import.meta.url), '../../..')

      /*
       * Read from disk, after Vite wrote it.
       *
       * `generateBundle` runs before minification is finalised and before the
       * files are written, so hashing the in-memory chunks recorded sizes that
       * did not match what nginx served — the first simulated deployment failed
       * with `served file assets/index-CXOtI2Bs.js has the wrong byte length`,
       * 73 bytes recorded against 1635 served. `writeBundle` runs after the
       * output is on disk, and the digest is defined over exactly those bytes.
       *
       * `build-info.json` is excluded by `collectArtifactFiles`: including the
       * file that carries the digest would make the value depend on itself.
       */
      const outDir = options.dir ?? resolve(fileURLToPath(import.meta.url), '..', 'dist')
      const files = collectArtifactFiles(outDir)

      const info = createBuildInfo({
        root,
        product: 'ai-workbench',
        allowSynthetic: process.env.ZEUS_ALLOW_SYNTHETIC_IDENTITY === '1',
        artifactFiles: files,
      })

      /*
       * Written, not emitted. `writeBundle` runs after Vite has finished its
       * asset pipeline, so a file registered here would never be flushed; and
       * the record has to be written *after* the files it hashes are on disk,
       * because it excludes only itself.
       */
      writeFileSync(join(outDir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`)
    },
  }
}

export default defineConfig({
  plugins: [buildInfoPlugin()],
  base: demo ? demoBase : '/',
  define: {
    __ZEUS_AI_HOST__: JSON.stringify(process.env.ZEUS_AI_HOST_ORIGIN ?? ''),
    __ZEUS_AI_DEMO__: JSON.stringify(demo),
    __ZEUS_AI_DEMO_BASE__: JSON.stringify(demo ? demoBase : '/'),
    /*
     * Pages has an in-browser replay adapter. The server build only enables
     * Agent mode when a real Host is configured.
     *
     * The Host mode talks to `/ai-host/`, a companion service the deployed
     * unit no longer runs: with BYOK the reader's own provider is the upstream.
     * A build that still offered the mode would let a reader pick it and get a
     * 404 from an endpoint that is deliberately gone.
     *
     * Default `false`, because the default build is the one that ships. The
     * development build opts in with ZEUS_AI_HOST_MODE=on, which is also what
     * the Host protocol tests set — they drive a real Host on localhost and
     * need the mode to exist.
     */
    __ZEUS_AI_HOST_MODE__: JSON.stringify(demo || process.env.ZEUS_AI_HOST_MODE === 'on'),
  },
  /*
   * No `resolve.alias`.
   *
   * This app used to alias every @zeus-web/ai-* package at the sibling
   * zeus-ui source tree (packages/NAME/src/index.ts), which only resolves
   * inside that repository. After the move those paths point at nothing —
   * the build failed with UNLOADABLE_DEPENDENCY for all four packages — and an
   * alias back into another repository is exactly the reverse dependency this
   * migration is meant to remove.
   *
   * Every Zeus import now resolves to a published tarball through node_modules.
   */
  server: {
    host: '127.0.0.1',
    port: 5191,
    proxy: {
      '/ai-host/': {
        target: process.env.ZEUS_AI_HOST_ORIGIN ?? 'http://127.0.0.1:8788',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/ai-host/, ''),
        // Local parity with the production nginx ingress: inject the Host
        // credential server-side instead of exposing it to browser JS.
        headers: process.env.ZEUS_AI_UPSTREAM_TOKEN
          ? {
              Authorization: `Bearer ${process.env.ZEUS_AI_UPSTREAM_TOKEN}`,
            }
          : {},
      },
    },
  },
  preview: { host: '127.0.0.1', port: 4191 },
})
