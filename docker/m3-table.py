"""M3 gate tables from build/results-m3: throughput, latency and worker start
against cluster on the same (patched) binary, plus lifecycle and hour runs."""
import glob, json, os, re, statistics as st, sys

R = sys.argv[1] if len(sys.argv) > 1 else 'build/results-m3'
APPS = ['express-pg', 'nest', 'prisma7', 'prisma6', 'next']
V = ['cluster-patched', 'manager-shared', 'manager-reuseport', 'cluster']
runs = {}
for f in glob.glob(f'{R}/*-r[0-9]-*.json'):
    m = re.match(r'(.+)-r(\d)-(.+)\.json$', os.path.basename(f))
    if m and m[3] in V:
        runs.setdefault((m[1], m[3]), []).append(json.load(open(f)))
med = lambda xs: st.median(xs) if xs else None
pc = lambda a, b: f"{100 * (a / b - 1):+.1f}%"

print('### Throughput and latency (median of rounds; vs `cluster` on the patched binary)\n')
print('| app | variant | req/s (rounds) | vs patched cluster | p50 ms | p99 ms | p50 / p99 vs patched cluster | errors / invalid |')
print('|---|---|---|---|---|---|---|---|')
for a in APPS:
    base = runs.get((a, 'cluster-patched'))
    if not base: continue
    b_rps = med([d['load']['rps'] for d in base]); b50 = med([d['load']['latencyMs']['p50'] for d in base]); b99 = med([d['load']['latencyMs']['p99'] for d in base])
    for v in V:
        ds = runs.get((a, v), [])
        if not ds: continue
        rps = [d['load']['rps'] for d in ds]
        p50 = med([d['load']['latencyMs']['p50'] for d in ds]); p99 = med([d['load']['latencyMs']['p99'] for d in ds])
        e = sum(d['load']['errors'] for d in ds); i = sum(d['load']['invalid'] for d in ds)
        rel = '' if v == 'cluster-patched' else pc(med(rps), b_rps)
        lat = '' if v == 'cluster-patched' else f"{pc(p50, b50)} / {pc(p99, b99)}"
        print(f"| {a} | {v} | {med(rps)/1000:.1f}k ({', '.join(f'{x/1000:.1f}' for x in sorted(rps))}) | {rel} | {p50:.2f} | {p99:.2f} | {lat} | {e} / {i} |")

print('\n### Worker start (fork to ready) against a cold boot (`cluster` worker, patched binary)\n')
print('| app | cold boot ms (median, range) | manager shared | manager reuseport | worst as % of cold boot |')
print('|---|---|---|---|---|')
for a in APPS:
    cold = [w['forkToListeningMs'] for d in runs.get((a, 'cluster-patched'), []) for w in d['ready']['workers']]
    if not cold: continue
    row = [f"{med(cold):.0f} ({min(cold):.0f}-{max(cold):.0f})"]
    worst = 0
    for v in ['manager-shared', 'manager-reuseport']:
        xs = [w['forkToListeningMs'] for d in runs.get((a, v), []) for w in d['ready']['workers']]
        row.append(f"{med(xs):.0f} ({min(xs):.0f}-{max(xs):.0f})" if xs else '')
        if xs: worst = max(worst, med(xs) / med(cold))
    print(f"| {a} | {' | '.join(row)} | {100 * worst:.1f}% |")

for label, pat in [('Lifecycle (phased restart every 20 s + recycling, 60 s)', 'life-*'),
                   ('New connection per request, restart every 5 s', 'close-*'),
                   ('One hour', 'hour-*')]:
    fs = sorted(glob.glob(f'{R}/{pat}.json'))
    if not fs: continue
    print(f'\n### {label}\n')
    print('| run | req/s | requests | errors / invalid | restarts | recycles | worker exits (unexpected) | master fds first→last | master threads | master PSS MB first→max→last | max zombies |')
    print('|---|---|---|---|---|---|---|---|---|---|---|')
    for f in fs:
        d = json.load(open(f)); l = d['load']; me = d.get('managerEvents') or {}; c = me.get('count', {}); s = d.get('masterSamples') or [{}]
        pss = [x.get('pssMB') for x in s if x.get('pssMB') is not None]
        th = sorted({x.get('threads') for x in s})
        print(f"| {os.path.basename(f)[:-5]} | {l['rps']/1000:.1f}k | {l['requests']:,} | {l['errors']} / {l['invalid']} | {c.get('restart-done', 0)} | {c.get('recycle', 0)} | {c.get('exit', 0)} ({len(me.get('unexpectedExits', []))}) | {s[0].get('fds')}→{s[-1].get('fds')} | {th} | {pss[0] if pss else ''}→{max(pss) if pss else ''}→{pss[-1] if pss else ''} | {max(x.get('zombies', 0) for x in s)} |")
