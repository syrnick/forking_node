#!/bin/bash
# M2: the node:fork tests, repeated, plus the tests the new module and flag
# touch. Runs as an unprivileged user against out/Release/node (or $SHELL_NODE).
#   REPEAT  repetitions of the fork tests (default 20)
set -euo pipefail
TREE=/build/node-v26.13.1
NODE=${SHELL_NODE:-$TREE/out/Release/node}
mkdir -p /results
chown -R 1000:1000 "$TREE" /results
as_user() { setpriv --reuid=1000 --regid=1000 --clear-groups env HOME=/tmp "$@"; }
cd "$TREE"
FORK_TESTS="parallel/test-fork-api parallel/test-fork-child parallel/test-fork-hooks parallel/test-fork-in-io-callback parallel/test-fork-listen parallel/test-fork-module
  parallel/test-fork-random parallel/test-fork-refusals parallel/test-fork-tls parallel/test-internal-fork
  parallel/test-internal-fork-refusals"
RELATED="parallel/test-module-builtin-experimental parallel/test-module-builtin-policies
  parallel/test-module-builtin parallel/test-cli-node-options-docs
  parallel/test-cli-node-cli-manpage-options parallel/test-cli-node-print-help
  parallel/test-process-config parallel/test-code-cache parallel/test-bootstrap-modules
  parallel/test-crypto-randomuuid parallel/test-crypto-random parallel/test-crypto-randomuuidv7 doctool"
echo "=== fork tests x${REPEAT:-20}"
as_user python3 tools/test.py -j 4 -p tap --mode=release --shell="$NODE" \
  --repeat="${REPEAT:-20}" $FORK_TESTS > /results/m2-fork-tests.tap 2>&1 || true
echo "$(grep -c '^ok' /results/m2-fork-tests.tap) ok, $(grep -c '^not ok' /results/m2-fork-tests.tap) not ok"
echo "=== related tests"
as_user python3 tools/test.py -j 4 -p tap --mode=release --shell="$NODE" \
  $RELATED > /results/m2-related-tests.tap 2>&1 || true
echo "$(grep -c '^ok' /results/m2-related-tests.tap) ok, $(grep -c '^not ok' /results/m2-related-tests.tap) not ok"
grep '^not ok' /results/m2-fork-tests.tap /results/m2-related-tests.tap | sort | uniq -c | head -30 || true
