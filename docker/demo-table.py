"""Demo warm-up tables from build/results-demo (median of rounds)."""
import glob, json, os, re, statistics as st, sys

R = sys.argv[1] if len(sys.argv) > 1 else 'build/results-demo'
V = ['cluster', 'lazy', 'preload', 'parallel', 'roll']
runs = {}
for f in glob.glob(f'{R}/*-r[0-9].json'):
    m = re.match(r'(.+)-r(\d)\.json$', os.path.basename(f))
    if m and m[1] in V:
        runs.setdefault(m[1], []).append(json.load(open(f)))
med = lambda xs: st.median(xs) if xs else None

def warm_s(d, steady):
    # First second from which every window reaches 90% of steady req/s.
    ps = d['perSecond']
    for i in range(len(ps)):
        if all(w and w['rps'] >= 0.9 * steady for w in ps[i:i + 3]):
            return i
    return None

print('### Boot and first traffic (median of rounds)\n')
print('| variant | rounds | boot s (start → all workers listening) | warm-up phases s (prepare / data / preload / replay) | serving at ≥90% of steady req/s, s from start | first 5 s p50 / p99 ms | requests served in the first 60 s from start | steady req/s | steady p50 / p99 ms | PSS MB at 5 s / end | upstream requests | errors / invalid |')
print('|---|---|---|---|---|---|---|---|---|---|---|---|')
for v in V:
    ds = runs.get(v)
    if not ds: continue
    steady = med([d['steady']['rps'] for d in ds])
    boot = med([d['bootMs'] / 1000 for d in ds])
    tl = lambda k: med([t.get(k, 0) / 1000 for d in ds for t in d['timelines'][-1:]])
    ws = [warm_s(d, d['steady']['rps']) for d in ds]
    warm = med([d['bootMs'] / 1000 + w for d, w in zip(ds, ws) if w is not None])
    # Requests completed within 60 s of start: windows start at boot.
    def first60(d):
        n, b = 0, d['bootMs'] / 1000
        for w in d['perSecond']:
            if w and b + w['s'] + 1 <= 60: n += w['rps']
        return n
    print(f"| {v} | {len(ds)} | {boot:.1f} ({', '.join(f'{d['bootMs']/1000:.1f}' for d in ds)}) "
          f"| {tl('prepareMs'):.1f} / {tl('dataMs'):.1f} / {tl('preloadMs'):.1f} / {tl('replayMs'):.1f} "
          f"| {warm:.1f} | {med([d['first5s']['p50'] for d in ds]):.0f} / {med([d['first5s']['p99'] for d in ds]):.0f} "
          f"| {med([first60(d) for d in ds]):,.0f} | {steady:,.0f} | {med([d['steady']['p50'] for d in ds]):.1f} / {med([d['steady']['p99'] for d in ds]):.1f} "
          f"| {med([d['pssEarly']['total'] for d in ds]):,.0f} / {med([d['pssEnd']['total'] for d in ds]):,.0f} "
          f"| {med([d['upstream']['served'] for d in ds]):,.0f} | {sum(d['errors'] for d in ds)} / {sum(d['invalid'] for d in ds)} |")

ds = runs.get('roll')
if ds:
    mk = lambda e: med([m['atMs'] / 1000 for d in ds for m in d.get('marks', []) if m['event'] == e])
    print(f"\n`roll`: cold workers listening at {med([d['bootMs'] / 1000 for d in ds]):.1f} s; master warm-up done at {mk('warm-done'):.1f} s; "
          f"every worker replaced by a warm one at {mk('restart-done'):.1f} s (medians, from start).")

print('\n### Per second after ready, first round (req/s, p50 ms)\n')
print('| s | ' + ' | '.join(v for v in V if v in runs) + ' |')
print('|---|' + '---|' * len([v for v in V if v in runs]))
for i in range(0, 20):
    row = []
    for v in V:
        if v not in runs: continue
        ps = sorted(runs[v], key=lambda d: d['bootMs'])[0]['perSecond']
        w = ps[i] if i < len(ps) else None
        row.append(f"{w['rps']:,} / {w['p50']:.0f}" if w else '')
    print(f'| {i} | ' + ' | '.join(row) + ' |')
