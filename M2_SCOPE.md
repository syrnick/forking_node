# M2 scope: usable fork (Phase 4)

Nov 20, 2026 · pinned Node v26.13.1 · builds on `M1_SCOPE.md`

**M2 gate (from PLAN.md, with the rows moved from M1):** the 10,000-cycle fork storm and the sanitizer runs are clean; the fork pause is within budget; the hooks, `worker_threads` refusal and randomness correctness tests pass.

## Decisions (Nov 20, 2026)

1. **API: `node:fork`, behind `--experimental-fork`.** Without the flag the module can't be required and stock behaviour is unchanged. The flag also stops the inspector signal thread from starting, so masters don't need `--disable-sigusr1`.
2. **Pre-fork GC is on by default.** `fork()` means `fork({ gc: true })`, which runs fork-sequence steps 1 and 2 (full GC and sweeping, then flushing the compiler queues). `fork({ gc: false })` skips them. The pause is measured both ways and broken down by step. The default is easy to change later.
3. **Sanitizers: the gate requires clean AddressSanitizer runs.** ThreadSanitizer is best effort. Node's `configure` supports `--enable-asan` but has no TSan option, so a TSan build is wired by hand. Its runtime also has a background thread that the single-thread check would have to allow. If that doesn't work, the reason is recorded and TSan moves to a later milestone.

## What the source changes about the plan

1. **Math.random needs a V8 change.** Each native context keeps Math.random's xorshift state plus a 64-entry cache. When that state is reset, it reseeds from the isolate's `random_number_generator()`, which every child copies from the master. Resetting the contexts therefore isn't enough on its own: the isolate's generator must be reseeded first, from fresh entropy. Node registers OpenSSL as V8's entropy source, and OpenSSL reseeds itself after a fork. Neither step is reachable through V8's public API (`MathRandom::ResetContext`, `Heap::native_contexts_list`), so M2 adds a small V8 patch. When `--random-seed` is set, children stay deterministic, which is what that flag asks for.
2. **The local-heap check needs the same V8 patch.** V8 keeps its list of `LocalHeap`s privately (`IsolateSafepoint::IterateLocalHeaps`). The patch exposes a count, and the fork requires it to be exactly 1 (the main thread).
3. **Several JS-side RNG caches.** `crypto.randomUUID()` reads from a 128-UUID buffer and `crypto.randomInt()` from a 6 KB buffer. Children inherit both buffers already filled. `lib/internal/crypto/random.js` already clears them when a snapshot is built; the child runs the same reset. OpenSSL's own generator reseeds after a fork, which matches the Phase 0 result that `randomBytes` already differed between children.
4. **`process.pid` only needs redefining.** It's a data property set once at bootstrap (`node_process_object.cc`), and `READONLY_PROPERTY` marks it read-only but leaves it configurable, so the child redefines it natively right after the fork. (An earlier draft of this scope said it was non-configurable; the source says otherwise.) `process.ppid` is already a live getter.
5. **io_uring needs no extra guard.** In libuv 1.52.1, file-system calls only go through io_uring on a loop configured for SQPOLL, which Node never does. They use the thread pool instead, which the fork already stops (M1 item 7). The epoll batching ring is rebuilt by `uv_loop_fork()`.
6. **Other isolates.** The fork refuses if the platform has more than one registered isolate, which covers `worker_threads`. It also refuses if the inspector is active (`inspector.open()`, `--inspect`). The thread check already catches both, because they start threads, but the explicit checks give clearer errors.
7. **Debug builds abort on a failed pre-fork check.** The thread count and local-heap count are fatal (`CHECK`) in debug builds and return an error in release builds, as Phase 4 specifies.

## Work items

### V8 patch (`0007`)

- [x] `v8::Isolate::PrepareForFork(bool collect_garbage)`: optionally run a full GC and finish sweeping, then flush the TurboFan and Maglev queues (drop queued jobs and wait for running ones)
- [x] `v8::Isolate::GetLocalHeapCount()` for the pre-fork check
- [x] `v8::Isolate::ReseedRandomNumberGenerators()`: reseed the isolate's generator from the entropy source (unless `--random-seed` is set), then reset Math.random in every native context

### Node binding and flag

- [x] `--experimental-fork` (per process): gates `node:fork` and disables the inspector signal thread
- [x] `internalBinding('fork').fork(options, stats)` runs the full fork sequence in one call:
  1. pre-checks: main thread, one isolate, inspector off
  2. `PrepareForFork(gc)`
  3. platform stop
  4. pool stop and work-callback check
  5. thread count and local-heap count
  6. `fork()`
  7. restart in both processes
  8. in the child only: `uv_loop_fork()`, reseed V8's generators, update `pid`
