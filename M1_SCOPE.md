# M1 scope: safe fork (Phases 1 to 3)

**Status: gate passed on linux/arm64, Nov 19, 2026.** See "Gate result" at the end.

Nov 19, 2026 · pinned Node v26.13.1 · based on the Phase 0 results in `SPIKE_RESULTS.md` and a read of the v26.13.1 source

**M1 gate (from PLAN.md):** the upstream libuv and Node test suites pass on the patched build; the master is provably single-threaded at every fork; all correctness tests pass.

## What the source changes about the plan

Reading `deps/uv/src/threadpool.c` and `src/node_platform.cc` simplifies Phase 3 and adds two items to Phase 2.

1. **Queued tasks don't need draining, only running ones.** When the worker queue is stopped, `TaskQueue::BlockingPop()` returns null even if tasks are queued, so each worker finishes its current task and exits. Queued tasks stay in the queue. Both processes keep a copy of the queue, and each process's restarted workers run them against that process's own heap copy, which is what that process's V8 expects. Correctness therefore only requires joining. Fork-sequence steps 1 and 2 (settle the GC, flush the compiler queues) become ways to shorten the join, measured in M2, rather than safety requirements.
2. **"For every registered isolate" reduces to one shared runner.** `WorkerThreadsTaskRunner` is per process and shared by all isolates. Per-isolate foreground tasks and delayed tasks use the main uv loop, which `uv_loop_fork()` already handles. `PrepareFork()` and `AfterFork()` therefore act on one runner, and refusing to fork when more than one isolate exists is a Phase 4 check.
3. **The delayed-task scheduler must export its timers, not drop them.** Its `Stop()` currently destroys pending delayed tasks. The new stop path returns (task, remaining delay) pairs, joins the thread, closes its loop, and re-posts the pairs to a fresh scheduler in each process.
4. **`NumberOfWorkerThreads()` counts the scheduler thread** (`threads_.size()` is 5 by default, not 4). The count must stay constant while threads are stopped.
5. **The inspector signal thread has no stop path.** It's a detached thread blocked in `uv_sem_wait`. The plan's master startup already says to disable it, so M1 requires `--disable-sigusr1` in the master and relies on the thread-count assertion to catch violations. Restarting it in children is out of M1 scope. No tracing thread runs unless tracing is enabled, so forking with tracing on is refused.
6. **libuv: `uv_threadpool_start()` must not re-register `pthread_atfork`.** `init_once()` registers the handler on every initialisation. After 1,000 stop/start cycles that's 1,000 registered handlers, and handlers can't be removed. Registration moves behind its own once-guard.
7. **libuv: "busy" includes finished work whose callback hasn't run yet.** Completed work sits on the loop's `wq` until its done-callback runs. If the process forks then, the callback (for example a `fs.readFile` completion) runs in both processes. `uv_threadpool_stop()` is global and can't see per-loop queues, so the fork sequence also checks that the loop's `wq` is empty, along with in-flight io_uring entries, which `uv_loop_fork()` drops.

## Work items

### Phase 1: build configuration and CI

- [x] `0001` patch: `v8_enable_private_mapping_fork_optimization` off, in `tools/v8_gypfiles/features.gypi`
- [x] Patch-series workflow: `build/src/node-v26.13.1` is a git tree (base commit = pristine tarball on branch `v26.13.1-base`, work on `fork-patches`); `patches/node/` is `git format-patch` output; `docker/build-node.sh` syncs the tree into the build volume by content
- [x] Container build scripts: release build, and a heap-verification build (`CONFIGURE_FLAGS=-Dv8_enable_verify_heap=1`, volume `nf-build-arm64-verify`; a full debug build is too slow in the 8 GB Docker VM)
- [x] libuv suite (`docker/libuv-tests.sh`, runs as non-root from the source root): upstream libuv v1.52.1 (whose `src/` matches Node's `deps/uv/src` for the thread pool) plus the libuv patches, built with CMake, running `uv_run_tests`. Result: pristine 507 of 507, patched 512 of 512 (the 5 extra are the new thread pool tests)
- [x] Node suite (`docker/node-tests.sh`; results in `build/results-m1/`): `tools/test.py` on the patched build and on the official v26.13.1 binary over the same test tree. "Pass" means no test fails on the patched build that passes on stock, so environment-specific failures in Docker don't count against us. Result: patched 7,507 ok / 1 not ok, stock 7,504 ok / 4 not ok. The one patched failure (`test-net-boundsocket`, expects `EACCES` binding a low port; Docker allows it) also fails on stock. Stock additionally fails the two new fork tests (no `fork` binding) and `test-process-config` (its config differs from the tree's). cctest: 287 of 287 pass.
- [x] CI hosting: local Docker scripts (decided)

### Phase 2: libuv thread pool stop and start

