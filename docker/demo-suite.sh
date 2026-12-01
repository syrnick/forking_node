#!/bin/bash
# Demo warm-up runs (DEMO_SCOPE.md), on the Docker host. One container per
# run: upstream on CPUs 10-13, server on 0-3, load on 4-9. Results in
# build/results-demo/<variant>-r<round>.json.
set -uo pipefail
cd "$(dirname "$0")/.."
mkdir -p build/results-demo
ROUNDS=${ROUNDS:-3}
VARIANTS=${VARIANTS:-lazy preload parallel cluster}
SECONDS_LOAD=${SECONDS_LOAD:-40}
for r in $(seq 1 $ROUNDS); do
  for v in $VARIANTS; do
    docker run --rm --platform linux/arm64 --sysctl net.ipv4.tcp_migrate_req=1 -e NEXT_TELEMETRY_DISABLED=1 \
      -v $PWD:/w -v nf-build-arm64:/build nf-build:arm64 bash -c "
        N=/build/node-v26.13.1/out/Release/node; cd /w/apps/demo-next
        cat .next/server/chunks/ssr/*.js > /dev/null
        timeout 400 \$N bench.js --variant $v --seconds $SECONDS_LOAD --out /w/build/results-demo/$v-r$r.json > /tmp/o.log 2>&1
        echo \"rc \$? round $r\"; grep -v next.config /tmp/o.log | cut -c1-300
        pkill -f upstream.js; true" 2>&1
  done
done
