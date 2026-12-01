#!/bin/bash
# A1: one app in the given modes. Runs in the harness container on network
# nf-a1. APP (dir under apps/), MODES (default: all three), DURATION, plus
# any env the app reads (passed through by the caller).
set -uo pipefail
cd /w
STOCK=/stock/node-v26.13.1-linux-$(uname -m | sed 's/aarch64/arm64/; s/x86_64/x64/')/bin/node
FORK=/build/node-v26.13.1/out/Release/node
R=${RESULTS:-/w/build/results-a1}
mkdir -p $R
TAG=${TAG:-$APP}
for m in ${MODES:-cluster fork-naive fork-hooks}; do
  timeout 300 $STOCK apps/harness/drive.js --app apps/$APP --stock-node $STOCK --fork-node $FORK \
    --workers ${WORKERS:-4} --duration ${DURATION:-30} --concurrency ${CONCURRENCY:-32} \
    --mode $m --out $R/$TAG-$m.json > $R/$TAG-$m.log 2>&1
  echo "== $TAG $m (exit $?)"
  if [ -s $R/$TAG-$m.json ]; then python3 /w/docker/a0-summary.py $R/$TAG-$m.json; else tail -5 $R/$TAG-$m.log; fi
done
