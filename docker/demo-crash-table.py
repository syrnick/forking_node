"""Crash-rate tables from build/results-demo/crash (median of rounds)."""
import glob, json, os, re, statistics as st, sys

R = sys.argv[1] if len(sys.argv) > 1 else 'build/results-demo/crash'
runs = {}
for f in glob.glob(f'{R}/*-r[0-9].json'):
    m = re.match(r'(\w+)-(\d+)-r(\d)\.json$', os.path.basename(f))
    if m:
        runs.setdefault((m[1], int(m[2])), []).append(json.load(open(f)))
med = lambda xs: st.median(xs) if xs else None


def served_rps(d):
    return sum(w['rps'] for w in d['perSecond'] if w) / d['seconds']


def worker_avail(d):
    # Share of worker-seconds with a listening worker over the load window.
    b, end = d['bootMs'], d['bootMs'] + d['seconds'] * 1000
    # Every exit counts (a tainted worker exits with 0 after its replacement
    # listens); live is capped at the worker count, so that overlap of a
    # replacement and the worker it replaces doesn't count twice.
    ev = sorted((e['atMs'], -1 if e['event'].endswith(':exit') else 1) for e in d['lifecycle']
                if b < e['atMs'] < end and (e['event'].endswith(':worker-ready') or e['event'].endswith(':exit')))
    live, t, area = d['workers'], b, 0
    for at, delta in ev:
        area += min(live, d['workers']) * (at - t)
        live, t = live + delta, at
    area += min(live, d['workers']) * (end - t)
    return area / (d['workers'] * (end - b))


def low_seconds(d, base):
    return sum(1 for w in d['perSecond'] if w and w['rps'] < 0.5 * base)


print('### Workers crashing at a constant rate (median of rounds)\n')
print('Load window: 120 s from the moment every worker listens; 48 keep-alive connections; each server closes a connection after 200 requests.\n')
print('| variant | crash 1 in N requests | rounds | crashes (or taints) per run | served req/s | vs no crashes | p50 / p99 ms | failed requests | replacement listening after (p50) | worker availability | seconds under 50% of no-crash req/s |')
print('|---|---|---|---|---|---|---|---|---|---|---|')
for v in ['parallel', 'parallel_throw', 'cluster', 'cluster_throw']:
    base = med([served_rps(d) for d in runs.get((v.split('_')[0], 0), [])])
    for e in sorted({k[1] for k in runs if k[0] == v}, key=lambda x: (x != 0, -x)):
        ds = runs[(v, e)]
        rps = med([served_rps(d) for d in ds])
        repl = [d['replacementReadyMs']['p50'] for d in ds if d.get('replacementReadyMs')]
        print(f"| {v} | {'never' if e == 0 else f'{e:,}'} | {len(ds)} | {med([d['crashes'] + d.get('taints', 0) for d in ds]):.0f} ({', '.join(str(d['crashes'] + d.get('taints', 0)) for d in ds)}) "
              f"| {rps:,.0f} | {(rps / base - 1) * 100:+.0f}% | {med([d['total']['p50'] for d in ds]):.1f} / {med([d['total']['p99'] for d in ds]):.0f} "
              f"| {med([d['errors'] for d in ds]):,.0f} | {f'{med(repl) / 1000:.2f} s' if repl else '-'} "
              f"| {med([worker_avail(d) for d in ds]) * 100:.1f}% | {med([low_seconds(d, base) for d in ds]):.0f} |")

print('\n### req/s per 5 s, first round, crash 1 in 10,000\n')
for v in ['parallel', 'parallel_throw', 'cluster']:
    ds = sorted(runs.get((v, 10000), []), key=lambda d: d['bootMs'])
    if not ds: continue
    ps = ds[0]['perSecond']
    print(f"- {v}: " + ' '.join(f"{round(sum(w['rps'] for w in ps[i:i + 5] if w) / 5):,}" for i in range(0, len(ps), 5)))
