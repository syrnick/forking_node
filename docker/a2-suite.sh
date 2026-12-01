#!/bin/bash
# A2 suite, run on the Docker host: every app, three variants, REPEATS
# rounds (variants interleaved within a round), then the extra runs.
# Postgres is pinned to CPUs 10-13 first; the server gets 0-3, the load 4-9.
set -uo pipefail
cd "$(dirname "$0")/.."
docker update --cpuset-cpus 10-13 nf-a1-pg >/dev/null
run() {
  docker run --rm --platform linux/arm64 --network nf-a1 --sysctl net.ipv4.tcp_migrate_req=${MIGRATE:-1} \
    -e NEXT_TELEMETRY_DISABLED=1 "$@" \
    -v $PWD:/w -v nf-build-arm64:/build -v $PWD/build/stock:/stock:ro nf-build:arm64 /w/docker/a2-run.sh 2>&1
}
WHAT=${WHAT:-main short scale}
for w in $WHAT; do case $w in
main)
  for rep in $(seq 1 ${REPEATS:-3}); do
    for a in ${APPS:-express-pg nest prisma7 prisma6 next}; do
      run -e APP=$a -e TAG=$a-r$rep
    done
  done ;;
short)
  # A new connection per request: accept distribution without keep-alive.
  for a in express-pg nest; do run -e APP=$a -e TAG=$a-short -e KEEPALIVE=false; done ;;
conn)
  # Connections per worker against requests per worker (shared socket).
  for rep in 1 2; do
    for a in express-pg nest; do run -e APP=$a -e TAG=$a-conn$rep; done
  done ;;
short2)
  # Reruns of the two short runs that failed on a port clash.
  run -e APP=express-pg -e TAG=express-pg-short -e KEEPALIVE=false -e VARIANTS=reuseport
  run -e APP=nest -e TAG=nest-short -e KEEPALIVE=false -e VARIANTS=shared ;;
build)
  # The official stock binary against the patched build, both in cluster
  # mode, next to the fork variants (fault counts included).
  for rep in 1 2; do
    for a in express-pg nest prisma7; do run -e APP=$a -e TAG=$a-b$rep -e VARIANTS="cluster cluster-patched reuseport shared"; done
  done ;;
short4)
  for a in express-pg nest; do run -e APP=$a -e TAG=$a-short4 -e KEEPALIVE=false -e VARIANTS="cluster cluster-patched shared reuseport"; done ;;
scale)
  # Memory against worker count (light load: 2 load processes, 10 s).
  for n in 1 2 4 8; do
    run -e APP=nest -e TAG=nest-w$n -e WORKERS=$n -e VARIANTS="cluster shared" -e DURATION=10 -e WARMUP=5 -e LOADGENS=2 -e CONCURRENCY=16
  done ;;
esac; done
