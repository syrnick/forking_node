#!/bin/bash
# Builds out/Release/node from the host git tree (fork-patches branch).
# /node-src: host source tree (read-only). /build: Docker volume holding the
# build tree; files are synced by content so unchanged sources don't rebuild.
set -euo pipefail
VER=v26.13.1
mkdir -p /build/node-$VER
rsync -a -c --exclude .git --exclude /out --exclude /config.gypi \
  /node-src/ /build/node-$VER/
cd /build/node-$VER
grep -q "'v8_enable_private_mapping_fork_optimization': 1" tools/v8_gypfiles/features.gypi && { echo "fork flag still on"; exit 1; }
# RECONFIGURE=1 re-runs configure (needed when cctest files are added).
[ "${RECONFIGURE:-0}" = 1 ] && rm -f config.gypi
# CLEAN=1 drops the old objects (needed when switching compilers).
[ "${CLEAN:-0}" = 1 ] && rm -rf out config.gypi
[ -f config.gypi ] || python3 configure.py ${CONFIGURE_FLAGS:-}
# The 8 GB Docker VM can't compile V8's Turboshaft files 4 at a time: keep
# going past OOM kills, then finish serially.
make -k -j"${JOBS:-4}" || make -j1
out/Release/node -p 'process.versions.node + " " + process.versions.v8 + " " + process.versions.uv + " " + process.arch'
