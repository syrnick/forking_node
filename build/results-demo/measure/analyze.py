import json, sys, statistics as st
from collections import defaultdict
def load(n): return json.load(open(f'build/results-demo/measure/{n}.json'))
def per_worker(d):
    # pid -> list of (t, dminflt, dcpu, conns) from consecutive samples
    S = d['procSamples']; out = defaultdict(list); first = {}
    for a, b in zip(S, S[1:]):
        for pid, pb in b['procs'].items():
            pa = a['procs'].get(pid)
            if not pa: continue
            first.setdefault(pid, a['t'])
            out[pid].append((b['t'], pb['minflt'] - pa['minflt'], pb['cpuTicks'] - pa['cpuTicks'], pb['conns']))
    return out, first
for name in sys.argv[1:]:
    d = load(name); out, first = per_worker(d)
    print(f'== {name}: per process, mean per s over its life: minor faults, CPU %, conns; req/s and mean latency from load')
    ps = d['perSecond']
    for pid, rows in sorted(out.items(), key=lambda x: first[x[0]]):
        if not rows: continue
        reqs = [w['pids'].get(pid, 0) for w in ps if w and w.get('pids')]
        lat = [w['meanMsByPid'][pid] for w in ps if w and w.get('meanMsByPid') and pid in w['meanMsByPid']]
        f = [r[1] for r in rows]; c = [r[2] for r in rows]; n = [r[3] for r in rows]
        if max(n) == 0 and sum(f) < 1000: continue
        print(f"{pid:>5} from {first[pid]:5.1f}s life {len(rows):3d}s  faults/s {st.mean(f):8.0f} (first 3 s {st.mean(f[:3]):8.0f})  cpu {st.mean(c):4.0f}%  conns {st.mean(n):4.1f}  req/s {sum(reqs)/max(1,len(rows)):5.0f}  mean ms {st.mean(lat) if lat else 0:5.1f} (first 3 s {st.mean(lat[:3]) if lat else 0:5.1f})")
