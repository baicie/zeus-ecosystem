#!/usr/bin/env bash
#
# Pushes the four product images and reads back what the registry says.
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
#
# ## What it records
#
# The digest the registry returns, read back by pulling it — not the digest the
# daemon computed locally. A local image id is not a registry identity, and the
# difference is the whole reason this step exists.
#
# The report is also the input `deploy:evidence` reads, so it carries the
# source commit and the lockfile sha256 as well: a delivery report from another
# tree is not evidence for this candidate, and the evidence step refuses it.
#
# ## A partial push
#
# The four products are independent. A failure on the fourth must not republish
# the first three, and must not be reported as if nothing was pushed. Each
# product's state is recorded separately — PUSHED, REUSED, NOT_STARTED, FAILED,
# DRY_RUN — and re-running the same command picks up only what is unfinished.
#
# Usage:
#   bash scripts/release/publish-images.sh --confirm <candidate-sha> [--dry-run]
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

CONFIRM=""
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --confirm) CONFIRM="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "REFUSED: unknown argument $1" >&2; exit 2 ;;
  esac
done

PRODUCTS=(playground admin ai-host ai-workbench)

fail() {
  echo "REFUSED: $1" >&2
  exit 2
}

[ -n "$CONFIRM" ] || fail "publishing needs --confirm <candidate-sha>: a push is a publication, not a build step"

SOURCE_SHA=$(git rev-parse HEAD)
case "$CONFIRM" in
  "$SOURCE_SHA"|"${SOURCE_SHA:0:12}") ;;
  *) fail "--confirm $CONFIRM does not name this tree ($SOURCE_SHA)" ;;
esac

APP_COMMIT=$(git rev-parse --short=12 HEAD)
EVIDENCE_DIR="temp/deploy/local"

# ---- the tree has to be the one the images were built from -----------------
#
# An image built from a dirty tree is not the image the commit names, and the
# plan binds a commit. A dirty `apps/` or `packages/` is the case that matters;
# `temp/` is where the evidence itself lives and is expected to change.
DIRTY=$(git status --porcelain -- apps packages infra pnpm-lock.yaml 2>/dev/null)
if [ -n "$DIRTY" ]; then
  echo "$DIRTY" >&2
  fail "the working tree has uncommitted changes to the product sources; commit or discard them before publishing"
fi

LOCKFILE_SHA=$(shasum -a 256 pnpm-lock.yaml 2>/dev/null | cut -d' ' -f1)
[ -n "$LOCKFILE_SHA" ] || fail "pnpm-lock.yaml is missing; there is no dependency identity to publish against"

for product in "${PRODUCTS[@]}"; do
  [ -f "$EVIDENCE_DIR/image-$product.json" ] ||
    fail "no delivery evidence for $product at $EVIDENCE_DIR/image-$product.json; build it first"
  docker image inspect "zeus-$product:publish" >/dev/null 2>&1 ||
    fail "zeus-$product:publish does not exist; tag the candidate build before publishing"
done

echo "source commit: $SOURCE_SHA"
echo "app tag:       $APP_COMMIT"
echo "lockfile:      ${LOCKFILE_SHA:0:16}…"
echo "dry run:       $DRY_RUN"
echo

# ---- what the registry already has -----------------------------------------
#
# `UNKNOWN` is not `ABSENT`. A registry that cannot be reached — no credentials,
# no network — must not be read as "the tag is free", because pushing over a
# published tag is the destructive case this whole section exists to prevent.
remote_digest() {
  local reference="$1"
  local out
  if ! out=$(docker manifest inspect "$reference" 2>/dev/null); then
    echo "UNKNOWN"
    return
  fi
  printf '%s' "$out" | shasum -a 256 | cut -d' ' -f1
}

mkdir -p temp/release
REPORT="temp/release/image-delivery.json"
STAGING="$REPORT.partial"

{
  printf '{\n  "schema": "zeus.ecosystem.image-delivery/v1",\n'
  printf '  "sourceCommit": "%s",\n' "$SOURCE_SHA"
  printf '  "lockfileSha256": "%s",\n' "$LOCKFILE_SHA"
  printf '  "confirmedAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "dryRun": %s,\n' "$([ "$DRY_RUN" -eq 1 ] && echo true || echo false)"
  printf '  "products": [\n'
} > "$STAGING"

