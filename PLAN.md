# Fork-based Node.js workers: implementation and testing plan

Nov 19, 2026 · Alex

Source doc: https://claude.ai/artifact/81SrFe4rgXtMj6G5L8rX4P

## Handoff notes

- Start with Phase 0 (the feasibility spike). Do not begin Phases 1 to 6 until the M0 gate passes.
- The plan targets Linux x64. If the development machine is macOS, do all builds and tests in a Linux container or VM.
- Claims about Node's platform internals, the libuv thread pool source and V8 threading come from a design discussion and are unverified. Check each against the pinned release's source before relying on it, and record what differs.
- The four open questions under "Risks and open questions" are undecided. Ask before assuming an answer, starting with which Node LTS release to pin.
- **Pinned release (decided Nov 19, 2026): Node.js v26.13.1 "Lithium"**, the current Active LTS (Active LTS since Oct 28, 2026; v24 entered maintenance Oct 20, 2026). It bundles V8 14.6.202.34-node.40 and libuv 1.52.1. Source tarball: `https://nodejs.org/dist/v26.13.1/node-v26.13.1.tar.xz`, verified against the release's `SHASUMS256.txt`.
- Phase 0 results and the source checks of the platform claims are in `SPIKE_RESULTS.md`. One correction already applies to Phase 1: the build flag is in `tools/v8_gypfiles/features.gypi`, not `common.gypi`.
- The thresholds in the go/no-go table are proposed starting points, not measured values.

## Summary

We will build a patched Node.js that loads an application once in a master process, binds the listening socket, and then creates workers with a real `fork(2)`. Workers skip module loading and parsing, and share the preloaded heap copy-on-write. The work is four runtime patches plus a small server manager, and it starts with a feasibility spike that can end the project early.

The plan targets Linux x64 only. macOS and Windows keep the existing `cluster` behaviour.

**What we expect to gain** (each is a hypothesis the test plan measures):

- Worker start drops from a full application boot to roughly the cost of a fork plus thread restart.
- Code, bytecode and immutable data loaded before the fork are stored once for all workers.
- Cheap worker replacement makes short-lived workers practical, which contains slow memory leaks.

**Go/no-go criteria.** The thresholds are proposed starting points, to be adjusted once the baseline is measured.

| Criterion | Proposed threshold | Decided at |
| --- | --- | --- |
| Fork stability | 10,000 fork cycles with forced GC and JIT in each child, zero hangs or crashes | End of spike |
| Worker start time | At most 10% of cold-boot time on the reference app | End of spike |
| Memory per worker (PSS) after 10 minutes of load | At most 70% of the `cluster` baseline | End of phase 5 |
| Throughput and p99 latency | Within 3% of the `cluster` baseline | End of phase 5 |
| Upstream test suites | libuv and Node suites pass on the patched build | End of phase 3 |

## Background

Puma's clustered mode loads the application in a master, binds the socket, and forks workers that inherit both. Stock Node cannot do this: `cluster.fork()` starts a fresh Node process that boots the application again. Five things stand between Node and a real fork.

| Blocker | Why it breaks a fork | Fix in this plan |
| --- | --- | --- |
| V8 heap pages marked `MADV_DONTFORK` | Node's Linux build enables a V8 option that excludes V8-allocated pages from forked children, so the child has no heap ([Node PR 48523](https://scriptagc.wasmer.app/https_github_com/nodejs/node/pull/48523)) | Build with `v8_enable_private_mapping_fork_optimization` off (phase 1) |
| libuv thread pool | Only the forking thread survives; a pool thread mid-task can leave a library lock held forever in the child | New stop and start API; pool is joined before the fork (phase 2) |
| V8 platform worker threads and the delayed-task scheduler thread | Same problem for GC and JIT threads, which Node's platform owns | Drain, join and restart in Node's platform (phase 3) |
| Event loop kernel state | The child inherits the parent's epoll instance and wakeup descriptors | Call `uv_loop_fork()` first thing in the child ([libuv docs](http://docs.libuv.org/en/latest/loop.html)); the docs label it experimental |
| Heap churn after the fork | V8's moving collector and inline caches dirty shared pages over time | Warm up and compact before the fork, refork periodically (phase 6) |