- [x] Per-step timings in `stats`, covering the pre-fork GC, platform stop, pool stop, checks, `fork()` and restart
- [x] `forkForTesting()` becomes a thin wrapper over the same code, or is removed, so the M1 tests keep working

### JS surface (`lib/fork.js`)

- [x] `fork({ gc = true, timeout = 1000 } = {})` returns the child's PID in the parent and 0 in the child. Refusals throw a `SystemError`-style error with the libuv code (`EBUSY`, `EAGAIN`, `ETIMEDOUT`, `ENOTSUP`).
- [x] `beforeFork(fn)` and `afterFork(fn)`: run once per fork, in registration order. `beforeFork` runs in the parent before the native call, and if it throws, nothing is forked and the error propagates. `afterFork` runs in the child after the internal reset (pid, RNG caches), and if it throws, `fork()` throws in the child. Calling `fork()` from inside a hook throws.
- [x] In the child, before any hook: reset `process.pid` and the crypto RNG caches
- [x] Docs (`doc/api/fork.md`), plus whatever the builtin-module and doc tests in the Node suite require

### Tests

- [x] `test/parallel/test-fork-*.js`: module hidden without the flag; hooks (order, run once, throwing `beforeFork` aborts cleanly, throwing `afterFork`, re-entrancy); refusals (live `worker_threads` worker, `inspector.open()`, pending pool work, non-main thread); randomness (`Math.random`, `randomUUID`, `randomInt`, `randomBytes` all differ across three siblings and from the parent; `--random-seed` stays deterministic); `process.pid`; `gc: false`
- [ ] cctest for the V8 additions where practical
- [x] Node suite: patched vs stock comparison, as in M1

### Gate runs

- [x] Harness: `master.js --fork-impl api` (uses `node:fork`). The storm mode runs N cycles, and each child does GC, JIT and I/O before exiting. After each cycle the master checks its own thread count, file descriptor count and zombie count, and a 10 s watchdog with a gdb dump guards every child.
- [x] 10,000-cycle storm, release build, `gc: true` (default) and `gc: false`
- [x] Fork pause per step on the 2,000-module app, with and without GC, against the 50 ms budget
- [x] AddressSanitizer build (`--enable-asan`, volume `nf-build-arm64-asan`): the M2 JS tests, the fork smoke test and a storm. The storm length depends on ASan speed, aiming for 10,000.
- [x] TSan best effort: hand-wired build, smoke and storm
- [x] Correctness runs from M1 repeated through the public API, and with `--verify-heap`

## Out of scope for M2

- The master's control channel, respawn and the server manager are Phase 5. The plan's step 10 "close the master's control channel" has nothing to close yet.
- `performance.timeOrigin` and `process.uptime()` in a child still count from the master's start. These are recorded as known behaviour, and whether to reset them is a Phase 5 question.
- V8's string hash seed is shared by all children and can't change once the heap exists. This is recorded as a known limit (hash-flooding resistance is per master, not per worker).

## Results so far (Nov 20, 2026, linux/arm64, release build)

**Fork pause, 2,000-module app, 100 forks each** (`spike/results/m2-gc-{true,false}-starttime-big-arm64.json`). Budget 50 ms.

| median (p90) ms | `gc: true` (default) | `gc: false` |
|---|---|---|
| V8 prepare (GC, sweep, compiler flush) | 11.5 (13.4) | 0.01 |
| platform stop | 0.15 | 0.15 |
| pool stop + checks | 0.04 | 0.03 |
| `fork()` | 0.9 | 1.2 |
| restart | 0.26 | 0.25 |
| **total pause** | **12.9 (14.8)** | **1.6 (1.9)** |
| fork to first response | 16.9 | 5.3 |

**Correctness through `node:fork`** (`m2-correctness-*.json`): 10 hard-exit and 5 `process.exit` children, 1,000 GCs each: all pass, no hangs; `Math.random`, `randomBytes` and UUIDs distinct in every child.

**10,000-cycle storms**, 4 children at a time, each doing 20 GCs, JIT to TurboFan and I/O, then SIGKILL:

| run | failures | fork pause median / max | notes |
|---|---|---|---|
| `gc: true`, run 1 (alongside the ASan build) | 1 incident (5 rows) | 20.8 / 3,193 ms | at cycle 4,416 one request timed out after 10 s and the batch's 4 children were counted as unanswered. The VM was swapping (ASan compile); the same moment shows a 3.2 s fork call. The dumped children were idle in `epoll_pwait`, not in fork code. Saved as `*.run1.json`. |
| `gc: false` | 1 transient | 1.2 / 13.5 ms | at cycle 580 the master had 21 fds instead of 20 for one check, back to 20 afterwards: a just-closed client socket. The harness now rechecks after 200 ms and logs these separately. |
| `gc: true`, rerun on an idle VM, with request tracing | **0** | 18.8 / 39.0 ms | 10,000 TurboFan children, 10,000 distinct `Math.random`, master threads/fds unchanged, no zombies |

