# Phase 0 spike results

Nov 19, 2026 · Node.js v26.13.1 (V8 14.6.202.34-node.40, libuv 1.52.1)

## Verdict at the M0 gate

**The gate is partly met. No failure seen so far requires stopping the project, but the result is not yet a clean pass.** The decision is yours.

| Gate item | Result (arm64, patched build, naive fork) |
| --- | --- |
| A forked child serves requests | **Yes, when it doesn't hang.** 13 of 40 children answered all 50 requests. 27 hung before their first response. |
| Survives 1,000 forced GCs | **Yes, when it doesn't hang.** All 10 children that finished the GC test ran 750 full and 250 minor GCs. A pre-fork object graph and post-fork survivors were intact after every run. GC was about 3.2× slower than in the master because the parallel helper threads are gone. |
| Reaches the optimizing compiler | **Only when forced.** `%OptimizeFunctionOnNextCall` produced and ran TurboFan code in 10 of 10 children. Normal tier-up never happened: 0 of 10 children optimized a hot function, even after 9.5 million calls in 10 s. Their jobs were queued to worker threads that don't exist in the child. |
| Worker start time measured | **Yes.** Fork to first response took a median of 4.1 ms, against 364 ms for a cold boot of a 2,000-module app (1.1%). On a minimal app it was 2.8 ms against 19.7 ms (14%). |

Phase 0 says to stop "if children crash or hang in ways that joined threads would not fix". Every hang and crash in these runs, 45 hang dumps plus a crash that reproduces every time, traces back to threads that existed in the parent but not in the child. None of the failures involves V8 heap corruption, JIT miscompilation or libuv loop state. The backtraces support the claim that joining threads would fix them, but **the spike does not prove it**, because the naive fork never joins or restarts the threads.

**Recommendation:** treat M0 as passed on the stop/continue question. Before committing to Phases 1 to 3, run one more small experiment: a throwaway patch that joins the V8 platform workers and the libuv pool before `fork()` and restarts them in both processes, then rerun this suite. It answers the remaining question directly. It goes past the Phase 0 spec, which leaves threads unjoined, so I haven't started it.

## Setup

- **Host:** Apple Silicon Mac. All builds and tests ran in Docker containers (Ubuntu 24.04, GCC 13.3, glibc 2.39, kernel 6.12.76-linuxkit, 14 vCPU, 8 GB RAM).
- **Architecture:** primary results are **linux/arm64**, native. The plan targets x64, so a linux/amd64 build was also run under emulation to check correctness (see "x64 results" below).
- **Patched build:** stock v26.13.1 source plus [`patches/0001-disable-private-mapping-fork-optimization.patch`](patches/0001-disable-private-mapping-fork-optimization.patch). The build was confirmed at runtime to have 0 mappings with `VmFlags: dc` (`MADV_DONTFORK`); stock Node has 39.
- **Addon:** [`spike/addon/forkspike.c`](spike/addon/forkspike.c) calls `fork()` and then `uv_loop_fork()` in the child, with no thread handling (per Phase 0). The master binds and listens with raw syscalls, never registers the socket with its event loop, and children `listen({fd})` on the inherited socket.
- **Before forking**, the master ran the full self-test once as a control. That warmed up the V8 platform workers and started the libuv pool, so all 11 threads were alive and idle at fork time: `node-MainThread`, `DelayedTaskSchedulerWorker`, 4 × `node-V8Worker`, `SignalInspector`, 4 × `libuv-worker`.
- **Each child:** 50 HTTP requests, then 1,000 forced GCs (three full for every minor), then a JIT test (natural tier-up, deopt and re-optimize, forced TurboFan), then async fs, crypto, zlib and DNS, timers and promises, then exit. A watchdog in the master dumps a hung child with `gdb` after 10 s and counts it as a failure.
- **App:** a synthetic 2,000-module dependency tree ([`spike/gen-app.js`](spike/gen-app.js)) stands in for "a realistic app with a large dependency tree". The reference application is still an open question.

## Results

### Negative control: stock Node

The official v26.13.1 linux-arm64 binary with the same harness: **2 of 2 children died with SIGSEGV** before serving anything. The V8 heap isn't mapped in the child. This confirms blocker 1 in the plan.

### Patched build, naive fork

