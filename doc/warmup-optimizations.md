# Boot and warm-up optimizations for forked servers

Nov 21, 2026 · candidates for phases 5 and 6, written for the Next.js case (a server that needs about 30 s to warm up) but general · one measurement so far (compile cache, below); everything else is a proposal with estimated gains

## The constraint everything follows from

A forked worker inherits exactly what the master holds at the fork: loaded modules, compiled and optimized code, heap state. Warm-up done in any other process helps the workers only if its result is **data** that the master or the workers can read. What can and can't move between processes:

| warm-up product | transferable? | how |
|---|---|---|
| data: rendered pages, RSC payloads, fetch-cache entries, upstream responses, precomputed lookups | yes | the channel, disk, Redis; Next's incremental cache already has a pluggable handler |
| page cache (module files read from disk) | yes, automatically | the kernel's page cache is shared by every process |
| bytecode | partly | V8 code cache (`module.enableCompileCache()`, or `vm.Script` `createCachedData()`); the master still deserializes and runs every module |
| evaluated modules, closures, framework state | no | only by doing it in the master (or in the process that becomes the template) |
| JIT state: Sparkplug, Maglev, TurboFan code, type feedback, inline caches | no | V8 doesn't serialize optimized code or feedback |

So there are two families: make the master (or a template process) warm itself faster, and move the parts of warm-up that produce data out of it.

## Measured: what a compile cache saves

`apps/warmup/boot-time.js`, patched Node v26.13.1, linux/arm64 Docker VM, warm page cache, medians of 5 runs (Next.js: 3), Node's built-in compile cache (`NODE_COMPILE_CACHE`) cold against filled:

| app | modules | no cache | compile cache filled | saving | cache size |
|---|---|---|---|---|---|
| synthetic app (`spike/app-big`) | 2,000 (16 MB source) | 350 ms | 279 ms | **20%** | 16 MB |
| Next.js 16 custom server, `load()` and `prepare()` | 432 | 180 ms | 157 ms | **12%** | 2.4 MB |

The rest of module loading is resolution, file reads, cache deserialization and, mostly, running each module's top-level code, which no cache removes. The first request to the Next.js SSR page (18 more modules, the route bundle) took 16 ms with and without the cache.

Node's cache holds less than V8 could: Node creates the cache entry straight after compiling a module, before it runs (`src/node_contextify.cc:1717` → `CompileCacheHandler::MaybeSave`, `src/compile_cache.cc`). Functions that V8 compiles lazily, on their first call during warm-up, are not in it. A cache created after warm-up (`vm.Script` `createCachedData()` after execution) would hold them too. Not measured.

## Measured on the demo app: #5, #4/#6, #7, #1/#3 (Nov 24, 2026)

`apps/demo-next` (`DEMO_SCOPE.md`) is a synthetic Next.js 16 server whose warm-up mix is set by environment variables: 6 s route bundles, 4.7 s replay, 22.6 s data from an upstream with 40 ms latency. It ran on 4 workers under the M3 manager, linux/arm64, median of 3 rounds:

| variant | listening | at full speed | first 60 s served | PSS | steady p99 |
|---|---|---|---|---|---|
| `cluster`, each worker warms itself | 41.7 s | 42.7 s | 54.9k | 3.1 GB | 42 ms |
| fork, master fetches data only, workers load lazily | 22.9 s | 35.9 s (12 s of p50 300-400 ms first) | 70.3k | 3.9 GB | 48 ms |
| #5, master warms everything serially | 33.8 s | 35.8 s | 72.0k | 2.2 GB | 105 ms |
| #4 + #6, data children in parallel with the master's code warm-up | 11.3 s | **13.3 s** | 114.6k | 2.3 GB | 108 ms |
| #7 + #4, cold workers at once, roll onto warm ones at 17.1 s | **0.3 s** | 19.3 s | **124.6k** | 2.1 GB | 89 ms |

