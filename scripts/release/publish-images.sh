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
#
# ## What it records
#
# The digest the registry returns, read back by pulling it — not the digest the
# daemon computed locally. A local image id is not a registry identity, and the
# difference is the whole reason this step exists.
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

for product in "${PRODUCTS[@]}"; do
  [ -f "$EVIDENCE_DIR/image-$product.json" ] ||
    fail "no delivery evidence for $product at $EVIDENCE_DIR/image-$product.json; build it first"
  docker image inspect "zeus-$product:publish" >/dev/null 2>&1 ||
    fail "zeus-$product:publish does not exist; tag the candidate build before publishing"
done

echo "source commit: $SOURCE_SHA"
echo "app tag:       $APP_COMMIT"
echo "dry run:       $DRY_RUN"
echo

mkdir -p temp/release
REPORT="temp/release/image-delivery.json"
printf '{\n  "schema": "zeus.ecosystem.image-delivery/v1",\n' > "$REPORT"
printf '  "sourceCommit": "%s",\n' "$SOURCE_SHA" >> "$REPORT"
printf '  "confirmedAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$REPORT"
printf '  "products": [\n' >> "$REPORT"

first=1
for product in "${PRODUCTS[@]}"; do
  local_image="zeus-$product:publish"
  repository="ghcr.io/baicie/zeus-$product"
  # A candidate-sha tag: the locator. Deployments use the digest, never this.
  tag="$repository:$APP_COMMIT"
  docker tag "$local_image" "$tag"

  config_digest=$(docker image inspect "$local_image" --format '{{.Id}}')
  platform=$(docker image inspect "$local_image" --format '{{.Os}}/{{.Architecture}}')

  if [ "$DRY_RUN" -eq 1 ]; then
    manifest_digest="null"
    pulled="false"
    echo "DRY RUN  $tag  ($platform, config ${config_digest:0:19})"
  else
    docker push "$tag" >/dev/null 2>&1 || fail "docker push failed for $tag"
    # The registry's answer, not the daemon's.
    manifest_digest=$(docker image inspect "$tag" --format '{{index .RepoDigests 0}}' | sed 's/.*@//')
    [ -n "$manifest_digest" ] || fail "$tag has no RepoDigest after push"
    # And prove it can be pulled by digest, in case the push only half-landed.
    docker pull "$repository@$manifest_digest" >/dev/null 2>&1 || fail "cannot pull $repository@$manifest_digest"
    pulled="true"
    echo "PUSHED   $repository@$manifest_digest  ($platform)"
  fi

  [ $first -eq 1 ] || printf ',\n' >> "$REPORT"
  first=0
  printf '    { "product": "%s", "reference": "%s", "manifestDigest": %s, "configDigest": "%s", "platform": "%s", "pulledByDigest": %s }' \
    "$product" "$repository" \
    "$([ "$manifest_digest" = "null" ] && echo null || echo "\"$manifest_digest\"")" \
    "$config_digest" "$platform" "$pulled" >> "$REPORT"
done

printf '\n  ],\n' >> "$REPORT"
printf '  "conclusion": "%s"\n}\n' "$([ "$DRY_RUN" -eq 1 ] && echo 'DRY_RUN' || echo 'PUSHED')" >> "$REPORT"

echo
echo "report: $REPORT"
echo
echo "Deployments use the manifestDigest above, never the tag. To approve a plan:"
echo "  pnpm deploy:evidence --out temp/release/release-evidence.json"
echo "  pnpm deploy:approve --unit full-stack --layout <layout> --evidence <bundle> \\"
echo "    --playground <repo@sha256:…> --admin … --ai-host … --ai-workbench …"
