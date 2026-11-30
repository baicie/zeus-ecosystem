#!/usr/bin/env bash
#
# Publishes the four product images and records what the registry said.
#
# ## Why this is a separate command, not a step in CI
#
# A push is a publication: once a manifest is in the registry, someone can pull
# it, and a deployment plan can name it. It is not something a build should do
# because the build succeeded. `app-images.yml` builds and records evidence on
# every push to main, and its push step is `echo "pushing is a separate,
# approved step"` — that is deliberate and this script is that step.
#
# ## What it refuses
#
#   * an image whose evidence is not on disk — nothing to validate
#   * a tag that is not the candidate's commit, so a pushed tag can be traced
#   * a second push of the same tag with different bytes
#   * any push without `--confirm`, which names the candidate being published
#   * a working tree with uncommitted changes to an app — the image would not
#     correspond to the commit the plan names
#   * an image whose revision label is missing or names another commit
#   * a registry whose answer is UNKNOWN — an unreachable registry is not a
#     free tag
#
# ## What it records
#
# The digest the registry returns in `Docker-Content-Digest`, read back by
# pulling it — not a hash of the manifest JSON the terminal printed, and not a
# local image id. Those are three different values and only the first is a
# registry identity.
#
# The report is also the input `deploy:evidence` reads, so it carries the
# source commit and the lockfile sha256 as well: a delivery report from another
# tree is not evidence for this candidate, and the evidence step refuses it.
#
# ## A partial push
#
# The four products are independent. A failure on the fourth must not republish
# the first three, and must not be reported as if nothing was pushed. Each
# product's state is recorded separately — PUSHED, REUSED, FAILED — and
# re-running the same command picks up only what is unfinished.
#
# ## The logic is in the module
#
# `scripts/release/publish-images.mjs` holds the registry client, the preflight
# and the state machine. It lives there because it is JSON, HTTP and per-product
# state, and assembling that with `printf` produced three real defects: no
# ABSENT branch (so a new tag could never be published), a digest computed from
# pretty-printed JSON, and a dry run that returned before asking the registry.
#
# Usage:
#   bash scripts/release/publish-images.sh --confirm <candidate-sha> [--dry-run]
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

exec node scripts/release/publish-images.mjs "$@"
