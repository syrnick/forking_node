#!/bin/bash
# M3 gate runs, on the Docker host. Same CPU split as A2 (server 0-3, load
# 4-9, Postgres 10-13). Results in build/results-m3/. WHAT selects parts.
set -uo pipefail
cd "$(dirname "$0")/.."
docker update --cpuset-cpus 10-13 nf-a1-pg >/dev/null
export RESULTS_HOST=build/results-m3
mkdir -p $RESULTS_HOST
run() {
  docker run --rm --platform linux/arm64 --network nf-a1 --sysctl net.ipv4.tcp_migrate_req=${MIGRATE:-1} \
    -e NEXT_TELEMETRY_DISABLED=1 -e RESULTS=/w/build/results-m3 "$@" \
    -v $PWD:/w -v nf-build-arm64:/build -v $PWD/build/stock:/stock:ro nf-build:arm64 /w/docker/a2-run.sh 2>&1
}
# Recycle limit per app: about 10 s of one worker's traffic at A2 rates.
recycle() { case $1 in express-pg) echo 360000;; nest) echo 350000;; prisma7) echo 140000;; prisma6) echo 100000;; next) echo 85000;; esac; }
APPS=${APPS:-express-pg nest prisma7 prisma6 next}
for w in ${WHAT:-close lifecycle throughput hour}; do case $w in
close)
  # A new connection per request while workers restart every 5 s: the case
  # where reuseport resets queued connections unless they migrate.
  X="--restart-every 5 --drain-grace 1000 --sample-every 5 --collect false"
  run -e APP=express-pg -e TAG=close-mig1 -e KEEPALIVE=false -e DURATION=60 -e WARMUP=5 -e VARIANTS="manager-shared manager-reuseport" -e EXTRA="$X"
  MIGRATE=0 run -e APP=express-pg -e TAG=close-mig0 -e KEEPALIVE=false -e DURATION=60 -e WARMUP=5 -e VARIANTS="manager-reuseport" -e EXTRA="$X" ;;
lifecycle)
  # A2's last item: phased restart every 20 s plus request recycling, 60 s.
  for a in $APPS; do
    run -e APP=$a -e TAG=life-$a -e DURATION=60 -e WARMUP=5 -e VARIANTS="manager-shared manager-reuseport" \
      -e EXTRA="--restart-every 20 --recycle-requests $(recycle $a) --drain-grace 2000 --sample-every 5 --collect false"
  done ;;
throughput)
  for rep in 1 2 3; do
    for a in $APPS; do
      run -e APP=$a -e TAG=$a-r$rep -e VARIANTS="cluster-patched manager-shared manager-reuseport cluster"
    done
  done ;;
hour)
  # Gate: one hour, a phased restart every 60 s and recycling after about
  # 30 s of a worker's traffic (a replacement every few seconds).
  for acc in shared reuseport; do
    run -e APP=express-pg -e TAG=hour -e DURATION=3600 -e WARMUP=10 -e TIMEOUT=4200 -e VARIANTS="manager-$acc" \
      -e EXTRA="--restart-every 60 --recycle-requests 1000000 --drain-grace 2000 --sample-every 30 --collect false"
  done ;;
esac; done
