#!/bin/bash
# Builds the runtime base image node-fork:26.13.1-trixie-slim (linux/arm64)
# from the node binary in the nf-build-arm64 volume (docker/build-node.sh),
# stripped, plus npm and the headers from the stock v26.13.1 tarball.
# Usage: docker/build-runtime-image.sh [extra docker build args]
set -euo pipefail
cd "$(dirname "$0")/.."
TAG=${TAG:-node-fork:26.13.1-trixie-slim}
CTX=docker/runtime/ctx
STOCK=build/stock/node-v26.13.1-linux-arm64
rm -rf $CTX && mkdir -p $CTX
docker run --rm --platform linux/arm64 -v nf-build-arm64:/build:ro -v $PWD/$CTX:/out nf-build:arm64 \
  bash -c 'strip -o /out/node /build/node-v26.13.1/out/Release/node && /out/node -v'
cp -R $STOCK/lib/node_modules/npm $CTX/npm
cp -R $STOCK/include/node $CTX/include
rev=$(git -C build/src/node-v26.13.1 rev-parse --short HEAD)
docker build --platform linux/arm64 --label node-fork.rev=$rev -t "$TAG" "$@" docker/runtime
rm -rf $CTX
docker run --rm "$TAG" node --experimental-fork -e '
  const { fork } = require("node:fork");
  const c = fork({ gc: false });
  if (c === 0) process.exit(7);
  c.on("exit", (code) => { console.log(`fork ok (child exit ${code}), node`, process.version); process.exit(code === 7 ? 0 : 1); });'
echo "built $TAG (node-fork rev $rev)"
