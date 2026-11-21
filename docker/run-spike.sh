#!/bin/bash
# Runs inside the container: builds the addon against the patched Node,
# generates the synthetic app, and runs the Phase 0 spike.
set -euo pipefail
NODE_SRC=/build/node-v26.13.1
NODE_DIR=${NODE_DIR:-$NODE_SRC/out/Release}
export PATH=$NODE_DIR:$PATH
cd /spike
echo "== node $(node -v) $(node -p process.arch) v8=$(node -p process.versions.v8) uv=$(node -p process.versions.uv)"
echo "== mappings marked VmFlags 'dc' (MADV_DONTFORK) in a node process (expect 0 on the patched build)"
node -e "const t=require('fs').readFileSync('/proc/self/smaps','utf8'); console.log(t.split('\\n').filter(l=>l.startsWith('VmFlags:')&&/\\bdc\\b/.test(l)).length)"
mkdir -p addon/build
gcc -O2 -shared -fPIC -Wall -DNODE_GYP_MODULE_NAME=forkspike \
  -I$NODE_SRC/src -I$NODE_SRC/deps/uv/include \
  -o addon/build/forkspike.node addon/forkspike.c
[ -d app-big ] || node gen-app.js app-big 2000
export FLAGS="--expose-gc --allow-natives-syntax"
"$@"
