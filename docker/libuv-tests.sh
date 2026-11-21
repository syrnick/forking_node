#!/bin/bash
# Builds patched upstream libuv (v1.52.1 + our patches) with CMake and runs its
# full test suite. Usage: libuv-tests.sh [test-name ...] (default: all tests)
set -euo pipefail
W=${WORK:-/tmp/work}; mkdir -p $W
rsync -a --exclude .git /libuv-src/ $W/libuv/
cd $W/libuv
cmake -S . -B build -DBUILD_TESTING=ON -DCMAKE_BUILD_TYPE=Debug >/dev/null
cmake --build build -j"${JOBS:-8}" 2>&1 | grep -E "error:|warning:.*threadpool" || true
# Run from the source root: tests open fixtures by relative path.
if [ $# -gt 0 ]; then
  for t in "$@"; do ./build/uv_run_tests "$t" && echo "ok $t" || { echo "FAIL $t"; exit 1; }; done
else
  # Same runner upstream CI uses; prints TAP.
  ./build/uv_run_tests 2>&1 | tee $W/libuv-tests.tap | grep -E "^not ok|^# " || true
  echo "summary: $(grep -c '^ok' $W/libuv-tests.tap) ok, $(grep -c '^not ok' $W/libuv-tests.tap) not ok (of $(grep -cE '^(not )?ok' $W/libuv-tests.tap))"
fi
