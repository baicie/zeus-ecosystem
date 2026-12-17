#!/usr/bin/env bash
# Executed over SSH. Only copy content-addressed blobs, never tags or manifests.
set -euo pipefail
umask 077
client="$HOME/.zeus/deploy-state/demo/tools/regctl-v0.12.0"
echo "5d29de7d03b04b50e03d7504bf57430d0d0cb434ffa126989b09960f1b0180e4  $client" | sha256sum --check --status
cache=$(mktemp -d)
trap 'rm -rf "$cache"' EXIT

for request in "$@"; do
  product=${request%/*}
  hash=${request##*/}
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || exit 1
  case "$product" in
    admin) source=node ;;
    ai-workbench|playground) source=nginx ;;
    *) exit 1 ;;
  esac
  repo="ccr.ccs.tencentyun.com/zeus123/$product"
  if "$client" blob head "$repo" "sha256:$hash" >/dev/null 2>&1; then
    echo "present $request"
    continue
  fi
  # Both nginx applications can use one verified download. Keep signed
  # redirects and registry errors out of the workflow's output.
  if [[ ! -f "$cache/$hash" ]]; then
    curl -fsSL --proto '=https' --connect-timeout 5 --max-time 25 --retry 1 \
      "https://mirror.ccs.tencentyun.com/v2/library/$source/blobs/sha256:$hash" \
      -o "$cache/download" 2>/dev/null || continue
    echo "$hash  $cache/download" | sha256sum --check --status || continue
    mv "$cache/download" "$cache/$hash"
  fi
  if "$client" blob put "$repo" --digest "sha256:$hash" < "$cache/$hash" >/dev/null 2>&1; then
    echo "copied $request"
  fi
done