**Prior art.** Alibaba's [Noslate Aworker](https://noslate.midwayjs.org/en/docs/noslate_workers/aworker/intro) forks a warmed seed process, but it gets there by running V8 in single-threaded mode permanently. This plan keeps multi-threaded GC and JIT in workers by stopping threads only around the fork. Puma's [fork-worker mode](https://puma.io/puma/file.fork_worker.html) is the model for periodic reforking, and is itself still marked experimental.

**Why start before the GC is fork-friendly.** Ruby's preforking servers ran in production from 2008 to 2009 onward, about five years before mainline Ruby 2.0 shipped a copy-on-write friendly collector in 2013. Usage came first and runtime support followed.

## Design

One master process owns the preloaded application and the listening socket, and never serves requests. Workers are forked from it and accept connections on the inherited socket. Later, workers can instead be forked from a warmed worker (reforking).

**Master startup**

1. Start Node with the inspector signal thread and tracing disabled.
2. Load all application modules. Module loading uses synchronous file calls, so the libuv pool is not started.
3. Bind and listen on the socket, without accepting.
4. Optionally run warm-up requests in-process so hot functions are compiled.
5. Run the user's `beforeFork` hooks to close database connections, timers and other unshareable handles.

**Fork sequence** (one native call, on the main thread, with no JavaScript running in between)

1. Settle the GC: force a full collection and complete sweeping.
2. Flush the compiler queues so no optimization job is in flight.
3. Drain the platform until no worker task is running.
4. Collect pending delayed tasks from the scheduler thread as (task, remaining time) pairs.
5. Join the V8 platform worker threads and the scheduler thread.
6. Stop the libuv thread pool with the new API. Fail with `EBUSY` if work is pending.
7. Assert the process has exactly one thread (count entries in `/proc/self/task`) and that V8's local-heap list holds only the main thread. Abort the fork if either check fails.
8. Call `fork()`.
9. In the parent: restart both thread sets, re-arm the delayed tasks, record the child PID.
10. In the child: call `uv_loop_fork()`, restart both thread sets, re-arm the delayed tasks, reseed random number generators, close the master's control channel, then run `afterFork` hooks and start accepting.

**Worker lifecycle.** The master respawns workers that exit, replaces them one at a time for a phased restart, and recycles any worker that passes a request-count or memory limit. Workers drain in-flight requests on `SIGTERM` with a timeout.

**What is deliberately not shared.** Anything opened after the fork belongs to one worker. Applications must not hold open connections, file watchers or child processes across the fork; the hooks exist for that.

## Implementation phases

All work is on one pinned Node LTS release, carried as a patch series so it can be rebased onto later releases.

### Phase 0: feasibility spike

Prove that a forked child can run JavaScript, collect garbage and optimize code at all, before writing any clean patches.

- Build Node with the fork optimization flag off.
- Write a throwaway native addon that calls `fork()` and then `uv_loop_fork()` in the child, with thread pools left idle but not joined.
- In the child: serve HTTP on the inherited socket, force repeated full GCs, and run a hot loop until the optimizing compiler kicks in.
- Measure worker start time against a cold boot of the same app.

If children crash or hang in ways that joined threads would not fix, stop here.

### Phase 1: build configuration

- Turn off `v8_enable_private_mapping_fork_optimization` in `common.gypi`.
- Known issue, deferred: the upstream change reported `child_process.spawn` up to about 53 to 61% faster with the flag on, so spawn-heavy applications will regress. This plan does not benchmark or fix it.
- Set up CI that builds the patched Node and runs the upstream test suites. Decided Nov 19, 2026: local Docker scripts for now (see `M1_SCOPE.md`).

### Phase 2: libuv thread pool stop and start

- Add `uv_threadpool_stop()`: return `UV_EBUSY` if either the normal or the slow-I/O queue has queued or running work; otherwise post the exit message, join all threads, free the thread array and reset the init guard.
- Add `uv_threadpool_start()` for eager restart; lazy start on first use continues to work.
- Document both as loop-thread only.
- Add libuv tests: stop when idle, stop when busy, restart and run work, stop and start 1,000 times, stop then fork then use the pool in both processes.

### Phase 3: Node platform stop and start

- Add stop and start methods to the worker task runner in `src/node_platform.cc`, reusing the existing drain and shutdown code paths.
- Add export and import of pending delayed tasks on the scheduler thread, preserving remaining delay.
- Add `NodePlatform::PrepareFork()` and `AfterFork()` that wrap the above for every registered isolate.
- Keep `NumberOfWorkerThreads()` constant across the stop so V8's job sizing does not change.
- Disable or restart the remaining auxiliary threads: the inspector signal watcher and the tracing agent.

### Phase 4: fork binding

- Add an internal binding that performs the full fork sequence from the Design section in one native call.
- Add the pre-fork assertions (thread count, V8 local-heap list) and make them fatal in debug builds, a returned error in release builds.
- Expose a minimal JS surface: `fork()` returning the child PID or 0, and `beforeFork` and `afterFork` hook registration.
- Refuse to fork from a `worker_threads` worker, with the inspector attached, or with other isolates alive.
- Decided Nov 20, 2026 (see `M2_SCOPE.md`): the API is `node:fork` behind `--experimental-fork`; the pre-fork GC (steps 1 and 2) is on by default with `fork({ gc: false })` to skip it; the M2 sanitizer gate requires AddressSanitizer, with ThreadSanitizer best effort.

### Phase 5: server manager

A plain JavaScript package on top of the binding, mirroring Puma's cluster mode.

- Master and worker roles, worker count configuration, a control socket pair per worker created before the fork.
- Respawn on exit, phased restart, graceful shutdown with timeout, heartbeat-based hung-worker detection.
- Recycling limits by request count and by memory.
- Adapters so an existing `http.Server` or framework app can be handed over with a few lines.

### Phase 6: copy-on-write tuning

- Pre-fork warm-up: replay recorded requests in the master, then force a compacting GC.
- Reforking: fork replacement workers from a warmed worker after N requests, following Puma's fork-worker model.
- Experiments, each measured on its own: eager compilation of preloaded code, disabling bytecode flushing, larger young generation to reduce promotion churn, and pinning pre-fork old-space pages against compaction.

## Testing plan

Testing has to answer two separate questions: is a forked worker correct, and does it deliver the gains. Fork bugs are timing-dependent, so correctness relies on volume and sanitizers more than on unit tests.

### Reference setup

- **Applications:** a minimal HTTP server, and one realistic app with a large dependency tree (a framework, an ORM, a validation library) so module loading dominates boot.
- **Baselines:** stock Node with `cluster`, and stock Node as a single process, both on the same release.
- **Load:** a fixed request mix replayed by a load generator, same hardware and kernel for every run.

### Correctness

| Test | What it checks | Pass condition |
| --- | --- | --- |
| Upstream suites | The patches break nothing when no fork happens | libuv and Node test suites pass on the patched build |
| Fork smoke test | Child runs JS, timers, promises, HTTP on the inherited socket | All assertions pass in parent and child |
| GC after fork | Scavenges, full GCs and compaction work in both processes | 1,000 forced GCs each, heap verification on (`--verify-heap` in a debug build) |
| JIT after fork | Baseline and optimizing compilers produce and run code | Hot functions reach the optimizing tier in the child; deopt and re-optimize work |
| Thread pool after fork | Async file, DNS, crypto and zlib work post-fork | Results match a non-forked run |
| Delayed tasks | Tasks pending at fork fire once in each process, on time | Fire counts and timing within tolerance |
| Pre-fork assertions | The guard catches unsafe forks | Fork with pending pool work returns `EBUSY`; fork with a live `worker_threads` worker is refused |
| Hooks | `beforeFork` and `afterFork` order and error handling | Hooks run once, in order; a throwing hook aborts the fork cleanly |
| Randomness | Children do not share RNG streams | `crypto.randomBytes`, `Math.random` and UUIDs differ across siblings |

### Stress and soak

- **Fork storm:** 10,000 fork cycles, each child doing GC, JIT and I/O before exiting. Zero hangs, crashes or leaked threads in the master.
- **Fork under load:** replace workers continuously while the load generator runs for one hour. Zero failed requests attributable to worker replacement.
- **Soak:** 24 hours under load with recycling and reforking on. No growth in master memory, no zombie processes, no descriptor leaks.
- **Sanitizers:** run the smoke and storm tests under ThreadSanitizer and AddressSanitizer builds.
- **Hang detection:** every child gets a watchdog; a child silent for 10 seconds is dumped with `gdb` and counted as a failure.

### Memory sharing

- **Metric:** proportional set size (PSS) and the shared versus private split from `/proc/<pid>/smaps_rollup`. RSS is misleading for forked processes and is not used.
- **Sampling:** at fork, after the first request, then every minute for 30 minutes under load.
- **Reported as:** private memory per worker over time, and total memory for N workers, each against the `cluster` baseline.
- **Page attribution:** use `/proc/<pid>/pagemap` to find which V8 spaces lose sharing first, which directs phase 6.

### Performance

| Measure | Method | Compared against |
| --- | --- | --- |
| Worker start time | Fork call to first successful response | Cold boot to first response |
| Master boot CPU | Total CPU seconds to bring up N workers | N cold boots |
| Fork pause | Time the master spends in the fork sequence, broken down by step | A budget of 50 ms, to be confirmed |
| Steady-state throughput and p50, p99 latency | Fixed load after warm-up | `cluster` baseline |
| First-request latency | Latency of the first 100 requests per new worker | `cluster` baseline |

### Compatibility

- Run the test suites of a few popular native addons and database drivers inside forked workers.
- Publish a fork-safety checklist for application code, modelled on the guidance Ruby servers give: reconnect in `afterFork`, no threads or handles held across the fork.

## Risks and open questions

| Risk or question | Why it matters | How we find out |
| --- | --- | --- |
| V8 keeps per-thread state alive after a job ends | A stale registration for a dead thread hangs the next GC in the child | Phase 0 spike, then the local-heap assertion and the GC-after-fork test |
| Other hidden threads in Node or V8 | Any thread we do not join can hold a lock across the fork | Thread-count assertion before every fork; ThreadSanitizer runs |
| Tasks that repost themselves keep the platform from draining | The fork sequence could stall or time out | Measure drain time in the fork-pause benchmark; add a drain timeout that cancels the fork |
| Memory sharing decays quickly | The memory gain could be small even if start-time gains hold | Memory sharing measurements; phase 6 exists to address it |
| `uv_loop_fork()` is experimental upstream | It may have bugs or change between libuv releases | Fork smoke and storm tests on every rebase |
| Native addons with their own threads | A fork leaves them broken in the child | Compatibility runs; document that such addons must initialize in `afterFork` |
| Slower `child_process.spawn` with the build flag off | Spawn-heavy apps regress | Deferred as a known issue, not benchmarked; a later fix could set the fork behaviour per mapping at runtime instead of at build time |
| Maintenance cost of a private patch series | Every Node release needs a rebase and a full test pass | Keep patches small and isolated; track rebase effort per release |
| Upstream acceptance | libuv and V8 priorities may not include fork support | Treat upstreaming as optional; revisit once there is production data |

**Open questions**

- ~~Which Node LTS release do we pin to?~~ Decided: v26.13.1 (Active LTS), see Handoff notes.
- Is one master with one isolate enough, or do target apps rely on `worker_threads`?
- What is the reference application for the benchmarks?
- Do we need container-aware behaviour, such as memory limits that count shared pages per cgroup?

## Milestones and exit gates

Each milestone ends at a gate. A failed gate stops the work or sends it back, so effort is only committed once the previous risk is retired. Durations are left out until the spike shows how much V8 work is needed.

1. **M0, spike (phase 0).** Gate: a forked child serves requests, survives 1,000 forced GCs and reaches the optimizing compiler; worker start time is measured. Fail means stop.
2. **M1, safe fork (phases 1 to 3).** Gate: upstream libuv and Node suites pass; the master is provably single-threaded at every fork; all correctness tests pass except the hooks, `worker_threads` refusal and randomness rows, which need Phase 4 and moved to M2 (decided Nov 19, 2026; see `M1_SCOPE.md`). **Status: passed Nov 19, 2026 on linux/arm64** (results in `M1_SCOPE.md`, "Gate result").
3. **M2, usable fork (phase 4).** Gate: the 10,000-cycle fork storm and sanitizer runs are clean; fork pause is within budget; the hooks, `worker_threads` refusal and randomness correctness tests pass.
4. **M3, server (phase 5).** Gate: one-hour fork-under-load run with zero replacement-related failures; throughput and latency within 3% of the `cluster` baseline; worker start at most 10% of cold boot.
5. **M4, memory (phase 6).** Gate: memory per worker at most 70% of baseline after 10 minutes of load; 24-hour soak is clean.
6. **M5, trial.** Run one real service on the fork build beside a `cluster` control group and compare memory, latency and incident counts.

## Application track: framework and workload testing

A second track of milestones, separate from M0 to M5. The runtime track asks whether a forked Node process is correct. This track asks what breaks, and what is gained, when real application frameworks and job workloads run on it. It can start once the M2 gate passes, and its findings feed back into the hooks API and the phase 5 server manager.

Framework and library behaviours listed here are hypotheses. Pin exact versions when A0 starts, record them, and let the tests confirm or correct each one.

### Shared harness

- **Listen without accepting.** In Node, `listen()` starts accepting immediately. The master must bind the socket and keep the descriptor; each worker calls `listen({fd})` after the fork. Frameworks that call `listen()` themselves need the call intercepted in the master and replayed in the worker.
- **Accept distribution.** Several workers polling one inherited socket can load them unevenly. Record requests served per worker in every run.
- **Three run modes for every app.**
  - `cluster`: stock Node with `cluster`, the baseline.
  - `fork-naive`: preload everything, including connections, with no hooks. This mode exists to show what breaks.
  - `fork-hooks`: preload code only; close shared resources in `beforeFork` and open them in `afterFork`.
- **Response validation.** The load generator checks response bodies against expected values, not only status codes.

### Request-handling applications

| App | Why it is in the set |
| --- | --- |
| Express + `pg` | Minimal baseline |
| Fastify or NestJS | Large dependency tree, so boot savings are visible |
| Next.js (one SSR page, one API route) | Owns its own server startup; has spawned helper processes in past versions |
| Prisma 7 with a driver adapter | Pure JS client; the connection pool lives in the JS driver |
| Prisma 6 with the Rust query engine | Expected-hostile case: a native engine with its own threads |

Checks for each app, in each mode:

- **Correctness under load:** every response validates.
- **No shared connections:** a database or Redis socket opened before the fork and used by two workers corrupts the protocol. `fork-naive` should expose this; `fork-hooks` must not show it.
- **Unique IDs:** UUID and nanoid libraries pool random bytes, and Node's `crypto.randomUUID` caches entropy. Generate IDs in every worker right after the fork and assert no duplicates across siblings.
- **Duplicated timers:** intervals and scheduled jobs created at preload fire in every worker. Count firings.
- **Thread-using libraries:** pino transports (worker threads), `sharp`, OpenTelemetry and APM agents. Record whether the fork is refused, the library breaks in the child, or it works after re-initialising in `afterFork`.
- **Lifecycle:** phased restart and worker recycling with zero failed requests.
- **Gains:** worker start time, memory per worker (PSS) and steady-state throughput against the `cluster` mode.

### Background jobs

Setup: a parent process preloads the job code and dequeues from a Redis queue (BullMQ or a plain list). The job payload is already in the parent's memory at fork time, so the child needs no serialisation. The child runs the job, reports the result over a pipe and exits; the parent acknowledges the job.

Modes to compare:

- **In-process:** the long-lived parent runs the job itself (baseline).
- **Fork per job** from the preloaded parent.
- **Fork per N jobs,** to amortise the fork cost.
- **Cold spawn per job** with `child_process`, the stock alternative.

Measurements:

- **Per-job overhead,** split into parent fork pause, child thread restart, and child exit and reap.
- **Throughput** at job lengths of 1 ms, 10 ms, 100 ms and 1 s, to find the break-even job length where fork overhead falls below 5%.
- **Connection cost:** a child that needs a database connects fresh each time. Measure with and without a connection pooler.
- **Parent stall:** the fork pause blocks the dequeue loop. Measure the resulting cap on jobs per second.
- **Inherited descriptors:** the child must close the parent's Redis socket without writing to it. Assert the parent's connection is unaffected.
- **Isolation:** hang a job and kill it, crash a job, and leak memory in a job. The parent and other jobs must be unaffected, and memory must return to baseline after the child exits.

### Application-track milestones

Each milestone ends at a gate, as in the runtime track. Thresholds are proposed starting points.

1. **A0, harness.** Depends on M2. Gate: listen-in-master and accept-in-worker works for a bare `http.Server`; the three run modes and the validating load generator exist; framework versions are pinned and recorded.
2. **A1, request-handling compatibility.** Depends on A0. Gate: every app in the table runs in all three modes; every check has a recorded result; every failure in `fork-naive` has either a working `fork-hooks` fix or an entry in a known-incompatible list. Output: a compatibility matrix and a first fork-safety checklist.
3. **A2, request-handling performance.** Depends on A1 and M3. Gate: for each app that passes A1, worker start time, memory per worker and throughput are measured against `cluster`; the per-worker request distribution is reported.
4. **A3, background jobs.** Depends on M2; can run in parallel with A1. Gate: all four job modes run correctly against the Redis queue; the overhead breakdown and the break-even job length are measured; the isolation tests pass.
5. **A4, write-up.** Gate: a report that states which frameworks work unchanged, which need hooks, which are incompatible, and the measured gains for request handling and for short-lived jobs. Hook or server-manager changes found along the way are filed against phases 4 and 5.

## Sources

- [Node PR 48523: enable V8's private mapping fork optimization on Linux](https://scriptagc.wasmer.app/https_github_com/nodejs/node/pull/48523) (mirror of the GitHub pull request)
- [libuv documentation: uv_loop_fork](http://docs.libuv.org/en/latest/loop.html)
- [Noslate Aworker introduction](https://noslate.midwayjs.org/en/docs/noslate_workers/aworker/intro)
- [Puma: fork-worker cluster mode](https://puma.io/puma/file.fork_worker.html)

Details of Node's platform internals, the libuv thread pool source and V8 threading behaviour come from the design discussion and have not been checked against the pinned release's source. Confirming them is part of phase 0.
