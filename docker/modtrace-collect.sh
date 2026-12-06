#!/bin/bash
# Module-load traces for the "load, fork, load again" animation
# (tools/modtrace). Runs on the Docker host. Each scenario starts the app
# under its usual driver with the trace hook in NODE_OPTIONS and MODTRACE_DIR
# set; without MODTRACE_DIR the hook does nothing.
#
#   docker/modtrace-collect.sh            every scenario
#   SCENARIOS="express-cluster express-fork" docker/modtrace-collect.sh
#
# Raw traces: build/results-modtrace/<scenario>/raw-<stamp>/<pid>.jsonl; the
# summary for the page: build/results-modtrace/<scenario>.json. Both modes
# use the patched binary, so they differ only in how workers start.
#
# The apps run from a copy on the container's own disk (/local), not from the
# /w bind mount: module loading through the Mac's file share is 2-3x slower
# and serializes concurrent loaders, which made 4 cluster workers each take
# 3x as long as one fork master loading the same modules.
set -uo pipefail
cd "$(dirname "$0")/.."
docker/a1/infra.sh >/dev/null
OUT=build/results-modtrace
mkdir -p $OUT
ALL="express-cluster express-fork nest-cluster nest-fork next-cluster next-fork-lazy next-fork-preload"
STAMP=$(date +%s)
docker run --rm --platform linux/arm64 --network nf-a1 --sysctl net.ipv4.tcp_migrate_req=1 \
  -e NEXT_TELEMETRY_DISABLED=1 -v $PWD:/w -v nf-build-arm64:/build nf-build:arm64 bash -c "
  N=/build/node-v26.13.1/out/Release/node
  mkdir -p /local/apps
  cp -a /w/packages /w/tools /local/
  cp -a /w/apps/common /w/apps/harness /w/apps/express-pg /w/apps/nest /w/apps/demo-next /local/apps/
  cd /local
  trace() { # scenario, then the driver command
    local s=\$1; shift
    local raw=/w/$OUT/\$s/raw-$STAMP
    mkdir -p \$raw
    ( export MODTRACE_DIR=\$raw MODTRACE_MATCH='harness/(run|serve)\\.js\$' NODE_OPTIONS=--require=/local/tools/modtrace/hook.js
      \"\$@\" ) > /tmp/\$s.log 2>&1
    echo \"== \$s (exit \$?): \$(ls \$raw | wc -l) processes traced\"
    \$N tools/modtrace/summarize.js \$raw --scenario \$s --out /w/$OUT/\$s.json || tail -5 /tmp/\$s.log
  }
  drive() { # app, mode
    \$N apps/harness/drive.js --app apps/\$1 --mode \$2 --stock-node \$N --fork-node \$N \
      --workers 4 --duration 3 --concurrency 16 --out /tmp/drive-\$1-\$2.json
  }
  next() { (cd apps/demo-next && \$N bench.js --variant \$1 --workers 4 --seconds 4 --loadgens 2 --conc 16 --out /tmp/next-\$1.json); }
  for s in ${SCENARIOS:-$ALL}; do case \$s in
    express-cluster) trace \$s drive express-pg cluster ;;
    express-fork) trace \$s drive express-pg manager ;;
    nest-cluster) trace \$s drive nest cluster ;;
    nest-fork) trace \$s drive nest manager ;;
    next-cluster) trace \$s next cluster ;;
    next-fork-lazy) trace \$s next lazy ;;
    next-fork-preload) trace \$s next preload ;;
    *) echo \"unknown scenario \$s\" ;;
  esac; done
  pkill -f upstream.js; true"
