#!/bin/bash
# Options #1 and #3 on the demo (DEMO_SCOPE.md): the master's warm-up with no
# code cache, with Node's compile cache (NODE_COMPILE_CACHE, #1) and with a
# code cache created after the warm-up (codecache.js, #3). One container;
# each cache is filled by one run that isn't counted. Results in
# build/results-demo/codecache/<config>-<i>.json.
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=build/results-demo/codecache
mkdir -p $OUT
RUNS=${RUNS:-3}
VARIANT=${VARIANT:-parallel}
SECONDS_LOAD=${SECONDS_LOAD:-20}
docker run --rm --platform linux/arm64 --sysctl net.ipv4.tcp_migrate_req=1 -e NEXT_TELEMETRY_DISABLED=1 \
  -v $PWD:/w -v nf-build-arm64:/build nf-build:arm64 bash -c "
    N=/build/node-v26.13.1/out/Release/node; cd /w/apps/demo-next
    cat .next/server/chunks/ssr/*.js node_modules/next/dist/compiled/next-server/*.js > /dev/null
    HOOK=-r,/w/apps/demo-next/codecache.js
    run() { # name, then env assignments; NODE_FLAGS picks the hook
      local name=\$1; shift
      env \"\$@\" timeout 300 \$N bench.js --variant $VARIANT --seconds $SECONDS_LOAD --node-flags \"\${NODE_FLAGS:-}\" \
        --out /w/$OUT/\$name.json > /tmp/o.log 2>&1
      echo \"\$name rc \$?: \$(grep -v next.config /tmp/o.log | head -1 | cut -c1-200)\"
    }
    for i in \$(seq 1 $RUNS); do run none-\$i X=1; done
    NODE_FLAGS= run c1-fill NODE_COMPILE_CACHE=/tmp/c1
    for i in \$(seq 1 $RUNS); do run c1-\$i NODE_COMPILE_CACHE=/tmp/c1; done
    NODE_FLAGS=\$HOOK run c3-fill DEMO_CODE_CACHE=/tmp/c3 DEMO_CODE_CACHE_SAVE=1
    for i in \$(seq 1 $RUNS); do NODE_FLAGS=\$HOOK run c3-\$i DEMO_CODE_CACHE=/tmp/c3; done
    du -sh /tmp/c1 /tmp/c3
    pkill -f upstream.js; true" 2>&1
