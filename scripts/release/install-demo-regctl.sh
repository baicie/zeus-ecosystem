#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
curl -fsSL --retry 3 -o regctl https://github.com/regclient/regclient/releases/download/v0.12.0/regctl-linux-amd64
echo "5d29de7d03b04b50e03d7504bf57430d0d0cb434ffa126989b09960f1b0180e4  regctl" | sha256sum --check
install -Dm755 regctl "$RUNNER_TEMP/registry-bin/regctl"
echo "$RUNNER_TEMP/registry-bin" >> "$GITHUB_PATH"