| Run | Children | Hung before serving | Hung during self-test | Finished self-test | Exit behaviour of those that finished |
| --- | --- | --- | --- | --- | --- |
| Exit with `_exit()` | 20 | 14 | 1 | 5 | 5 of 5 clean |
| Exit with `process.exit()` | 10 | 7 | 1 | 2 | 2 of 2 SIGSEGV |
| Natural exit (close server, loop drains) | 10 | 6 | 1 | 3 | 3 of 3 hang |
| `--single-threaded` (diagnostic) | 10 | 0 | 4 | 6 | 6 of 6 hang |

Every child that finished the self-test passed every check except natural tier-up: GC counts, heap integrity, forced TurboFan, deopt, fs, pbkdf2, zlib, DNS, timers and promises. The fork call itself took 0.6 to 2.6 ms in the master.

### Why children hang or crash

All 45 hang dumps are single-threaded children blocked on synchronization state copied from the parent:

| Where the main thread is stuck | Dumps | Cause | Fixed by |
| --- | --- | --- | --- |
| `pthread_cond_signal` in `NodePlatform::PostTaskOnWorkerThreadImpl` | 34 | The worker-queue condition variable still counts the parent's 4 `node-V8Worker` threads as waiters, so glibc's signal waits for waiters that will never respond. Callers: Maglev/TurboFan jobs (14), parallel scavenge (12), ArrayBuffer sweeper (4), Sparkplug batch compile (3), concurrent marking (1). | Phase 3 (join before the fork, restart after) |
| `NodePlatform::DrainTasks` when the loop empties | 9 | Waits for tasks that were queued to worker threads that don't exist in the child. | Phase 3 |
| `IsolateSafepoint::EnterLocalSafepointScope` in a GC | 2 | Waits for a background thread's `LocalHeap` that was registered in the parent. This is the "stale per-thread state" risk in the plan. | Fork sequence steps 3 and 7 (drain, then assert the local-heap list) |
| SIGSEGV in `uv__threadpool_cleanup` → `uv_thread_join`, from `process.exit()` | 10 of 10 in a standalone repro ([`spike/exit-crash.js`](spike/exit-crash.js)) | libuv joins the parent's pool threads at exit. Its own `pthread_atfork` handler only resets the once-guard, not `nthreads` or `threads`. | Phase 2 (`uv_threadpool_stop()`) |

`--single-threaded` doesn't avoid the problem. It stops concurrent compilation, so natural tier-up reached TurboFan in all 6 children that finished, but V8 still posts parallel scavenge jobs and Node still drains at exit. It also makes GC as slow in the master (27.7 s for 1,000 GCs) as in a naive child, which accounts for the 3.2× child slowdown (about 27.8 s against 8.5 to 8.9 s in the multi-threaded master). The child loses the parallel GC helpers.

Whether a child hangs depends on the state of the condition variable at the moment of the fork, so it's nondeterministic. One in 32 start-time children also hung after its first response.

### Worker start time

The master loads the app and binds the socket once. Each run measures cold boot as `spawn(node coldboot.js)` to the first HTTP response, with the same pre-bound socket inherited as fd 3, and fork as the `fork()` call to the first response from that child. 30 measured runs each, after 2 warm-up runs, warm page cache, arm64.

| App | Cold boot, median (p10 to p90) | Fork, median (p10 to p90) | Ratio | `fork()` call |
| --- | --- | --- | --- | --- |
| Minimal HTTP server | 19.7 ms (19.0 to 20.5) | 2.8 ms (2.6 to 3.1) | 14% | 0.25 ms |
| 2,000-module synthetic app (master load 441 ms) | 364 ms (356 to 379) | 4.1 ms (4.0 to 4.7) | **1.1%** | 1.07 ms |

The proposed threshold is at most 10% of cold boot on the reference app. The synthetic app clears it comfortably. The minimal app doesn't, which is expected: it has nothing to preload, and 2 to 3 ms is mostly fork, page faults and the first request. Two caveats:

- The forked children ran no GC before their first response.
- The fork path doesn't yet include the thread stop and restart that a safe fork needs, so these numbers are a lower bound. The plan's 50 ms fork-pause budget leaves plenty of room.

### Other findings for later phases

- **`process.pid` is stale in the child.** Node caches it at bootstrap, so the child reports the master's PID. The harness overrides it in the child. This belongs with the `afterFork` duties in Phase 4.
- **Siblings share random streams.** `Math.random()` and `crypto.randomUUID()` were **identical across all sibling children**. `randomUUID` is served from a pre-filled entropy cache. `crypto.randomBytes()` differed: OpenSSL reseeds when the PID changes. This confirms the plan's reseed step and adds Node's UUID cache to it.
- **libuv pool after fork:** libuv's existing `pthread_atfork` child handler resets the once-guard, so the pool starts lazily in the child. Async fs, crypto and zlib worked in every child that got that far. But the stale thread array causes the exit crash above.
- **`uv_loop_fork()` worked** in every child. The inherited listen socket was re-registered without any action on our side.