- [x] `uv_threadpool_stop()`: return `UV_EBUSY` if the main queue or the slow-I/O queue has queued work or any thread is running work; otherwise post the exit message, join, free the thread array, destroy the mutex and condition variable, and reset the init guard. Shares code with `uv__threadpool_cleanup()`.
- [x] `uv_threadpool_start()`: eager start; lazy start keeps working
- [x] `pthread_atfork` registered once (item 6); the child handler also forgets the parent's thread array, which fixes the `process.exit()` crash after a bare fork
- [x] Documented as loop-thread only and experimental (in `uv.h`)
- [x] libuv tests (`patches/libuv/`; 0 failures in 2,000 repeated runs): stop when idle, stop when busy (`EBUSY`), restart and run work, 1,000 stop/start cycles, and stop then fork then use the pool in both processes

### Phase 3: Node platform stop and start

- [x] `WorkerThreadsTaskRunner::StopThreads()` and `StartThreads()`: retire workers with exit requests on the queue (each finishes its current task), join them, keep queued tasks; restart with the same count. A deadline on the join backs the stop out with `UV_ETIMEDOUT` rather than deadlocking on a task that waits for the main thread
- [x] `DelayedTaskScheduler`: export and import of pending delayed tasks with their remaining delay (item 3)
- [x] `NodePlatform::PrepareFork()` and `AfterFork()` (the same work in both processes, so no `is_child` argument)
- [x] `NumberOfWorkerThreads()` constant across the stop (item 4)
- [x] Auxiliary threads: the fork refuses with `UV_EAGAIN` while any other thread exists, which covers the inspector signal thread (so `--disable-sigusr1` is required), tracing and `worker_threads` (item 5)

### Test hook (needed for the gate, ahead of Phase 4)

The gate needs real forks, so M1 includes a minimal internal binding: `forkForTesting()`, available only with `--expose-internals`. It runs `PrepareFork()`, stops the libuv pool, counts `/proc/self/task`, checks the loop's `wq` (item 7), forks, and then runs `uv_loop_fork()` and `AfterFork()`. Phase 4 replaces it with the real binding, hooks and JS surface.

### Correctness tests at the M1 gate

Fork smoke, GC after fork (1,000 GCs, with `--verify-heap` on the verification build), JIT after fork (natural tier-up, deopt and re-optimize), thread pool after fork, delayed tasks, `EBUSY` when pool work is pending, and the single-thread assertion at every fork. A short fork storm reuses the spike harness. The 10,000-cycle storm is the M2 gate.

## Decisions (Nov 19, 2026)

1. **CI hosting: local Docker scripts.** Builds and suites run through `docker/` scripts on the development Mac (linux/arm64 native, x64 under emulation). Hosted CI can wrap the same scripts later.
2. **The three correctness rows that depend on Phase 4 move to the M2 gate:** hooks, refusing to fork with a live `worker_threads` worker, and RNG reseeding.

## Gate result (Nov 19, 2026, linux/arm64)

| Gate item | Result | Evidence |
|---|---|---|
| Upstream libuv suite | Pass: patched 512 of 512 (pristine 507 of 507; the 5 extra are the new thread pool tests) | `build/results-m1/final.log` (the `.tap` files in `build/libuv/` are from the earlier run with the wrong working directory) |
| Upstream Node suite | Pass: no test fails on patched that passes on stock. Patched 7,507 ok / 1 not ok; stock 7,504 ok / 4 not ok. The shared failure is `test-net-boundsocket` (Docker allows low ports) | `build/results-m1/node-tests-*.tap` |
| cctest | 287 of 287, including the 6 new `PlatformForkTest` cases | `build/results-m1/cctest.out` |
| Single-threaded at every fork | Enforced: `forkForTesting()` refuses with `UV_EAGAIN` unless `/proc/self/task` settles to 1. No refusals in 245 forks across the M1 runs. The refusal path is tested (inspector thread, live Worker) | `test-internal-fork-refusals.js` |
| Fork smoke, thread pool, delayed tasks, `EBUSY` | Pass | `test-internal-fork.js` (50 repeats), cctest |
| GC after fork, 1,000 GCs | Pass: 40 of 40 children, GC time equal to the master control | `spike/results/m1-correctness-*-arm64.json` |
| GC after fork with `--verify-heap` | Pass: 5 of 5 children (3 hard exit, 2 `process.exit`), 1,000 GCs each with full heap verification, 193–199 s against 192–194 s for the unforked master control. `test-internal-fork.js` also passes 3 of 3 under `--verify-heap` | `spike/results/m1-verify-*.json`, `build/results-m1/verify-heap.log` |
| JIT after fork | Pass: natural TurboFan tier-up in about 1 ms, Maglev, deopt and re-optimize, in every child | same JSON |
| Short fork storm | 200 of 200, fork call median 1.63 ms, fork to first response median 4.73 ms vs 366.67 ms cold boot | `spike/results/m1-storm-*.json` |

Notes:

- The first `--verify-heap` attempt hit the harness's fixed 120 s `/selftest` timeout. gdb showed the main thread inside `HeapVerification::Verify()` and the workers idle: slow, not hung. `master.js` now takes `--selftest-timeout`.
- x64 was not rerun for M1: under emulation TurboFan doesn't run even without a fork (see `SPIKE_RESULTS.md`). It needs native x64 hardware.
- Still open for M2 (Phase 4): `process.pid` is stale in children, and siblings share `Math.random()` and `crypto.randomUUID()` streams (`distinctMathRandom: 1` in every run above).
