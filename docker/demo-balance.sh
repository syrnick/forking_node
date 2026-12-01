#!/bin/bash
# Connection handoff and balancing on the demo (DEMO_SCOPE.md): parallel
# variant, workers tainted (or crashing) at a constant rate. One container per
# run. Results in build/results-demo/balance/<config>-r<round>.json.
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=build/results-demo/balance
mkdir -p $OUT
ROUNDS=${ROUNDS:-2}
SECONDS_LOAD=${SECONDS_LOAD:-120}
# name | DEMO_CRASH_EVERY | DEMO_CRASH_KIND | DEMO_MAX_REQ_PER_SOCKET | accept | server args
CONFIGS=${CONFIGS:-"
keepalive|10000|throw|0|reuseport|
maxreq200|10000|throw|200|reuseport|
shared|10000|throw|0|shared|
handoff|10000|throw|0|reuseport|--handoff
shed|10000|throw|0|reuseport|--balance-ms,500,--balance-mode,shed
move|10000|throw|0|reuseport|--balance-ms,500,--balance-mode,move
handoff-move|10000|throw|0|reuseport|--handoff,--balance-ms,500,--balance-mode,move
nofault-keepalive|0|throw|0|reuseport|
nofault-handoff-move|0|throw|0|reuseport|--handoff,--balance-ms,500,--balance-mode,move
abort-move|10000|abort|0|reuseport|--balance-ms,500,--balance-mode,move
"}
for r in $(seq 1 $ROUNDS); do
  echo "$CONFIGS" | while IFS='|' read -r name every kind maxreq accept sargs; do
    [ -z "$name" ] && continue
    docker run --rm --platform linux/arm64 --sysctl net.ipv4.tcp_migrate_req=1 -e NEXT_TELEMETRY_DISABLED=1 \
      -e DEMO_CRASH_EVERY=$every -e DEMO_CRASH_KIND=$kind -e DEMO_MAX_REQ_PER_SOCKET=$([ "$maxreq" = 0 ] || echo $maxreq) \
      -v $PWD:/w -v nf-build-arm64:/build nf-build:arm64 bash -c "
        ulimit -c 0; N=/build/node-v26.13.1/out/Release/node; cd /w/apps/demo-next
        cat .next/server/chunks/ssr/*.js > /dev/null
        timeout 600 \$N bench.js --variant parallel --seconds $SECONDS_LOAD --sample 1 --accept $accept \
          --server-args '$sargs' --out /w/$OUT/$name-r$r.json > /tmp/o.log 2>&1
        echo \"rc \$? $name round $r: \$(grep -E '^parallel:' /tmp/o.log | cut -c1-330)\"
        pkill -f upstream.js; true" < /dev/null 2>&1
  done
done
