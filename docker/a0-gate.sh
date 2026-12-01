#!/bin/bash
# A0 gate runs: apps/bare in all three modes, then a worker kill.
#   /w: project root; /build: patched build volume; /stock: official binaries
set -euo pipefail
cd /w
STOCK=/stock/node-v26.13.1-linux-$(uname -m | sed 's/aarch64/arm64/; s/x86_64/x64/')/bin/node
FORK=/build/node-v26.13.1/out/Release/node
R=${RESULTS:-/w/build/results-a0}
mkdir -p $R
D="$STOCK apps/harness/drive.js --app apps/bare --stock-node $STOCK --fork-node $FORK --workers 4 --duration ${DURATION:-30} --concurrency 32"
for m in cluster fork-naive fork-hooks; do
  $D --mode $m --out $R/bare-$m.json > /dev/null
  echo "== $m"; python3 /w/docker/a0-summary.py $R/bare-$m.json
done
$D --mode fork-hooks --kill-one-at 10 --out $R/bare-fork-hooks-kill.json > /dev/null
echo "== fork-hooks, one worker SIGKILLed at 10 s"; python3 /w/docker/a0-summary.py $R/bare-fork-hooks-kill.json
