import json, sys
d = json.load(open(sys.argv[1]))
l, r = d['load'], d['ready']
print(f"  workers ready in {[w['forkToListeningMs'] for w in r['workers']]} ms (fork call {[w.get('forkCallMs') for w in r['workers']]})")
print(f"  {l['rps']} req/s, ok {l['ok']}, errors {l['errors']}, invalid {l['invalid']}, duplicates {l['duplicates']}, distinct ids {l['collected']}")
print(f"  latency {l['latencyMs']}; per worker {l['perWorker']}")
if d.get('killed'): print(f"  killed {d['killed']}; error samples {l['errorSamples'][:3]}")
print(f"  exits {[(w['pid'], w.get('exitCode'), w.get('signal')) for w in d['exit'].get('workers', [])]}; server exit {d['serverExit']}")
if l['invalidSamples']: print('  invalid samples', l['invalidSamples'][:3])
if l['errorSamples'] and not d.get('killed'): print('  error samples', l['errorSamples'][:3])
ex = d['exit']
if 'idDuplicates' in ex: print(f"  post-fork id samples from {ex['idSamples']} workers, duplicates {ex['idDuplicates']}; master timer firings {ex.get('masterTimerFirings')}")