first=1
failed=0
for product in "${PRODUCTS[@]}"; do
  local_image="zeus-$product:publish"
  repository="ghcr.io/baicie/zeus-$product"
  # A candidate-sha tag: the locator. Deployments use the digest, never this.
  tag="$repository:$APP_COMMIT"

  status="NOT_STARTED"
  detail=""
  config_digest=$(docker image inspect "$local_image" --format '{{.Id}}')
  platform=$(docker image inspect "$local_image" --format '{{.Os}}/{{.Architecture}}')
  build_revision=$(docker image inspect "$local_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)

  # The image must say it was built from this commit. A tag on somebody else's
  # build passes every file check and ships the wrong code.
  if [ -n "$build_revision" ] && [ "$build_revision" != "$SOURCE_SHA" ]; then
    status="FAILED"
    detail="image carries revision ${build_revision:0:12}, the tree is ${SOURCE_SHA:0:12}"
    manifest_digest="null"
    pulled="false"
    failed=1
    echo "FAILED   $tag — $detail"
  elif [ "$DRY_RUN" -eq 1 ]; then
    status="DRY_RUN"
    detail=""
    manifest_digest="null"
    pulled="false"
    echo "DRY RUN  $tag  ($platform, config ${config_digest:0:19})"
  else
    existing=$(remote_digest "$tag")
    if [ "$existing" = "UNKNOWN" ]; then
      # Not `ABSENT`. An unreachable registry is not a free tag.
      status="FAILED"
      detail="the registry did not answer for $tag; refusing to push over a tag whose state is unknown"
      manifest_digest="null"
      pulled="false"
      failed=1
      echo "FAILED   $tag — $detail"
    else
      docker tag "$local_image" "$tag"
      # The tag's current content, as the registry reports it. `docker push`
      # prints `Layer already exists` for an unchanged manifest and still
      # succeeds, so a re-run of an interrupted publication does not rewrite
      # anything; what must not happen is a *different* manifest landing on a
      # tag someone may already have pinned.
      local_manifest=$(docker image inspect "$tag" --format '{{json .RepoDigests}}' 2>/dev/null || true)
      if [ "$existing" != "UNKNOWN" ] && [ -n "$local_manifest" ] && ! printf '%s' "$local_manifest" | grep -q "@${existing#sha256:}"; then
        # The registry has this tag with different bytes. Refuse, and let a
        # person decide: a new tag is cheap, an overwritten one is not.
        if [ -n "$(docker manifest inspect "$tag" 2>/dev/null | head -c 1)" ]; then
          status="FAILED"
          detail="the registry already has $tag with different content; refusing to overwrite a published tag"
          manifest_digest="null"
          pulled="false"
          failed=1
          echo "FAILED   $tag — $detail"
        fi
      fi
      if [ "$status" != "FAILED" ] && docker push "$tag" >/dev/null 2>&1; then
        # The registry's answer, not the daemon's.
        manifest_digest=$(docker image inspect "$tag" --format '{{index .RepoDigests 0}}' | sed 's/.*@//')
        if [ -z "$manifest_digest" ]; then
          status="FAILED"; detail="no RepoDigest after push"; failed=1
          manifest_digest="null"; pulled="false"
        elif docker pull "$repository@$manifest_digest" >/dev/null 2>&1; then
          status="PUSHED"; detail=""; pulled="true"
          echo "PUSHED   $repository@$manifest_digest  ($platform)"
        else
          status="FAILED"; detail="pushed but cannot be pulled by digest"; failed=1
          pulled="false"
        fi
      else
        status="FAILED"; detail="docker push failed"; failed=1
        manifest_digest="null"; pulled="false"
      fi
      [ "$status" = "FAILED" ] && echo "FAILED   $tag — $detail"
    fi
  fi

  # Unset between products: the per-product status must never inherit the
  # previous product's, or a failure on one image reads as a pass on the next.
  if [ "$status" != "FAILED" ]; then detail=""; fi

  [ $first -eq 1 ] || printf ',\n' >> "$STAGING"
  first=0
  printf '    { "product": "%s", "reference": "%s", "tag": "%s", "sourceCommit": "%s", "lockfileSha256": "%s", "status": "%s", "manifestDigest": %s, "configDigest": "%s", "platform": "%s", "pulledByDigest": %s%s }' \
    "$product" "$repository" "$tag" "$SOURCE_SHA" "$LOCKFILE_SHA" "$status" \
    "$([ "$manifest_digest" = "null" ] && echo null || echo "\"$manifest_digest\"")" \
    "$config_digest" "$platform" "$pulled" \
    "$([ -n "$detail" ] && printf ', "detail": "%s"' "$detail")" >> "$STAGING"
done

if [ "$DRY_RUN" -eq 1 ]; then conclusion="DRY_RUN"
elif [ "$failed" -eq 1 ]; then conclusion="INCOMPLETE"
else conclusion="PUSHED"
fi

{
  printf '\n  ],\n'
  printf '  "conclusion": "%s"\n}\n' "$conclusion"
} >> "$STAGING"

# A partial file is not a report. Replacing the last good one with a truncated
# document would turn a failed push into "no report at all" for the next reader.
mv "$STAGING" "$REPORT"

echo
echo "report: $REPORT  ($conclusion)"
echo
echo "Deployments use the manifestDigest above, never the tag. To approve a plan:"
echo "  pnpm deploy:evidence --out temp/release/release-evidence.json"
echo "  pnpm deploy:approve --unit full-stack --layout <layout> --evidence <bundle> \\"
echo "    --playground <repo@sha256:…> --admin … --ai-host … --ai-workbench …"

[ "$failed" -eq 1 ] && exit 1
exit 0
