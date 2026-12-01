import json, sys
d = json.load(open(sys.argv[1]))
l, r, m, c = d['load'], d['ready'], d['memory'], d['serverCpu']
starts = [w['forkToListeningMs'] for w in r['workers']]
print(f"  start {min(starts)}-{max(starts)} ms; {l['rps']} req/s; errors {l['errors']}, invalid {l['invalid']}, dup {l['duplicates']}")
print(f"  latency {l['latencyMs']}; cpu {c['cores']} cores, {c['usPerRequest']} us/req, minor faults {c.get('minorFaultsTotal')}; load processes {l.get('clientCores')} cores")
pw = sorted(l['perWorker'].values(), reverse=True)
tot = sum(pw) or 1
print(f"  per worker {[round(100 * x / tot, 1) for x in pw]} %")
for k in ('idle', 'loaded'):
    x = m[k]
    print(f"  PSS {k}: total {x['totalPssMB']} MB, workers {x['workerPssMB']} MB (mean {x['meanWorkerPssMB']}, private {x['meanWorkerPrivateMB']}), master {x['procs']['master'].get('pssMB')}")
if l['invalidSamples']: print('  invalid samples', l['invalidSamples'][:3])
if l['errorSamples']: print('  error samples', l['errorSamples'][:3])
cw = l.get('connsPerWorker')
if cw:
    print(f"  connections per worker (same order) {[cw.get(k, 0) for k, _ in sorted(l['perWorker'].items(), key=lambda kv: -kv[1])]}")
me = d.get('managerEvents')
if me:
    print(f"  manager: {me['count']}; restart ms {me['restartMs']}; worker ready {me['workerReadyMs']}; unexpected exits {me['unexpectedExits'][:3]}; failures {me['failures'][:2]}")
ms_ = d.get('masterSamples')
if ms_:
    print(f"  master: first {ms_[0]}, last {ms_[-1]}; max zombies {max(x['zombies'] for x in ms_)}")
