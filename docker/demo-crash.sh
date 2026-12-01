#!/bin/bash
# Demo with workers crashing at a constant rate (DEMO_SCOPE.md, crash runs):
# each request aborts its worker with probability 1/EVERY. cluster replaces a
# crashed worker with a cold one that runs the whole warm-up; parallel (the
# fork-server manager) forks the replacement from the warm master. One
# container per run. Results in build/results-demo/crash/<variant>-<every>-r<round>.json.
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=build/results-demo/crash
mkdir -p $OUT
ROUNDS=${ROUNDS:-3}
VARIANTS=${VARIANTS:-parallel cluster}
RATES=${RATES:-0 50000 10000}
SECONDS_LOAD=${SECONDS_LOAD:-120}
MAXREQ=${MAXREQ:-200}
KIND=${KIND:-abort}
# Files of KIND=throw runs are named <variant>_throw-...
SUF=$([ "$KIND" = abort ] || echo _$KIND)
for r in $(seq 1 $ROUNDS); do
  for e in $RATES; do
    for v in $VARIANTS; do
      docker run --rm --platform linux/arm64 --sysctl net.ipv4.tcp_migrate_req=1 -e NEXT_TELEMETRY_DISABLED=1 \
        -e DEMO_CRASH_EVERY=$e -e DEMO_CRASH_KIND=$KIND -e DEMO_MAX_REQ_PER_SOCKET=$MAXREQ \
        -v $PWD:/w -v nf-build-arm64:/build nf-build:arm64 bash -c "
          ulimit -c 0; N=/build/node-v26.13.1/out/Release/node; cd /w/apps/demo-next
          cat .next/server/chunks/ssr/*.js > /dev/null
          timeout 600 \$N bench.js --variant $v --seconds $SECONDS_LOAD --out /w/$OUT/$v$SUF-$e-r$r.json > /tmp/o.log 2>&1
          echo \"rc \$? $v kind=$KIND every=$e round $r: \$(grep -E '^$v:' /tmp/o.log | cut -c1-400)\"
          pkill -f upstream.js; true" 2>&1
    done
  done
done
