#!/bin/bash
# A3 runs (in the harness container on network nf-a1). Results in
# build/results-a3/<name>.json.
set -uo pipefail
cd /w/apps/jobs
N=/build/node-v26.13.1/out/Release/node
R=/w/build/results-a3
mkdir -p $R
run() {
  local name=$1; shift
  timeout 900 $N --experimental-fork --no-warnings runner.js "$@" --out $R/$name.json > /dev/null 2> $R/$name.err
  local rc=$?
  python3 - "$R/$name.json" "$name" "$rc" <<'PY'
import json, sys
f, name, rc = sys.argv[1:]
try: d = json.load(open(f))
except Exception as e: print(f"{name}: exit {rc}, no report ({e})"); sys.exit()
keys = ['jobsPerSecond', 'done', 'wrong', 'failures', 'queueLeft', 'redisAfter']
print(name, {k: d.get(k) for k in keys}, 'wall', (d.get('wallMs') or {}).get('mean'),
      'fork', (d.get('forkMs') or {}).get('mean'), 'start', (d.get('childStartMs') or {}).get('mean'),
      'reap', (d.get('exitReapMs') or {}).get('mean'), 'connect', (d.get('connectMs') or {}).get('mean'),
      'redis', d.get('redisEvents'))
PY
}
WHAT=${WHAT:-overhead throughput stall db redis isolation}
for w in $WHAT; do case $w in
overhead)
  for m in inproc fork forkN; do run overhead-$m --mode $m --jobs 300 --ms 1 --conc 1; done
  run overhead-spawn --mode spawn --jobs 40 --ms 1 --conc 1 ;;
throughput)
  for ms in 1 10 100 1000; do
    case $ms in 1) J="2000 1000 2000 60";; 10) J="1000 1000 1000 60";; 100) J="150 400 400 60";; 1000) J="15 40 40 20";; esac
    set -- $J
    run tp-inproc-$ms --mode inproc --jobs $1 --ms $ms
    run tp-fork-$ms --mode fork --jobs $2 --ms $ms --conc 4
    run tp-forkN-$ms --mode forkN --jobs $3 --ms $ms --conc 4 --n 10
    run tp-spawn-$ms --mode spawn --jobs $4 --ms $ms --conc 4
  done ;;
stall)
  for g in false true; do run stall-gc-$g --mode fork --jobs 1000 --ms 0 --conc 8 --gc $g; done ;;
db)
  for p in direct bouncer; do run db-fork-$p --mode fork --jobs 500 --ms 1 --conc 4 --kind db --pg $p; done
  run db-inproc-direct --mode inproc --jobs 500 --ms 1 --kind db --pg direct ;;
redis)
  for c in destroy leave quit; do run redis-$c --mode fork --jobs 300 --ms 1 --conc 4 --child-redis $c; done ;;
isolation)
  run isolation --mode isolation ;;
esac; done
