#!/usr/bin/env bash
#
# The deployment failure matrix, as a gate rather than a table.
#
# ## What changed from the previous version
#
# It printed five rows and always exited 0. A table that prints `FAILED` while
# the command succeeds is worse than no gate: CI reads the exit code, a human
# reads the table, and they disagree about whether anything is wrong.
#
# This version writes `zeus.deployment-fault-matrix/v1` with an `expected` and
# an `observed` per case, and exits non-zero if any case is not what it should
# be. The expected outcome is not always "recovered": `after-backup` injects a
# failure *before* anything was stopped, and a recovery there would mean the
# transaction did work it should not have done.
#
# ## Isolation
#
# Every run gets its own tenant, compose project, state directory, output
# directory and container prefix, derived from one run id. Cleanup matches that
# exact prefix. The previous version deleted by `zeus-stage2-$PROJECT`, where
# `PROJECT` was `zeus-mx` — a string that matched no container at all, so every
# case leaked its stack and the next one waited forever on port 8080.
#
# ## What it needs
#
# Two image sets that really differ. The script checks that by image id *and* by
# the build-info each image carries, and refuses if they are the same build
# under two tags — the specific fake this project forbids.
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

NODE="${NODE:-node}"
RUN_ID="fm$$$(date +%s)"
TENANT="fm$RUN_ID"
PROJECT="zeus-fm-$RUN_ID"
STATE="${STATE_DIR:-/tmp/zeus-fault-matrix-$RUN_ID}"
# The aggregate lands where `deploy:inventory` and `deploy:evidence` read it.
#
# It used to go to a fresh `/tmp` directory per run, so a matrix that passed was
# invisible to the inventory — which then reported `fault-matrix MISSING` on a
# tree that had just run it. The per-case logs stay in the temporary directory;
# only the document that answers "did the matrix pass" is placed.
OUT="${OUT_DIR:-/tmp/zeus-fault-matrix-out-$RUN_ID}"
REPORT_DIR="${REPORT_DIR:-$(pwd)/temp/deploy}"
mkdir -p "$REPORT_DIR"
PORTS=(8080 8081 8082 8083)

CASES=(before-up after-up after-health after-acceptance after-backup)

cleanup_containers() {
  docker ps -aq --filter "name=zeus-stage2-$TENANT" | xargs -r docker rm -f >/dev/null 2>&1
}

fail() {
  echo "REFUSED: $1" >&2
  cleanup_containers
  exit 2
}

usage() {
  cat <<'TEXT'
usage: fault-matrix.sh [--allow-missing-webkit]

Every case needs both image sets to exist locally:
  zeus-{playground,admin,ai-host,ai-workbench}:base
  zeus-{playground,admin,ai-host,ai-workbench}:next
TEXT
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then usage; exit 0; fi

for product in playground admin ai-host ai-workbench; do
  docker image inspect "zeus-$product:base" >/dev/null 2>&1 ||
    fail "zeus-$product:base is missing; tag a baseline set first"
  docker image inspect "zeus-$product:next" >/dev/null 2>&1 ||
    fail "zeus-$product:next is missing; tag a candidate set first"
done

# The two sets must not be one build under two names. Image id is the first
# check; the commit each image records is the second, because two builds of the
# same commit are also not a cross-version exercise.
for product in playground admin ai-host ai-workbench; do
  base_id=$(docker image inspect "zeus-$product:base" --format '{{.Id}}')
  next_id=$(docker image inspect "zeus-$product:next" --format '{{.Id}}')
  [ "$base_id" = "$next_id" ] &&
    fail "$product:base and $product:next are the same image ($base_id)"

  base_rev=$(docker image inspect "zeus-$product:base" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')
  next_rev=$(docker image inspect "zeus-$product:next" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')
  [ "$base_rev" = "$next_rev" ] &&
    fail "$product:base and $product:next were built from the same commit ($base_rev)"
done

for port in "${PORTS[@]}"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    fail "port $port is already in use; the matrix publishes a stack on 8080-8083"
  fi
done

mkdir -p "$OUT"

# Only this run's containers. Matched by the tenant-derived prefix, which is
# unique per run, so a parallel matrix on the same host is untouched.
cleanup() {
  cleanup_containers
}
trap cleanup EXIT

wait_for_ports() {
  for port in "${PORTS[@]}"; do
    for _ in $(seq 1 40); do
      lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 || break
      sleep 1
    done
  done
}

# One case: a healthy baseline that stays up, then an upgrade that fails at the
# chosen point. `--keep` on the baseline is what makes a previous stack exist to
# roll back to; without it the follow-up exercises the first-deployment path.
run_case() {
  local at="$1"
  local base_out="$OUT/$at-base"
  local fail_out="$OUT/$at-fail"
  # One state directory per case.
  #
  # A case that injects a failure after the switch leaves the journal at
  # ACCEPTING, and the next case's baseline is then refused with "an unfinished
  # deployment is recorded ... run deploy:recover first". Sharing one directory
  # made every case after the first failure report NOT_RUN, which the aggregate
  # read as "did not run" — true, and caused by the harness rather than by the
  # deployment.
  local state="$STATE/$at"

  cleanup_containers
  wait_for_ports
  rm -rf "$base_out" "$fail_out" "$state"

  $NODE scripts/deploy.mjs simulate --tenant "$TENANT" --project "$PROJECT" \
    --out "$base_out" --state-dir "$state" --keep \
    --playground zeus-playground:base --admin zeus-admin:base \
    --ai-host zeus-ai-host:base --ai-workbench zeus-ai-workbench:base \
    >"$OUT/$at-baseline.log" 2>&1 || return 1

  $NODE scripts/deploy.mjs simulate --tenant "$TENANT" --project "$PROJECT" \
    --out "$fail_out" --state-dir "$state" --keep --fail-at "$at" \
    --playground zeus-playground:next --admin zeus-admin:next \
    --ai-host zeus-ai-host:next --ai-workbench zeus-ai-workbench:next \
    >"$OUT/$at-injected.log" 2>&1

  # The transaction exits non-zero for every injected failure; that is expected.
  # What matters is what it left behind.
  $NODE scripts/deployment/fault-matrix-verdict.mjs \
    --case "$at" \
    --report "$fail_out/deployment-transaction.json" \
    --baseline-report "$base_out/deployment-transaction.json" \
    --tenant "$TENANT" \
    --out "$OUT/$at-verdict.json"
}

echo "run id: $RUN_ID"
echo "tenant: $TENANT"
echo "injection point   expected              observed              verdict"
echo "---------------------------------------------------------------------------"

FAILED_CASES=0
for at in "${CASES[@]}"; do
  if run_case "$at"; then
    :
  else
    FAILED_CASES=$((FAILED_CASES + 1))
  fi
  cleanup_containers
  sleep 4
done

# Write the aggregate document the report format asks for.
$NODE scripts/deployment/fault-matrix-aggregate.mjs \
  --run-id "$RUN_ID" \
  --source-commit "$(git rev-parse HEAD)" \
  --dir "$OUT" \
  --cases "${CASES[@]}" \
  --out "$REPORT_DIR/fault-matrix.json"

STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  echo "fault matrix: FAILED"
  exit 1
fi
echo "fault matrix: PASSED"
