# Zeus Playground: the editor and the untrusted preview, in one image.
#
# ## What this does not do any more
#
# The previous Dockerfile started from `rust:1.95-bookworm`, copied `crates/`
# and `packages/`, installed the wasm32 target and built the compiler from
# source. That belongs to the core repository. Here every Zeus package comes
# from npm — including `@zeus-js/compiler-wasm`, whose published tarball carries
# `zeus-compiler.wasm` — so there is no Rust toolchain in this image and no
# core source tree to copy.
#
# ## Two listeners, one image
#
# `:80` serves the trusted host, `:81` the untrusted preview. The sandbox
# server sends `Content-Security-Policy: sandbox allow-scripts`, which is what
# makes the browser give that document an opaque origin. Serving both on one
# origin would silently drop the isolation, so the second listener is part of
# the product, not a build detail.
FROM node:24.24.0-bookworm-slim AS build

WORKDIR /app

ARG PNPM_VERSION=10.33.4
RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate

# The commit that started this build. Passed in because `.dockerignore` removes
# `.git`, so the build has no history to read it from — and `build-info.mjs`
# calls `git rev-parse` before it falls back to the environment. Without this
# the build died with `spawnSync git ENOENT`, which names a missing binary
# rather than a missing input.
#
# `apps/ai-workbench` declares the same argument for the same reason. The
# runtime stage below declares it again: an ARG does not carry across FROM.
ARG ZEUS_APP_COMMIT
ENV ZEUS_APP_COMMIT=${ZEUS_APP_COMMIT}

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json .npmrc ./
COPY apps/playground/package.json apps/playground/package.json
COPY .demo-candidates ./.demo-candidates

RUN pnpm install --frozen-lockfile --filter @zeus-ecosystem/playground...

# The build identity needs two things outside the app directory.
#
# `vite.config.ts` imports `scripts/release/build-info.mjs`, which reads
# `infra/contracts/published-pair.json` and the lockfile. Without these the
# build fails with `Could not resolve '../../scripts/release/build-info.mjs'` —
# which is what the first image build after that plugin was added did, and it
# failed in the container rather than in CI's build job because only the
# container has a copy scope narrow enough to notice.
#
# `apps/ai-workbench` copies the same two paths for the same reason.
COPY infra/contracts ./infra/contracts
COPY scripts/release ./scripts/release

COPY apps/playground ./apps/playground

# The sandbox document may be mounted under a path prefix in production, so its
# asset URLs must be relative; `vite.config.ts` rewrites them at build time.
# Both are required, and neither has a usable fallback.
#
# Left unset, `resolveSandboxUrl` derives the sandbox from `location.port + 1`.
# That is true inside this image (80 → 81) and false the moment the ports are
# mapped or a reverse proxy fronts one of them, which is every real deployment:
# the host then frames `:8080` while the sandbox listens on `:8081`, the browser
# blocks it on `frame-src`, and the editor renders and compiles normally with no
# preview. The build fails here instead of shipping that.
ARG VITE_ZEUS_SANDBOX_URL
ARG VITE_ZEUS_SANDBOX_ORIGIN
ARG VITE_ZEUS_PLAYGROUND_HOST_ORIGINS

RUN test -n "$VITE_ZEUS_SANDBOX_URL" \
      || (echo "VITE_ZEUS_SANDBOX_URL is required: the sandbox is a second origin and cannot be derived from the host at runtime" >&2 && exit 1)
RUN test -n "$VITE_ZEUS_PLAYGROUND_HOST_ORIGINS" \
      || (echo "VITE_ZEUS_PLAYGROUND_HOST_ORIGINS is required: the sandbox rejects parent messages from unlisted origins" >&2 && exit 1)
ENV VITE_ZEUS_SANDBOX_URL=$VITE_ZEUS_SANDBOX_URL \
    VITE_ZEUS_SANDBOX_ORIGIN=$VITE_ZEUS_SANDBOX_ORIGIN \
    VITE_ZEUS_PLAYGROUND_HOST_ORIGINS=$VITE_ZEUS_PLAYGROUND_HOST_ORIGINS

RUN pnpm --filter @zeus-ecosystem/playground exec vite build

# `zeus-compiler.wasm` is a published asset of the compiler package, resolved by
# `new URL('./zeus-compiler.wasm', import.meta.url)` inside the bundle. If the
# build stopped emitting it the image would start and fail on first compile, so
# its presence is asserted here rather than discovered in production.
RUN test -n "$(ls apps/playground/dist/assets/*.wasm 2>/dev/null)" \
    || (echo "no .wasm asset in dist: the published compiler package did not resolve" >&2 && exit 1)

# The compiler and vendor chunks have content-hashed names. Isolate their
# bytes and normalise build timestamps so changing build-info or editor code
# does not force the next runner to upload these large files again.
RUN mkdir -p /stable/assets \
    && find apps/playground/dist/assets -maxdepth 1 -type f \
       \( -name '*.wasm' -o -name 'babel-*.js' -o -name 'vendor-*.js' \) \
       -exec mv -t /stable/assets {} + \
    && touch -d @0 /stable /stable/assets /stable/assets/*

FROM nginx:1.30.9-alpine AS runtime

ARG ZEUS_APP_COMMIT
ARG ZEUS_VERSION
ARG ZEUS_DEMO_CANDIDATE_ID
ARG ZEUS_DEMO_SOURCE=published
LABEL org.opencontainers.image.revision=$ZEUS_APP_COMMIT \
      org.opencontainers.image.version=$ZEUS_VERSION \
      io.zeus.demo.candidate=$ZEUS_DEMO_CANDIDATE_ID \
      io.zeus.demo.source=$ZEUS_DEMO_SOURCE

# A template, not a file: the image's entrypoint runs envsubst over
# `/etc/nginx/templates/*.template` at start and writes the result into
# `/etc/nginx/conf.d/`. The CSP source list for the preview origin is a
# deployment property (a self-hosted install frames its own sandbox), so it
# cannot be baked in. `apps/ai-workbench` uses the same mechanism.
COPY apps/playground/deploy/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /stable /usr/share/nginx/html
COPY --from=build /app/apps/playground/dist /usr/share/nginx/html

# Defaults keep an unconfigured image behaving exactly as the public
# deployment does. Both are origins, not bare hosts: CSP source expressions
# require the scheme.
ENV ZEUS_SANDBOX_ORIGIN=https://playground.moonbyte.top:8443 \
    ZEUS_PLAYGROUND_HOST_ORIGIN=https://playground.moonbyte.top:8443

EXPOSE 80 81

# Without this, `docker inspect .State.Health` is empty and the release gate's
# health check falls back to `.State.Status` — which reads `running` forever and
# reports `health check: timeout` sixty seconds later. The other three apps
# declare one; this one did not.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q --spider http://127.0.0.1/ || exit 1
