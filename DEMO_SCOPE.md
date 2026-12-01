# Demo app: warm-up optimizations on a synthetic Next.js server

Nov 24, 2026 · pinned Node v26.13.1, patches `0001`-`0015`, `packages/fork-server` (M3) · measures options #4/#6, #5, #7 and #1/#3 from `doc/warmup-optimizations.md`, and workers crashing at a constant rate

## Decisions (Nov 24, 2026)

- **Synthetic Next.js app** (`apps/demo-next/`), with a known warm-up mix that environment variables can change. The default is data-heavy, about 30 s in total:
  - **Route bundles (about 5 s):** 200 generated pages-router pages. Each has its own server bundle of generated code, loaded lazily by Next unless it is preloaded.
  - **Replay / JIT (about 5 s):** recorded requests replayed through the handler, rendering pages whose code is CPU-heavy enough to show JIT warm-up.
  - **Data (about 20 s):** 2,000 keys fetched from a mock upstream service with fixed latency (40 ms) and 4 concurrent requests per process; the upstream accepts up to 64 at once.
- **First pass measures #5 and #4/#6** against a plain baseline. #7 (serve cold, roll to warm) and #1/#3 (code caches) followed the same day (second pass, below).

## Variants

| variant | what the master does before forking | what each worker still does |
|---|---|---|
| `lazy` (baseline) | Next `prepare()`, data fetched serially (about 20 s) | loads each route bundle on its first request and warms its JIT on live traffic |
| `preload` (#5) | `prepare()`, serial data fetch, every route bundle loaded, replay (about 30 s) | nothing |
| `parallel` (#4 + #6) | forks N data children first, each fetching a slice; meanwhile loads every route bundle and replays; collects the data, forks | nothing |
| `cluster` (reference) | `cluster` primary only | every worker runs `preload` itself: its own data fetch, bundles and replay |
| `roll` (#7 + #4) | forks the data children and does `prepare()`, then forks cold workers at once; while they serve, runs the preload, collects the data and replays (the manager's `warm` hook), then rolls every worker onto a fork of the warm master | until the roll: loads routes and fetches data on demand (16 requests in flight per worker, same-key requests shared) |

The data ends up in an in-memory cache in the master, so the workers inherit it at the fork. In `parallel` the children send their results over `fork({ channel: true })`.

## Measurements

- **Boot:** time from start to every worker listening, and each phase's length (prepare, data, preload, replay, fork).
- **First traffic:** load starts the moment the server is ready. Latency p50 and p99 are taken per 1 s window for the first 20 s, plus errors.
- **Steady state:** req/s and latency after the first 20 s.
- **Cost:** master and worker PSS, upstream requests served (the `cluster` variant fetches everything once per worker).

Same setup as A2/M3: server on CPUs 0-3, load on 4-9, upstream on 10-13.

## Build (Nov 24, 2026)

- `apps/demo-next/`: `gen.js` generates the pages (`npm run build` = generate + `next build`); `app.js` is the custom server with the three warm-up modes; `upstream.js` is the mock service; `bench.js` / `bench-load.js` drive a run; `docker/demo-suite.sh` runs the set and `docker/demo-table.py` builds the tables.
- **Calibration** (defaults in `gen.js` / `app.js`, each an environment variable):
  - 200 pages, each with 400 generated functions and module init work of 35,000 calls (`DEMO_INIT`), so the cold load of every route costs about 30 ms. That's 6 s for all 200.
  - Each request runs 64 call chains per item (`DEMO_HOT`), about 1 ms of CPU when warm.
  - The replay runs 25 rounds over all routes (`DEMO_REPLAY_ROUNDS`), about 4.7 s.
  - Data: 2,000 keys at 40 ms each, 4 requests in flight per process, about 22.6 s serially.
  - The resulting mix is 6 / 4.7 / 22.6 s, close to the planned 5 / 5 / 20.
- **Next preloads entries on its own.** Next 16 has `experimental.preloadEntriesOnStart`, on by default. It loads every page bundle in the background after the server is constructed, and `prepare()` doesn't wait for it (`next-server.js`, `unstable_preloadEntries`).
  - Under fork, a master that forks during that preload hands each worker a half-loaded state, and every worker then finishes the preload itself.
  - A1's observation that "bundles load lazily in each worker" is this: A1 forked right after `prepare()`.
  - The demo turns the option off (`DEMO_NEXT_PRELOAD=1` restores it). `preload` and `parallel` then call `unstable_preloadEntries()` themselves and await it.

## Results (Nov 24, 2026, linux/arm64 Docker VM, 3 rounds, `build/results-demo/tables.md`)

4 workers. Load starts the moment every worker listens: 48 keep-alive connections from 6 processes, 40 s, every route, with validated bodies. Medians of 3 rounds.

| variant | boot: start → listening | at ≥90% of steady req/s, from start | first 5 s p50 / p99 ms | requests served in the first 60 s | steady req/s | steady p50 / p99 ms | PSS at end (all processes) | upstream requests |
|---|---|---|---|---|---|---|---|---|
| `cluster` (each worker warms itself) | 41.7 s | 42.7 s | 14 / 33 | 54,936 | 3,231 | 12.6 / 42 | 3,132 MB | 8,000 |
| `lazy` (fork, master fetches data only) | 22.9 s | 35.9 s | 421 / 3,387 | 70,335 | 2,718 | 15.8 / 48 | 3,851 MB | 2,000 |
| `preload` (#5: master warms everything, serially) | 33.8 s | 35.8 s | 14 / 122 | 72,018 | 2,968 | 12.6 / 105 | 2,182 MB | 2,000 |
| `parallel` (#4 + #6) | **11.3 s** | **13.3 s** | 16 / 113 | **114,606** | 2,969 | 13.6 / 108 | 2,267 MB | 2,000 |

Errors: 0 and invalid responses: 0 in all 12 runs. Boot varied by at most 0.3 s between rounds.

- **#4 + #6 (`parallel`) gets the server warm 3x sooner than the alternatives:** 13.3 s against 35.8 s for `preload` and `lazy`, and 42.7 s for `cluster`. It served 63% more requests than `lazy` in the first minute, and 2.1x as many as `cluster`.
  - The 8 data children finish their 22.6 s of fetching in about 2.5 s. The master waited 3-7 ms for them after its own preload, so the data is entirely off the critical path.
  - Boot is now the master's code warm-up: prepare 0.2 s, preload 6.2 s, replay 4.7 s. The doc predicted "about 6-9 s on 8 cores" for this mix. With the replay included it is 11.3 s, and 6.6 s without it.
- **#5 (`preload`) costs boot time but removes the cold phase.** `lazy` reports ready 11 s earlier than `preload`, but its workers then load every route and warm their JIT under traffic. For 12 s it serves about 100-750 req/s with p50 300-400 ms and p99 up to 3.4 s, and it reaches full speed at the same moment as `preload` (35.9 s against 35.8 s). The preload costs about 11 s of boot and saves the same time in the cold phase, with no slow requests.
- **Memory:** workers forked from a warm master share its loaded code. `preload` and `parallel` end at 2.2-2.3 GB in total (master about 340 MB, each worker 440-530 MB). `lazy` ends at 3.9 GB, because each worker loads every route privately (830-1,050 MB each), and `cluster` ends at 3.1 GB. That is 30% less than `cluster` and 42% less than `lazy`.
- **Upstream load:** the fork variants fetch each key once (2,000 requests). `cluster` fetches everything once per worker (8,000).
- **Worker start:** forking from a warm master takes 110 ms at the median (170 ms at most), against 30 ms when the master holds no route code (`lazy`).

## Second pass: #7 and #1/#3 (Nov 24, 2026)

### #7: serve cold, then roll onto warm workers (`roll`)

- **Manager support:** `load()` may return `warm()`. The manager forks the workers as soon as `load()` returns, runs `warm()` in the master while they serve (in its replacement queue, so a respawn never forks a half-warmed master), then does a phased restart with `reason: 'warm'`. If `warm()` throws, the cold workers keep serving. Two new tests (17 in total: 16 pass, 1 skip, with migration on and off).
- **Data children are forked before `prepare()`,** as in `parallel`. `node:fork` already drops a parent's children and their channels in every new child (`lib/internal/fork.js`, `dropInheritedChildren`), so the cold workers can't read the data children's results.

Same setup, 3 rounds, 60 s of load (so that the first 60 s are all under load), 0 errors and 0 invalid responses:

| | `roll` | `parallel` (first pass) |
|---|---|---|
| first worker listening | **0.3 s** | 11.3 s |
| master warm-up done / every worker warm | 16.8 s / 17.1 s | - / 11.3 s |
| at ≥90% of steady req/s, from start | 19.3 s | **13.3 s** |
| first 5 s after ready, p50 / p99 | 742 / 1,852 ms | 16 / 113 ms |
| requests served in the first 60 s | **124.6k** | 114.6k |
| steady req/s, p50 / p99 | 2,964, 13.9 / 88.5 ms | 2,969, 13.6 / 107.9 ms |
| PSS at end | 2.1 GB | 2.3 GB |
| upstream requests | 8,390 | 2,000 |

- **The server answers 11 s sooner, and serves 9% more in the first minute, but reaches full speed 6 s later.** For the first 17 s the cold workers serve 50-200 req/s with p50 0.5-1.4 s.
- **The cold phase is slow mostly because of data, not code:** a cold page awaits its 10 keys one after another (400 ms at 40 ms each), and the cold workers fetch every key again (6,400 extra upstream requests). An app whose pages fetch in parallel, or that can serve stale data, would do much better here.
- **The master's warm-up takes 50% longer under load** (preload 10.1 s against 6.2 s, replay 6.5 s against 4.7 s): the cold workers use the same 4 cores. The roll itself takes 0.3 s.
- **The preload blocks the master's event loop for about 11 s.** `unstable_preloadEntries()` loads every page synchronously. The manager's stall guard saw it (`master-stall`, gap 11 s) and killed nothing, as designed, but the master can't respawn or check heartbeats meanwhile. A `warm()` should yield between steps (the README says so).
- **When to use it:** when answering at all matters more than answering fast (health checks, a deploy that needs the port up, low-traffic periods). For throughput over the first minute it is roughly even with `parallel` here.

### #1 and #3: code caches on the master's warm-up

`docker/demo-codecache.sh`: `parallel`, 3 runs per configuration in one container, each cache filled by one run first that isn't counted. #3 is `apps/demo-next/codecache.js` (`-r`): it compiles every CommonJS file under the app (`.next/server` and `node_modules/next`) with `vm.Script` and `cachedData`, and the app writes `createCachedData()` of each after its replay (795 files, 24.5 MB, 61 ms to write).

| | none | #1: `NODE_COMPILE_CACHE` | #3: cache taken after warm-up |
|---|---|---|---|
| boot | 11.23 s | 11.37 s | **10.50 s (−6.5%)** |
| prepare | 0.19 s | 0.15 s | 0.15 s |
| route preload | 6.19 s | 6.04 s | **5.45 s (−12%)** |
| replay | 4.69 s | 4.81 s | 4.67 s |
| cache size | - | 3.7 MB | 24.5 MB |

- **#1 saves nothing measurable here.** Its cache holds what V8 compiled eagerly at module load: 3.7 MB, against 24.5 MB for #3. Most of the generated route code is compiled lazily, on its first call during the module's init work.
- **#3 cuts the route preload by 12%** (0.7 s): the functions compiled lazily during init and replay are in the cache. Every entry was accepted (795 hits, 0 rejected).
- **Neither touches the replay.** The replay is JIT warm-up and execution, and a code cache holds bytecode only.
- So on this mix the code caches are worth at most 0.7 s of 11 s. The rest of the master's warm-up is running module init and the replay, which only the master can do (or a startup snapshot, #10).

## Third pass: workers crashing at a constant rate (Nov 25, 2026)

- **Crash injection** (`DEMO_CRASH_EVERY=N`, off by default): once a worker serves, each request aborts it with probability 1/N, mid-request. The master's warm-up never crashes.
  - The crash is `process.abort()`, i.e. a native crash (heap OOM abort, addon segfault). **Next.js swallows uncaught JS exceptions:** it replaces the `uncaughtException` handlers with one that only logs (`next/dist/server/node-environment-extensions/process-error-handlers.js`), so a `throw` never ends a Next server.
  - Forked workers draw different `Math.random()` sequences (checked), so they don't crash in step.
- **`cluster` now respawns** (`apps/harness/run.js`): a worker that exits is replaced at once, as PM2's cluster mode or a primary with an `exit` handler would. The replacement runs the whole warm-up again (data, preload, replay). `parallel` runs under the fork-server manager, which forks the replacement from the warm master.
- **Setup:** `docker/demo-crash.sh` and `docker/demo-crash-table.py`, results in `build/results-demo/crash/`. 3 rounds, 120 s of load from the moment every worker listens, 48 keep-alive connections. The load pauses 50 ms after a failed request, so refused connections don't spin it. Each server closes a connection after 200 requests (`DEMO_MAX_REQ_PER_SOCKET`), see the imbalance note below.

| variant | crash 1 in N requests | crashes per run | served req/s | vs no crashes | p50 / p99 ms | failed requests | replacement listening after | worker availability | seconds under 50% of no-crash req/s |
|---|---|---|---|---|---|---|---|---|---|
| fork (`parallel`) | never | 0 | 2,880 | | 13.8 / 77 | 0 | | 100% | 0 |
| fork (`parallel`) | 50,000 | 8 | 2,752 | −4% | 14.6 / 72 | 111 | 0.08 s | 99.9% | 0 |
| fork (`parallel`) | 10,000 | 26 | 2,522 | −12% | 16.6 / 73 | 350 | 0.07 s | 99.0% | 0 |
| `cluster` | never | 0 | 3,248 | | 12.8 / 45 | 0 | | 100% | 0 |
| `cluster` | 50,000 | 5 | 2,069 | −36% | 20.3 / 62 | 79 | 37.5 s | 62% | 28 |
| `cluster` | 10,000 | 11 | 914 | −72% | 25.1 / 82 | 44,546 | 38.8 s | 28.5% | 94 |

Medians of 3 rounds. 0 invalid responses in every run.

- **With crashes, fork serves 1.3x (1 in 50,000) to 2.8x (1 in 10,000) as much as `cluster`,** although `cluster` is 13% faster without crashes (the open tail below).
- **A fork replacement listens 70-120 ms after the crash; a `cluster` replacement 36-41 s,** because it repeats the warm-up. At 1 in 10,000, `cluster` spends 94 of 120 s under half its normal throughput and has stretches of 15-20 s with every worker down (0 req/s). Its 44,546 failed requests are mostly refused connections during those stretches, at one attempt per 50 ms per connection.
- **Each crash fails only the requests in flight on that worker:** 10-15 per crash for fork (111 for 8 crashes).
- `cluster`'s respawns also refetch every key from the upstream (up to 28,500 requests in a run, against 2,000).
- **Fork still loses 12% at 1 in 10,000,** though its workers are available 99% of the time. The taint runs below rule out downtime as the cause: with 100% availability and no backoffs they lose the same 12%. The two mechanisms found:
  - **Backoff:** the manager counts a worker that dies within 5 s of starting as a fast failure, and two in a row in one slot back off 1 s (1-5 backoffs per run here). With warm forks and a per-request crash rate, an early death isn't a crash loop. Proposal: count fast failures by "died before serving N requests" or "died before ready", not by lifetime.
  - **Connection imbalance:** a crashed worker's clients reconnect within milliseconds, before its replacement listens, so their connections land on the surviving workers and stay there. In a trial without connection recycling, replacements served 14-380 req/s against 650-770 for the survivors, and fork lost 25% at 1 in 20,000. Closing connections after 1,000 requests only partly fixed it, so the suite uses 200. The no-crash fork runs show 2,880 req/s against 2,969 in the first pass, with a different window.

### Tainting instead of crashing (Nov 26, 2026)

Next.js swallows uncaught exceptions because a crash is expensive: under `cluster` the replacement repeats the warm-up. Under fork a replacement costs about 100 ms, so the manager can do better than both crashing and carrying on.
- **Tainted worker:** an uncaught exception (`onUncaught: 'taint'`, the new default) or `taint(reason)` from the app makes the worker report `taint` to the master and keep serving.
- **The master grants it by queueing a replacement**, like a recycle. Replacements run one at a time, and each listens before the tainted worker is told to drain. The tainted worker then exits with 0 and isn't respawned.
- **A fault that taints every worker at once retires them in turn** (`packages/fork-server/README.md`, "Tainted workers"; 3 new tests, 19 pass and 1 skip with migration on and off).

Same setup, `DEMO_CRASH_KIND=throw` (an uncaught exception instead of `abort()`), 3 rounds:

| variant | fault 1 in N requests | faults per run | served req/s | vs no faults | p50 / p99 ms | failed requests | replacement listening after | worker availability |
|---|---|---|---|---|---|---|---|---|
| fork, abort (crash) | 50,000 | 8 | 2,752 | −4% | 14.6 / 72 | 111 | 0.08 s | 99.9% |
| fork, throw (taint) | 50,000 | 6 | 2,766 | −4% | 14.4 / 78 | **0** | 0.10 s | 100% |
| fork, abort (crash) | 10,000 | 26 | 2,522 | −12% | 16.6 / 73 | 350 | 0.07 s | 99.0% |
| fork, throw (taint) | 10,000 | 39 | 2,524 | −12% | 15.1 / 77 | **0** | 0.09 s | 100% |
| `cluster`, throw (Next logs it, the process goes on) | 10,000 | 0 replaced | 3,109 | −4% | 13.6 / 48 | 0 | | 100% |

- **Tainting removes every failed request:** 0 at both rates, against 10-15 per crash. Every taint was replaced and drained, with no backoffs.
- **Throughput is the same as with crashes:** −4% and −12%. So the loss comes from replacing workers often (39 times in 120 s at 1 in 10,000, one every 3 s), not from failures or downtime. The likely parts are the connection imbalance above and each new fork running slower at first. Copy-on-write faults as it writes into the warm heap would fit that, and they are the same suspect as the steady-state tail. Not verified.
- **`cluster` with Next's swallowing loses only 4%** (the cost of logging the errors, probably), but its workers keep serving after about 37 uncaught exceptions in 120 s (373k requests at 1 in 10,000), with whatever state each one left behind. With tainting, a worker stops taking new connections about 100 ms after its first uncaught exception (longer when several taint at once, since replacements go one at a time), at 19% less throughput than `cluster` here (2,524 against 3,109 req/s).
- Why 39 taints against 26 crashes at the same rate: a tainted worker serves until it is replaced, and no request fails, so more requests are served and more faults drawn.

## Fourth pass: what a replacement costs, connection handoff and balancing (Nov 26-27, 2026)

### Measurements

The bench samples every server process once a second (`--sample 1`): minor faults and CPU from `/proc/<pid>/stat`, and established connections on the server port. The load records requests and mean latency per worker per second. Results in `build/results-demo/measure/` and `build/results-demo/balance/`.

- **Transparent huge pages are not the fork-vs-`cluster` gap.** The VM runs THP `always`. Forked workers end up with 6-10 MB of huge pages against about 113 MB in `cluster` workers, but turning THP off VM-wide changed neither (fork 2,839 → 2,864 req/s, `cluster` 3,314 → 3,274).
- **Without faults, fork workers use 11% more CPU per request than `cluster` workers** (1.35 against 1.21 ms), which is the whole throughput gap. In steady state their copy-on-write faults are 2,000-4,700/s per worker, too few to explain it. Cause still open (with the tail below).
- **Connection imbalance costs latency first.** While every worker is CPU-bound, a worker with 16 connections answers in 22 ms and one with 8 in 12 ms, at the same req/s. It costs throughput only when a worker has too few connections to stay busy.
- **Under taints (1 in 10,000), the lost throughput is idle CPU, not extra CPU:** the server used 350% of its 4 cores against 387% without faults, while CPU per request rose 4%. The idle time falls in the second of each taint (300-330% of 400), then the next second (about 380%).
- **A fresh fork runs at about a third of normal speed for its first second.** Example: taint at 30.26 s, replacement listening at 30.37 s, the tainted worker had handed over its 12 connections and exited by 30.43 s. In its first 0.8 s the replacement served 265 req/s on those 12 connections, against about 770 for the warm workers. In its next second it served 70% of normal, at 86% CPU and about 73,000 minor faults/s, against 2,000-8,000 for a settled worker. That accounts for most of what is left after balancing: about 0.8-1.1 worker-seconds lost per taint (first and second second), at one taint every 3.9 s, is 5-7% of throughput.

### Handoff and balancing

- **Node patch 0016, `fork({ ipc: true })`:** `child.ipc` in the parent and `parentIpc` in the child, with `child_process`'s message protocol, so sockets can be passed. A child of the child doesn't inherit it. New test `test-fork-ipc.js` (passed 20 of 20); all 10 `test-fork-*` pass.
- **fork-server, `handoff: true`:** a worker drained because it is being replaced (taint, recycle, restart) moves each keep-alive connection to its replacement through the master, instead of closing it. A connection moves only when nothing has been read from it since its last response, so no request is split.
- **fork-server, `balance: { intervalMs, mode }`:** workers report connection counts in heartbeats, and workers above their share give up the excess: `'move'` hands the connections to the least-loaded workers, `'shed'` closes them after their next response (no IPC needed).
- **Tests:** 3 new, 22 pass and 1 skip, with migration on and off (handoff: no reconnects and zero failures; both modes give a respawned worker its share). The handoff and balance tests passed 10 of 10 in each mode.

`docker/demo-balance.sh`, `parallel`, 120 s of load, 1 taint in 10,000 requests unless noted, no connection recycling unless noted, 2 rounds (medians):

| configuration | served req/s | vs no faults | failed | CPU used | connection spread (max − min) | connections moved |
|---|---|---|---|---|---|---|
| no faults, keep-alive | 3,082 | | 0 | 100% | 5.0 | |
| no faults, handoff + balance `move` 500 ms | 3,065 | −1% | 0 | 100% | 1.0 | 10 |
| keep-alive | 2,671 | −13% | 0 | 91% | 20.1 | |
| close connections after 200 requests | 2,651 | −14% | 0 | 90% | 20.1 | |
| shared accept socket | **2,834** | **−8%** | 0 | 95% | 16.5 | |
| handoff | 2,772 | −10% | 0 | 93% | 6.1 | 434 |
| balance `shed` 500 ms | 2,778 | −10% | 0 | 94% | 4.6 | |
| balance `move` 500 ms | 2,805 | −9% | 0 | 94% | 2.7 | 340 |
| handoff + balance `move` | 2,783 | −10% | 0 | 94% | 0.8 | 404 |
| crashes (abort) + balance `move` | 2,649 | −14% | 398 | 91% | 2.3 | 416 |

- **Handoff and balancing do what they are meant to:** connections stay evenly spread (spread 20 → 0.8-6), no client reconnects for a handoff, 0 connections dropped in any run, and no cost without faults (−1%).
- **They recover only 3-4 of the 13 points.** The rest is the fresh worker's slow first second: handing it a full share of connections at once just moves the slowness onto those connections.
- **The shared accept socket does best (−8%):** a worker takes a new connection only when it is free to accept, so a slow new worker takes fewer. Its connection spread stays high (16.5), but the spread follows capacity. Balancing by connection count assumes equal capacity, which a fresh fork doesn't have.
- **Closing connections after 200 requests doesn't help here** (−14%). The no-fault run without it (3,082 req/s) is 7% above the earlier no-crash runs with it (2,880, a different day), so it may cost throughput itself. Not compared in one suite.
- **Crashes gain nothing from balancing:** −14% and 398 failed requests, as before.
- **So the next lever is the fresh worker's first second,** not connection placement: a hot spare or pre-warming that takes its faults before it gets traffic, or balancing by capacity (hand a new worker connections as its throughput ramps up, as the shared socket does implicitly).

### Open: steady-state tail on workers forked from a warm master

With `preload` and `parallel`, steady p99 is about 105 ms in every 1 s window, against 42-48 ms for `cluster` and `lazy`. Steady throughput is also 8% lower than `cluster` (2,968 against 3,231 req/s). p50 is the same.

What I ruled out:
- **GC:** these workers ran no full GCs during the load, their scavenges peaked at 16 ms, and they spent less time in GC than `cluster`'s workers.
- **Particular routes or workers:** requests over 60 ms were spread evenly over all 200 routes and all 4 workers, at 1.8% of requests against 1.6% for `lazy`. They are simply longer (about 100 ms against 40-60 ms).

`lazy` runs under the same manager and accept mode, and its workers don't have this tail. So the tail goes with inheriting the warmed heap and code. The likely candidates are copy-on-write faults as workers write into inherited pages, or code and feedback state inherited from the master. This is the same effect as the accepted M3 Prisma 7 p99 exception (+8%, seen without the manager too). It belongs with that item, probably in M4. `roll`'s warm workers show it too (steady p99 89 ms).
