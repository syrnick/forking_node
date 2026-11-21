#!/bin/bash
# M2 harness runs through node:fork (called via run-spike.sh).
#   WHAT: pause | correctness | storm   (default: pause correctness)
#   RUNS: storm length (default 10000)
#   TAG:  result file prefix (default m2)
cd /spike
F="$FLAGS --experimental-fork --expose-internals --no-warnings"
run() { echo "=== $*"; timeout 36000 node "$@" 2>&1 | grep -v '^wrote' ; }
for w in ${WHAT:-pause correctness}; do case $w in
pause)
  for gc in true false; do
    run $F master.js starttime --fork-impl api --fork-gc $gc --app big --runs 100 --tag ${TAG:-m2}-gc-$gc \
      | grep -A40 '"forkToFirstResponseMs"' | grep -E '"(median|p90|max)"|forkPauseMs|prepare|platformStop|poolStop|checks|"fork"|restart|total|forkFailures' | head -40
  done ;;
correctness)
  run $F master.js correctness --fork-impl api --children 10 --gcs 1000 --exit hard --tag ${TAG:-m2}
  run $F master.js correctness --fork-impl api --children 5 --gcs 1000 --exit process.exit --tag ${TAG:-m2} ;;
storm)
  for gc in ${STORM_GC:-true false}; do
    run $F master.js storm --fork-impl api --fork-gc $gc --runs ${RUNS:-10000} --parallel ${PARALLEL:-4} --storm-deadline ${STORM_DEADLINE:-10000} --tag ${TAG:-m2}-gc-$gc \
      | grep -vE '^\s' | tail -5
    ls /spike/results/${TAG:-m2}-gc-$gc-storm-big-*.json
  done ;;
esac; done
