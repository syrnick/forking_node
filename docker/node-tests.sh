#!/bin/bash
# Runs Node's test suites against the patched build and against the official
# v26.13.1 binary (same test tree), as an unprivileged user, and writes TAP
# files to /results. "Pass" for M1 = nothing fails on the patched build that
# passes on stock.
#   SUITES   test.py suites run on both (default below)
#   JOBS     test parallelism (default 8)
set -euo pipefail
VER=v26.13.1
TREE=/build/node-$VER
STOCK=/stock/node-$VER-linux-$(uname -m | sed 's/aarch64/arm64/; s/x86_64/x64/')/bin/node
SUITES=${SUITES:-"default pummel addons js-native-api node-api"}
JOBS=${JOBS:-8}
mkdir -p /results
chown -R 1000:1000 "$TREE" /results
as_user() { setpriv --reuid=1000 --regid=1000 --clear-groups env HOME=/tmp "$@"; }
cd "$TREE"
as_user make -s build-addons build-js-native-api-tests build-node-api-tests >/results/build-addons.log 2>&1
for which in patched stock; do
  shell=$TREE/out/Release/node; [ $which = stock ] && shell=$STOCK
  echo "=== $which: $($shell -v) $shell"
  as_user python3 tools/test.py -j "$JOBS" -p tap --logfile /results/node-tests-$which.tap \
    --mode=release --flaky-tests=run --shell="$shell" $SUITES > /results/node-tests-$which.out 2>&1 || true
  echo "$(grep -c '^ok' /results/node-tests-$which.tap) ok, $(grep -c '^not ok' /results/node-tests-$which.tap) not ok"
done
if [ "${SKIP_PATCHED_ONLY:-0}" != 1 ]; then
  echo "=== patched only: cctest"
  as_user out/Release/cctest --gtest_brief=1 > /results/cctest.out 2>&1 && echo "cctest ok" || echo "cctest FAILED"
  tail -3 /results/cctest.out
fi
