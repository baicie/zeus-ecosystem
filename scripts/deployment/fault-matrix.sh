#!/usr/bin/env bash
#
# Runs the deployment failure matrix against real containers.
#
# ## Why a script and not five manual runs
#
# Each case needs the same three steps — a healthy baseline, an upgrade that
# fails at a chosen point, and a rollback judged from the transaction report
# rather than from an exit code. Done by hand, the temptation after a red run
# is to run it again until it is green, which is the opposite of what a fault
# matrix is for. This runs all five the same way and prints the five outcomes.
#
# ## What it needs
#
# Two image sets that actually differ, tagged `base` and `next` for each of the
# four products. The images must carry `zeus.build-info/v1`, because the
# transaction verifies the served build-info on rollback.
#
# ## What it does not do
#
# It never touches a deployment it did not create: every container it starts is
# under the `zeus-stage2-mx` prefix, on the loopback ports the local layout
# names, and it refuses to start if something else already holds those ports.
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

STAMP="$$"
STATE="${STATE_DIR:-/tmp/zeus-fault-matrix-$STAMP}"
OUT="${OUT_DIR:-/tmp/zeus-fault-matrix-out-$STAMP}"
# The layout names containers `zeus-stage2-<tenant>-<service>`; `PROJECT` is the
# compose project and is a different string. Conflating them produced a cleanup
# filter (`zeus-stage2-zeus-mx`) that matched nothing, so every case left its
# stack running and the next case waited forever for port 8080.
PROJECT="zeus-mx"
TENANT="mx"

fail() {
  echo "REFUSED: $1" >&2
  exit 1
}

for product in playground admin ai-host ai-workbench; do
  docker image inspect "zeus-$product:base" >/dev/null 2>&1 ||
    fail "zeus-$product:base is missing; tag a baseline set first"
  docker image inspect "zeus-$product:next" >/dev/null 2>&1 ||
    fail "zeus-$product:next is missing; tag a candidate set first"
done

# A port already held means this run would either fail confusingly or, worse,
# adopt somebody else's container. Both are worse than refusing.
for port in 8080 8081 8082 8083; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    fail "port $port is already in use; the matrix publishes a stack on 8080-8083"
  fi
done

mkdir -p "$OUT"

cleanup() {
  docker rm -f $(docker ps -aq --filter "name=zeus-stage2-$TENANT") >/dev/null 2>&1
}
trap cleanup EXIT

# One case: a healthy baseline that stays up, then an upgrade that fails.
#
# `--keep` on the baseline matters. Without it the transaction tears the stack
# down on success, the follow-up deployment has no previous containers to
# capture, and the case exercises the first-deployment path instead — which is
# a different code path and reports `FAILED` with no rollback.
run_case() {
  local at="$1"
  local base_out="$OUT/$at-base"
  local fail_out="$OUT/$at-fail"

  cleanup
  for port in 8080 8081 8082 8083; do
    for _ in $(seq 1 30); do
      lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 || break
      sleep 1
    done
  done
  rm -rf "$base_out" "$fail_out"

  node scripts/deploy.mjs simulate --tenant "$TENANT" --project "$PROJECT" \
    --out "$base_out" --state-dir "$STATE" --keep \
    --playground zeus-playground:base --admin zeus-admin:base \
    --ai-host zeus-ai-host:base --ai-workbench zeus-ai-workbench:base \
    >/dev/null 2>&1 || return 1

  node scripts/deploy.mjs simulate --tenant "$TENANT" --project "$PROJECT" \
    --out "$fail_out" --state-dir "$STATE" --keep --fail-at "$at" \
    --playground zeus-playground:next --admin zeus-admin:next \
    --ai-host zeus-ai-host:next --ai-workbench zeus-ai-workbench:next \
    >/dev/null 2>&1

  node -e '
    const r = require(process.argv[1])
    const rb = r.rollback || {}
    const restored = (rb.restoredContainers || []).length
    /*
     * One line per case: the transaction status, how many containers came
     * back, and whether the stack answered afterwards. A `ROLLED_BACK` with
     * `health=FAIL` is a rollback that did not restore service, and it must
     * not read the same as one that did.
     */
    console.log(
      [
        process.argv[2].padEnd(17),
        String(r.status).padEnd(15),
        "restored=" + restored,
        "health=" + (rb.health || "-"),
        "manual=" + (rb.requiresManualIntervention === undefined ? "-" : rb.requiresManualIntervention),
        "failure=" + String(r.failure || "").slice(0, 40),
      ].join(" "),
    )
  ' "$fail_out/deployment-transaction.json" "$at"
}

echo "injection point      status          containers            failure"
echo "---------------------------------------------------------------------------"
for at in before-up after-up after-health after-acceptance after-backup; do
  run_case "$at"
  cleanup
  sleep 4
done