- The data share (22.6 s) disappears from boot entirely. Boot becomes the master's code warm-up (preload 6.2 s + replay 4.7 s).
- #5 moves the cold phase from live traffic into boot: it reaches full speed at the same time as lazy loading, with no slow requests.
- Next 16 already preloads every page in the background after start (`experimental.preloadEntriesOnStart`, on by default), but doesn't await it. Under fork, a master that forks mid-preload leaves each worker to finish the preload itself. Await `unstable_preloadEntries()` in the master instead.
- **#7 (serve cold, roll onto warm workers, with #4):** the first worker listens at 0.3 s and every worker is warm at 17.1 s. It reaches full speed at 19.3 s and serves 124.6k in the first 60 s (+9% over #4 + #6). The cold phase is slow (p50 0.5-1.4 s for 17 s), mostly because cold pages fetch their data on demand, and the master's warm-up is 50% slower while the cold workers share its cores. The fork-server manager now supports it: `load()` may return `warm()`.
- **#1 against #3 on the master's warm-up:** Node's compile cache saved nothing measurable (3.7 MB cache, most route code is compiled lazily). A cache created after warm-up (`createCachedData()`, 24.5 MB) cut the route preload by 12% and boot by 6.5% (11.2 → 10.5 s). Neither changes the replay, which is JIT and execution.
- Open: workers forked from a warm master have a steady p99 about 2.5x higher (p50 the same, req/s 8% lower). That is not GC and not particular routes (`DEMO_SCOPE.md`). It is the same effect as the M3 Prisma 7 tail.

## The optimizations

Ordered from cheapest to most involved. "Gain" is what each can remove from boot, as a share of the part it targets.

### 1. Compile cache built with the image

- **What:** run the server once at image build time with `module.enableCompileCache({ directory, portable: true })`, ship the cache directory, start production with the same directory read-only.
- **Gain:** 12-20% of module load time, measured above.
- **Constraints:** the cache is checked against the source hash and the V8 version and flags, so it must be built by the same binary with the same flags (a fork changes neither). Doesn't help warm-up beyond module loading.
- **Cost:** a build step. No runtime change.

### 2. Parallel compile cache at boot (pending queue)

- **What:** the master holds a queue of pending modules and a set of modules whose cache is saved. It forks N children; each pulls the next module, compiles it, writes its cache entry and reports it as saved. When the queue is empty the children exit, and the master loads the app with the cache filled. The master's load order stays deterministic. The children only compile, so their order doesn't matter.
- **Module list:** the previous boot's `require.cache` keys written as a manifest, or for Next.js the chunk list under `.next/server`. Children can't discover dependencies without running modules.
- **Compiling without running:** Node has no public API that fills its compile cache without running the module, and running modules in the children would pull in their dependencies and break the work split. The workable version is a custom cache: children compile each file with `vm.Script` (or `vm.compileFunction` with the CommonJS wrapper) and `produceCachedData`, and the master loads through a loader hook that passes `cachedData`.
- **Scheduling:** largest files first from the shared queue. Compile time roughly follows source size, so work stealing only matters when sizes are skewed. With 2,000 modules the queue costs a few thousand channel messages, which is negligible. A static partition by size would also do.
- **Gain:** the same ceiling as #1 (12-20% of module load), less the children's overhead, and #1 already gets it with no work at boot. Worth doing only where a cache can't be built ahead of time, or combined with #3.
- **Cost:** a custom loader, and a manifest kept up to date.

### 3. Code cache taken after warm-up

- **What:** after the master (or a child) has served or replayed warm-up traffic, create the code cache with `createCachedData()`, so it also holds the functions compiled lazily during warm-up. Ship it like #1 or produce it at boot like #2.
- **Gain:** unmeasured. It is the only code-caching option that reaches past module loading, into the first requests.
- **Constraints:** a custom loader. For the parallel version, V8 has no API to merge two caches of the same script, so each script's cache must come from one child: assign scripts to children, not routes.

### 4. Parallel data warm-up in children

- **What:** fork N children, each warming a slice of the routes or data keys: pre-rendering pages, filling the fetch cache, calling upstream APIs. Results go to a cache the workers read (disk or Redis, via Next's incremental cache handler or the app's own), or back to the master over `fork({ channel: true })`. The children exit; the master forks the serving workers.
- **Gain:** about (1 − 1/N) of the data share of warm-up, up to the core count and what the upstream services can take. A 25 s data share on 8 cores falls to about 3 s.
- **Constraints:** none from `node:fork`. Warm-up children never fork again, so they may use threads (sharp for images, worker pools). The master must be idle and thread-free again before forking the workers.
- **Cost:** a split of the warm-up work into independent pieces.

### 5. Warm-up in the master before the fork (phase 6, planned)

- **What:**
  - Load every route module explicitly: for Next.js, require every chunk under `.next/server` instead of waiting for first requests (A1 found the bundles load lazily, in each worker).
  - Then replay recorded requests through the handler: synthetic requests, or a private listening port that is closed before the fork.
  - Fork with `gc: true`, so the heap is compacted before the workers share it.
