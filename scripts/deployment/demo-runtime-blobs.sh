#!/usr/bin/env bash
# Executed over SSH. Only copy content-addressed blobs, never tags or manifests.
set -euo pipefail
umask 077
client="$HOME/.zeus/deploy-state/demo/tools/regctl-v0.12.0"
echo "5d29de7d03b04b50e03d7504bf57430d0d0cb434ffa126989b09960f1b0180e4  $client" | sha256sum --check --status
cache=$(mktemp -d)
trap 'rm -rf "$cache"' EXIT
mode=$1
shift
[[ "$mode" == auto || "$mode" == refresh ]] || exit 1

sync_layers() {
  local source=$1 request product hash repo
  shift
  local -A available=()
  for request in "$@"; do
    product=${request%/*}
    hash=${request##*/}
    [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || exit 1
    case "$product" in
      admin) [[ "$source" == node ]] || continue ;;
      ai-workbench|playground) [[ "$source" == nginx ]] || continue ;;
      *) exit 1 ;;
    esac
    repo="ccr.ccs.tencentyun.com/zeus123/$product"
    # The two nginx repos can share blobs inside TCR. If the registry
    # refuses a cross-repository mount, upload the verified file instead.
    if [[ -n "${available[$hash]:-}" ]] &&
      timeout 8 "$client" blob copy "${available[$hash]}" "$repo" "sha256:$hash" >/dev/null 2>&1; then
      echo "shared $request"
      continue
    fi
    if [[ "$mode" == auto ]] && "$client" blob head "$repo" "sha256:$hash" >/dev/null 2>&1; then
      available[$hash]=$repo
      echo "present $request"
      continue
    fi
    # Keep signed redirects and registry errors out of the workflow's output.
    if [[ ! -f "$cache/$source-$hash" ]]; then
      curl -fsSL --proto '=https' --connect-timeout 5 --max-time 25 --retry 1 \
        "https://mirror.ccs.tencentyun.com/v2/library/$source/blobs/sha256:$hash" \
        -o "$cache/$source" 2>/dev/null || continue
      echo "$hash  $cache/$source" | sha256sum --check --status || continue
      mv "$cache/$source" "$cache/$source-$hash"
    fi
    if "$client" blob put "$repo" --digest "sha256:$hash" < "$cache/$source-$hash" >/dev/null 2>&1; then
      available[$hash]=$repo
      echo "copied $request"
    fi
  done
}

sync_layers node "$@" &
node_pid=$!
sync_layers nginx "$@"
wait "$node_pid"