**Sanitizer build notes:** GCC 13 can't link V8 with `--enable-asan` (`... defined in discarded section ... .LASAN0`, a GCC ASan/COMDAT problem). The ASan build uses clang, as Node's own ASan CI does. clang-18 isn't enough: V8 14.6 uses class template argument deduction for alias templates (`turboshaft/wasm-shuffle-reducer.cc`), which clang supports from 19. The image installs clang-20 and `libclang-rt-20-dev` (`CC=clang-20 CXX=clang++-20`).

## AddressSanitizer results (Nov 20, 2026, linux/arm64, clang-20, `--enable-asan`)

`ASAN_OPTIONS=detect_leaks=0:log_path=/spike/results/asan/asan`, so every report from the master or any child lands in its own file. Leak detection is off as in Node's ASan CI: the build's own `node -p` check reports a 24-byte leak from OpenSSL's one-time config init (`ossl_init_config_settings` under `node::InitializeOncePerProcess`), which stock Node has too.

| run | result |
|---|---|
| fork tests (7 tests x 5 repeats) | 35/35 ok |
| related tests | 12 ok; the same 3 doctool environment failures as the release build |
| correctness, 10 hard-exit + 5 `process.exit` children, 1,000 GCs each | 15/15 pass, all randoms distinct |
| storm, `gc: true`, 10,000 cycles | 0 failures, 91 min; pause median 35.7 ms, max 118.9 ms |
| storm, `gc: false`, 10,000 cycles | 0 failures, 77 min; pause median 6.0 ms, max 19.2 ms |
| ASan reports (files under `spike/results/asan/`) | **none** |

Master threads, fds and zombies stayed at baseline in both storms. ASan's master RSS is about 630 MB from the start; with `gc: false` it ended at 624 MB, with `gc: true` at 828 MB (not investigated; likely the GC per fork feeding ASan's free-memory quarantine, since the release build's master ends lower than it starts in both modes).

## ThreadSanitizer, best effort (Nov 20, 2026, linux/arm64, clang-20)

**Build.** `CC=clang-20 CXX=clang++-20`, with `CFLAGS`, `CXXFLAGS` and `LDFLAGS` set to `-fsanitize=thread` (volume `nf-build-arm64-tsan`). V8's own TSan mode (`-Dtsan=1`, `V8_IS_TSAN`) doesn't build on arm64: the TSan store/load call descriptors only exist for x64 (`interface-descriptors-x64-inl.h`), so `interface-descriptors.cc` fails to compile. The arm64 build therefore instruments all of Node's and V8's C++ code (GC and platform threads, libuv, the fork path) but not the memory accesses of JIT-generated code.