- **Gain:** the workers start with modules loaded and code hot. It removes warm-up from every worker and makes it serial, once, in the master. On its own it doesn't shorten the master's 30 s.
- **Constraints:** the replay must not leave threads (sharp, pino transports), timers or connections behind. JIT state built on synthetic traffic may not match production traffic.

### 6. Overlap: master loads code while children warm data

- **What:** #4 and #5 together. Fork the data-warming children first, then run the master's module loading and replay while the children work; fork the serving workers when both are done.
- **Gain:** boot ≈ max(master code warm-up, children's data warm-up) + taking in the results, instead of their sum.
- **Constraints:** the children must be forked before the master starts loading, so each child loads the modules it needs itself (in parallel, on other cores).

### 7. Serve cold, then roll onto warm workers (needs M3)

- **What:** fork workers as soon as modules are loaded, so the first request is served after module load, not after 30 s. The master then warms itself (#5) or collects data (#4) in the background, and a phased restart replaces the cold workers with ones forked from the warm master.
- **Gain:** time to first request becomes module load time (about 0.2 s for the A1 app). The 30 s stops blocking startup and becomes a period of higher latency.
- **Constraints:** the master must stay fork-capable while warming: no threads left behind, and `EBUSY`/`ETIMEDOUT` retries at the fork. Needs the phase 5 server manager.

### 8. Refork from a warmed worker (phase 6, Puma's fork-worker model)

- **What:** worker 0 warms on real traffic. After N requests, the manager forks the replacement workers from worker 0 instead of the master.
- **Gain:** workers inherit JIT state trained on production traffic, which no other option gives. There's no separate warm-up phase at all.
- **Constraints:**
  - The template is a serving process, so at the fork it holds client connections and in-flight requests. It has to stop accepting and drain first.
  - Or every inherited client socket has to be closed in the children: the A1/A3 hazard again, and a strong case for `fork({ keepFds })` (A4 finding 4.5).
  - `fork()` from a worker needs the worker to be thread-free, like the master.
  - Needs M3 for the replacement.

### 9. Warm the page cache in parallel

- **What:** before the master loads, children (or the master's thread pool) read every module file once, so that the master's `require()` calls hit memory.
- **Gain:** only the disk-bound part of module loading: large on a cold start from a network volume, zero on a warm page cache (the measurements above had a warm one).
- **Cost:** trivial.

### 10. V8 startup snapshot

- **What:** build a startup snapshot with the app loaded (`node --build-snapshot`), and start from it with `--snapshot-blob`.
- **Gain:** would replace module loading entirely.
- **Constraints:** user-land snapshots restrict what the entry script may load (native addons and some built-in modules aren't supported). A Next.js server is unlikely to qualify. Not checked on v26.

## For a Next.js server with a 30 s warm-up

What helps depends on what the 30 s is spent on, so measure that first: `--cpu-prof` on a warm-up run, split into compile, module evaluation, JIT, GC and I/O wait (wall time minus CPU time).

| the 30 s is mostly | best options | expected boot |
|---|---|---|
| data: pre-rendering, fetching from upstream services (e.g. 3 s modules, 2 s JIT, 25 s data) | #4 with #6, plus #1 | about 6-9 s on 8 cores, 3.5-5x faster |
| module loading (e.g. 25 s of `require()`) | #1, #9 on cold disks; #3 for the first requests | about 25-27 s (12-20% of the 25 s saved); #2 adds nothing over #1 |
| JIT on replayed traffic | #7 to stop it blocking, #8 for production-trained code | 30 s to warm, but first request after module load |

The parallel compile queue (#2) is sound, but its ceiling is the compile share of module loading, which was 12-20% here, and a cache shipped with the image (#1) reaches the same ceiling with no work at boot. The large gains are parallelizing the data part (#4) and taking warm-up off the critical path (#7, #8).

## Next steps

- Done Nov 24: the synthetic Next.js app with a known mix, and #5 and #4/#6 measured on it (above).
- The steady-state tail on workers forked from a warm master (see above).
- Done Nov 24: #7 and #1/#3 on the demo (above).
- #3 in the cold workers of #7 (their lazy route loads would use it too), and #3 shipped with the image like #1.
- #5 (explicit route preload in the master) is cheap and can be measured now with the A1 Next.js app, in A2's setup.
