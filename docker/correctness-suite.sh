#!/bin/bash
# Phase 0 correctness runs (called via run-spike.sh). Each line logs per-child results.
cd /spike
run() { echo "=== $*"; timeout 3600 node "$@" 2>&1 | grep -v '^wrote' ; }
run $FLAGS master.js correctness --children 20 --gcs 1000 --exit hard
run $FLAGS master.js correctness --children 10 --gcs 1000 --exit process.exit
run $FLAGS master.js correctness --children 10 --gcs 1000 --exit natural
# Diagnostic: V8 posts no work to platform worker threads at all.
run $FLAGS --single-threaded master.js correctness --children 10 --gcs 1000 --exit natural --tag single-threaded