**Fork check.** The TSan runtime starts a background thread on the first `pthread_create()` and keeps it. In the probe that thread showed as a second `node-MainThread` (it inherits the creating thread's name), and `fork()` was refused with `EAGAIN` (other threads). Patch `0010` makes TSan builds alone skip one thread that carries the main thread's name. TSan's fork interceptor handles its own thread.

**Reports without suppressions.** 24 data races in the fork tests, none with a fork-related frame: V8's parallel scavenger (`Scavenger::ScavengeObject`, `ScavengerJobTask::ProcessItems`, `ScavengePage`), page allocation (`MemoryAllocator::AllocatePage`, `MemoryChunk::MemoryChunk`, `PagedSpaceBase::TryExpand`), and OpenSSL's DRBG writing a typed array (`drbg_ctr_generate`). The same scavenger races appear in a script that never forks (`build/results-m2-tsan/nofork/`, exit 66). These are what `V8_IS_TSAN` would annotate. They're suppressed in `docker/tsan-suppressions.txt`; TSan needs `llvm-symbolizer` (package `llvm-20`) for suppressions to match.

| run (suppressions on) | result |
|---|---|
| fork tests (7 tests x 3 repeats) | 21/21 ok, no TSan reports |
| related tests | 12 ok; the same 3 doctool environment failures |
| storm, `gc: true`, 100 cycles (`--storm-deadline 60000`) | 0 failures, no TSan reports; about 3 s per cycle, pause median 202 ms |
| storm, `gc: true`, 1,000 cycles | 0 failures, no TSan reports; 49 min; pause median 195 ms, max 280 ms; 1,000 TurboFan children, 1,000 distinct `Math.random` |
| storm, `gc: false`, 1,000 cycles | 0 failures, no TSan reports; 51 min; pause median 8.9 ms, max 16.5 ms; 1,000 TurboFan, 1,000 distinct |

Harness changes for TSan: the per-batch answer deadline is configurable (`--storm-deadline`; a 4-child batch takes about 12 s under TSan, more than the 10 s default). The master's child-process check ignores TSan's `llvm-symbolizer` helper, which the runtime keeps as a child once it has symbolized a stack (a suppressed race included). The storm report lists it under `sanitizerHelpers`. At 3 s per cycle a 10,000-cycle TSan storm would take 8 h per mode, so the TSan storms run 1,000 cycles each.

## Node suite, patched vs stock (Nov 20, 2026, linux/arm64, release build with `0001`-`0010`)

Suites `default pummel addons js-native-api node-api`, run as an unprivileged user, as in M1 (`build/results-m2/node-tests-*.tap`).

- **Patched:** 7,512 ok, 1 not ok (`test-net-boundsocket`, which fails on stock too: Docker lets an unprivileged user bind low ports).
- **Stock:** 7,503 ok, 10 not ok: `test-net-boundsocket`, the 7 fork tests (no `node:fork`, no `internalBinding('fork')`), `test-process-config` (the build config differs), and `test-process-env-allowed-flags-are-documented` (the shared tree's `doc/api/cli.md` documents `--experimental-fork` as allowed in `NODE_OPTIONS`, and the stock binary doesn't have it).
- **cctest (patched):** 287/287.
- Nothing fails on the patched build that passes on stock.
- The 3 doctool tests that failed in the M2 related-test runs (`test-doc-api-json`, `test-make-doc`, `test-deprecation-codes`) fail on stock too: `out/doc` isn't built and the `unified` package isn't installed. They aren't in the default suites.

## `--verify-heap` correctness through `node:fork` (Nov 20, 2026, linux/arm64)

Volume `nf-build-arm64-verify` (`-Dv8_enable_verify_heap=1`), rebuilt with patches `0001`-`0011`. The first attempt was stopped: the build predated `0011`, and the harness had already moved to `ForkedChild`, so the run would have measured the wrong API. `0012` (CA loader join) isn't in this build; the harness doesn't load `tls`.

| run | result |
|---|---|
| 3 children, 1,000 GCs each under `--verify-heap`, hard exit | 3/3 pass (185-230 s per child), graph and survivors intact, TurboFan reached, distinct `Math.random`, `randomBytes`, UUIDs |
| 2 children, same, `process.exit` | 2/2 pass |

## Gate result: **M2 passed, Nov 20, 2026, linux/arm64**

| gate row | result |
|---|---|
| 10,000-cycle fork storm clean | `gc: true` and `gc: false`, release build: 0 failures (the `gc: true` rerun on an idle VM; the first run's single batch timeout was VM swapping during the ASan compile, see "Results so far") |
| sanitizer runs clean | AddressSanitizer: fork tests, correctness and both 10,000-cycle storms with no reports. ThreadSanitizer (best effort): fork tests and two 1,000-cycle storms with no reports beyond V8 heap and OpenSSL races that also occur without forking (suppressed, listed above) |
| fork pause within budget (50 ms) | 2,000-module app: median 12.9 ms, p90 14.8 ms with the default pre-fork GC; 1.6 ms without. Storm maximum on an idle VM: 39 ms |
| hooks, `worker_threads` refusal, randomness | `test-fork-hooks`, `test-fork-refusals`, `test-fork-random` pass (20 repeats, release; 5 repeats under ASan; 3 under TSan) |
| (carried) Node suite | patched 7,512 ok / 1 not ok, the same `test-net-boundsocket` that fails on stock; nothing fails on patched that passes on stock |
| (carried) verify-heap | 5/5 above |

Not done: a cctest for the V8 additions (exercised end to end instead), and the gate runs on linux/x64 (the x64 host became available during M2; its release build and the fork tests are part of A0's follow-up).

## Found after the gate (Nov 21, 2026, application track)

Two runtime bugs in the M2 fork path turned up in A1/A3 and are fixed in later patches. Neither showed in the M2 storms, whose children run a workload before exiting:

- **`0012`:** `require('tls')` starts a CA-loading thread that is joined only at exit; a forked child crashed (SIGSEGV) joining its parent's thread. `fork()` now joins it first.
- **`0013` (libuv `0002`):** a fork from inside an I/O callback left the child's `uv__io_poll()` dispatching the parent's epoll batch with the parent's epoll fd. A stale `EPOLL_CTL_DEL` could remove the restarted platform scheduler's wakeup fd from its epoll set, hanging the child at exit, and the child could dispatch the parent's ready events. libuv test `fork_in_io_callback` (fails before, passes after; full libuv suite 513/513) and `test-fork-in-io-callback.js` (hung 10/10 before, 20/20 pass after).

Rerun on the fixed build (Nov 21): the 10,000-cycle `gc: true` storm passed with 0 failures (`A3_SCOPE.md`).