## Plan claims checked against the v26.13.1 source

| Plan claim | Finding |
| --- | --- |
| The fork-optimization flag is set in `common.gypi` | **Differs.** It's `v8_enable_private_mapping_fork_optimization` in `tools/v8_gypfiles/features.gypi`: 1 on Linux and OpenHarmony, 0 elsewhere. It defines `V8_ENABLE_PRIVATE_MAPPING_FORK_OPTIMIZATION`, which calls `madvise(MADV_DONTFORK)` on V8's mmaps in `deps/v8/src/base/platform/platform-posix.cc`. Phase 1 should patch `features.gypi`. |
| Only the forking thread survives, so the child has no heap with the flag on | Confirmed: children of stock Node SIGSEGV. |
| libuv pool: new stop and start API; reset the init guard | Partly exists already. `init_once` registers `pthread_atfork(NULL, NULL, reset_once)`, so the guard is already reset in the child and the pool restarts lazily, discarding the mutex, condition variable and queue. `uv__threadpool_cleanup()` already contains the post-exit-message and join logic that `uv_threadpool_stop()` needs. The slow-I/O queue (`slow_io_pending_wq`) exists as the plan describes. |
| Node platform: worker task runner with drain and shutdown, delayed-task scheduler thread | Confirmed in `src/node_platform.cc`: `WorkerThreadsTaskRunner::BlockingDrain()` and `Shutdown()`, and a `DelayedTaskScheduler` thread with its own uv loop. Default pool size is 4 (`--v8-pool-size`). `DrainTasks` blocks only on "outstanding" (user-blocking) tasks (FIXME 54918). |
| Inspector signal thread and tracing agent are the auxiliary threads | The `SignalInspector` thread starts by default; `--disable-sigusr1` exists. No tracing thread runs unless tracing is enabled. These were the only threads observed besides the platform and pool threads. |
| `uv_loop_fork()` is experimental | Confirmed in the libuv 1.52.1 docs. It also has a `TODO`: io_uring submission and completion entries in flight at fork are lost, so the master must have no io_uring work in flight. libuv uses io_uring for epoll batching by default, while SQPOLL file I/O needs `UV_USE_IO_URING=1`. |

## x64 results

The same patched build and suite ran on linux/amd64 under Docker Desktop's emulation on the arm64 host. These are correctness results only; emulated timings aren't comparable.

- **Negative control:** the stock x64 binary has 41 `MADV_DONTFORK` mappings, and 2 of 2 children SIGSEGV. The patched build has 0.
- **Same failure pattern as arm64:** 31 of 40 children hung (13 of 20 with `_exit()`, 8 of 10 with `process.exit()`, 10 of 10 with natural exit). The 2 that finished with `process.exit()` died with SIGSEGV at exit. Every child that reached the GC test ran 1,000 GCs with the heap intact. `--single-threaded` hung 10 of 10.
- **TurboFan can't be tested under emulation.** Even in the unforked master, forced optimization leaves the function interpreted (status 65), and natural tier-up stops at Maglev. This is an emulator limit, not a fork effect. JIT-after-fork on x64 needs native x64 hardware.

## Reproducing

```sh
docker build -t nf-build:arm64 docker/
docker volume create nf-build-arm64
# Build (src tarball in build/src, verified against SHASUMS256.txt)
docker run --rm -e JOBS=4 -v nf-build-arm64:/build -v $PWD/build/src:/src:ro \
  -v $PWD/patches:/patches:ro -v $PWD/docker:/scripts:ro nf-build:arm64 /scripts/build-node.sh
# Correctness suite and start time
docker run --rm --cap-add=SYS_PTRACE --security-opt seccomp=unconfined -v nf-build-arm64:/build \
  -v $PWD/spike:/spike -v $PWD/docker:/scripts:ro nf-build:arm64 /scripts/run-spike.sh /scripts/correctness-suite.sh
docker run ... /scripts/run-spike.sh bash -c 'node $FLAGS master.js starttime --app big --runs 30'
```

Raw results, including the gdb dumps of every hang, are in `spike/results/`. Building in the 8 GB Docker VM runs out of memory on V8's Turboshaft files at `-j8` and `-j4`, so `build-node.sh` runs `make -k -j4` and then a serial pass.
