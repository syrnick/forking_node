"""A2 tables from build/results-a2/*.json: medians over rounds per app and variant."""
import glob, json, os, re, statistics as st, sys

R = sys.argv[1] if len(sys.argv) > 1 else 'build/results-a2'
runs = {}
for f in sorted(glob.glob(f'{R}/*-r[0-9]-*.json')):
    m = re.match(r'(.+)-r(\d)-(cluster|shared|reuseport)\.json$', os.path.basename(f))
    if not m:
        continue
    d = json.load(open(f))
    runs.setdefault((m[1], m[3]), []).append(d)

med = lambda xs: st.median(xs) if xs else None
def share(d):
    pw = sorted(d['load']['perWorker'].values(), reverse=True)
    t = sum(pw) or 1
    return [100 * x / t for x in pw]

apps = sorted({a for a, _ in runs}, key=lambda a: ['express-pg', 'nest', 'prisma7', 'prisma6', 'next'].index(a) if a in ['express-pg', 'nest', 'prisma7', 'prisma6', 'next'] else 99)
V = ['cluster', 'shared', 'reuseport']

print('### Throughput, latency, CPU (median of rounds)\n')
print('| app | variant | rounds | req/s (each round) | vs cluster | p50 / p99 ms | server CPU cores | CPU us/req | errors / invalid |')
print('|---|---|---|---|---|---|---|---|---|')
for a in apps:
    base = med([d['load']['rps'] for d in runs.get((a, 'cluster'), [])])
    for v in V:
        ds = runs.get((a, v), [])
        if not ds: continue
        rps = [d['load']['rps'] for d in ds]
        rel = f"{100 * (med(rps) / base - 1):+.1f}%" if base and v != 'cluster' else ''
        p50 = med([d['load']['latencyMs']['p50'] for d in ds]); p99 = med([d['load']['latencyMs']['p99'] for d in ds])
        cores = med([d['serverCpu']['cores'] for d in ds]); us = med([d['serverCpu']['usPerRequest'] for d in ds])
        err = sum(d['load']['errors'] for d in ds); inv = sum(d['load']['invalid'] for d in ds)
        print(f"| {a} | {v} | {len(ds)} | {med(rps)/1000:.1f}k ({', '.join(f'{x/1000:.1f}' for x in rps)}) | {rel} | {p50:.2f} / {p99:.2f} | {cores:.2f} | {us:.0f} | {err} / {inv} |")

print('\n### Accept distribution (share of requests per worker, busiest first; each round)\n')
print('| app | variant | rounds |')
print('|---|---|---|')
for a in apps:
    for v in V:
        ds = runs.get((a, v), [])
        if not ds: continue
        print(f"| {a} | {v} | {'; '.join('/'.join(f'{x:.0f}' for x in share(d)) for d in ds)} |")

print('\n### Worker start and memory (median of rounds; MB)\n')
print('| app | variant | worker start ms (min-max) | idle: worker PSS mean (private) | idle: total PSS | loaded: worker PSS mean (private) | loaded: total PSS | master PSS idle / loaded |')
print('|---|---|---|---|---|---|---|---|')
for a in apps:
    for v in V:
        ds = runs.get((a, v), [])
        if not ds: continue
        st_ = [w['forkToListeningMs'] for d in ds for w in d['ready']['workers']]
        g = lambda k, f: med([d['memory'][k][f] for d in ds])
        mi = med([d['memory']['idle']['procs']['master']['pssMB'] for d in ds]); ml = med([d['memory']['loaded']['procs']['master']['pssMB'] for d in ds])
        print(f"| {a} | {v} | {med(st_):.0f} ({min(st_):.0f}-{max(st_):.0f}) | {g('idle','meanWorkerPssMB'):.1f} ({g('idle','meanWorkerPrivateMB'):.1f}) | {g('idle','totalPssMB'):.0f} | {g('loaded','meanWorkerPssMB'):.1f} ({g('loaded','meanWorkerPrivateMB'):.1f}) | {g('loaded','totalPssMB'):.0f} | {mi:.0f} / {ml:.0f} |")

extra = sorted(glob.glob(f'{R}/*-short-*.json')) + sorted(glob.glob(f'{R}/nest-w*-*.json'), key=lambda f: (int(re.search(r'-w(\d+)-', f)[1]), f))
if extra:
    print('\n### Extra runs\n')
    print('| run | req/s | errors / invalid | per worker % | idle total PSS | idle worker PSS mean (private) | loaded total PSS |')
    print('|---|---|---|---|---|---|---|')
    for f in extra:
        d = json.load(open(f))
        mi, ml = d['memory']['idle'], d['memory']['loaded']
        print(f"| {os.path.basename(f)[:-5]} | {d['load']['rps']/1000:.1f}k | {d['load']['errors']} / {d['load']['invalid']} | {'/'.join(f'{x:.0f}' for x in share(d))} | {mi['totalPssMB']:.0f} | {mi['meanWorkerPssMB']:.1f} ({mi['meanWorkerPrivateMB']:.1f}) | {ml['totalPssMB']:.0f} |")
