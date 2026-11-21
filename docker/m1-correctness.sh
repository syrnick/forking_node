#!/bin/bash
# M1 correctness runs on the safe fork path (forkForTesting). Same harness
# and workload as the Phase 0 suite. Called via run-spike.sh.
cd /spike
F="$FLAGS --expose-internals --disable-sigusr1 --no-warnings"
run() { echo "=== $*"; timeout 3600 node "$@" 2>&1 | grep -v '^wrote' ; }
run $F master.js correctness --fork-impl safe --children 20 --gcs 1000 --exit hard --tag m1
run $F master.js correctness --fork-impl safe --children 10 --gcs 1000 --exit process.exit --tag m1
run $F master.js correctness --fork-impl safe --children 10 --gcs 1000 --exit natural --tag m1
# Short storm: 200 fork/serve/exit cycles on the start-time path (the
# 10,000-cycle storm is the M2 gate).
run $F master.js starttime --fork-impl safe --app big --runs 200 --tag m1-storm | grep -E '"(n|median|p90|max)"|forkFailures|refusals|attempts' | head -20
