#!/bin/bash
# A2: performance runs for one app, in the harness container on network
# nf-a1. The server is pinned to SERVER_CPUS, the load processes to
# LOAD_CPUS (Postgres is pinned outside, see docker/a2/README). Results in
# build/results-a2/<TAG>-<variant>.json.
#
#   APP=express-pg [VARIANTS="cluster shared reuseport"] [WORKERS=4]
#   [DURATION=30] [WARMUP=10] [CONCURRENCY=64] [LOADGENS=6] [KEEPALIVE=true]
#   [TAG=$APP] [EXTRA="--restart-every 60 ..."] a2-run.sh
set -uo pipefail
cd /w
STOCK=/stock/node-v26.13.1-linux-$(uname -m | sed 's/aarch64/arm64/; s/x86_64/x64/')/bin/node
FORK=/build/node-v26.13.1/out/Release/node
R=${RESULTS:-/w/build/results-a2}
mkdir -p $R
TAG=${TAG:-$APP}
SERVER_CPUS=${SERVER_CPUS:-0-3}
LOAD_CPUS=${LOAD_CPUS:-4-9}
for v in ${VARIANTS:-cluster shared reuseport}; do
  case $v in
    cluster) mode=cluster; acc=shared ;;
    # cluster on the patched binary: separates the build from the fork.
    cluster-patched) mode=cluster; acc=shared; STOCK_FOR_RUN=$FORK ;;
    shared) mode=fork-hooks; acc=shared ;;
    reuseport) mode=fork-hooks; acc=reuseport ;;
    # M3: the app under packages/fork-server.
    manager-shared) mode=manager; acc=shared ;;
    manager-reuseport) mode=manager; acc=reuseport ;;
    *) echo "bad variant $v"; exit 2 ;;
  esac
  cnode=${STOCK_FOR_RUN:-$STOCK}; unset STOCK_FOR_RUN
  out=$R/$TAG-$v
  timeout ${TIMEOUT:-600} taskset -c $LOAD_CPUS $STOCK apps/harness/drive.js --app apps/$APP \
    --stock-node $cnode --fork-node $FORK --mode $mode --accept $acc \
    --workers ${WORKERS:-4} --duration ${DURATION:-30} --warmup ${WARMUP:-10} \
    --concurrency ${CONCURRENCY:-64} --loadgens ${LOADGENS:-6} --keepalive ${KEEPALIVE:-true} \
    --server-cpus $SERVER_CPUS ${EXTRA:-} --out $out.json > $out.log 2>&1
  echo "== $TAG $v (exit $?)"
  if [ -s $out.json ]; then python3 /w/docker/a2-summary.py $out.json; else tail -5 $out.log; fi
done
