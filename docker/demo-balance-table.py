"""Handoff and balancing table from build/results-demo/balance (median of rounds)."""
import glob, json, os, re, statistics as st, sys

R = sys.argv[1] if len(sys.argv) > 1 else 'build/results-demo/balance'
runs = {}
for f in sorted(glob.glob(f'{R}/*-r[0-9].json')):
    m = re.match(r'(.+)-r(\d)\.json$', os.path.basename(f))
    runs.setdefault(m[1], []).append(json.load(open(f)))
med = lambda xs: st.median(xs) if xs else None
served = lambda d: sum(w['rps'] for w in d['perSecond'] if w) / d['seconds']


def cpu_and_spread(d):
    # From 15 s on: CPU of the server tree (% of the 4 cores), and the spread
    # of connections over workers (max - min) per sample.
    S, master = d['procSamples'], str(d['timelines'][0]['pid'])
    cpu, spread = [], []
    for a, b in zip(S, S[1:]):
        if b['t'] < 15: continue
        cpu.append(sum(p['cpuTicks'] - a['procs'][k]['cpuTicks'] for k, p in b['procs'].items() if k in a['procs']))
        c = [p['conns'] for k, p in b['procs'].items() if k != master and p['conns'] > 0]
        if len(c) >= 2: spread.append(max(c) - min(c))
    return st.mean(cpu) / 4, st.mean(spread) if spread else 0


order = ['nofault-keepalive', 'nofault-handoff-move', 'keepalive', 'maxreq200', 'shared', 'handoff', 'shed', 'move',
         'handoff-move', 'abort-move']
base = med([served(d) for d in runs.get('nofault-keepalive', [])])
print('| config | rounds | served req/s | vs no faults, keep-alive | p50 / p99 ms | failed | taints (crashes) | CPU used | connection spread (max − min per worker) | connections moved / dropped | balance requests |')
print('|---|---|---|---|---|---|---|---|---|---|---|')
for name in order + sorted(set(runs) - set(order)):
    ds = runs.get(name)
    if not ds: continue
    rps = med([served(d) for d in ds])
    cs = [cpu_and_spread(d) for d in ds]
    ho = [d.get('handoffs') or {} for d in ds]
    print(f"| {name} | {len(ds)} | {rps:,.0f} | {(rps / base - 1) * 100:+.0f}% "
          f"| {med([d['total']['p50'] for d in ds]):.1f} / {med([d['total']['p99'] for d in ds]):.0f} "
          f"| {med([d['errors'] for d in ds]):,.0f} | {med([d.get('taints', 0) for d in ds]):.0f} ({med([d['crashes'] for d in ds]):.0f}) "
          f"| {med([c[0] for c in cs]):.0f}% | {med([c[1] for c in cs]):.1f} "
          f"| {med([h.get('moved', 0) for h in ho]):,.0f} / {med([h.get('dropped', 0) for h in ho]):,.0f} "
          f"| {med([d.get('balanceEvents', 0) for d in ds]):,.0f} |")
