# A4 report: frameworks and workloads on `node:fork`

Nov 21, 2026 · patched Node v26.13.1 (`--experimental-fork`, patches `0001`-`0015`, libuv `0001`-`0002`) against stock v26.13.1 · linux/arm64 Docker VM (14 CPUs, 8 GB); fork tests also pass on linux/x64 · package versions in `apps/versions.json`

**Status:** complete. Phased restart and worker recycling were measured under the M3 server manager on Nov 23, 2026 (`M3_SCOPE.md`).

Sources: `A1_SCOPE.md` and `apps/A1_MATRIX.md` (compatibility), `A2_SCOPE.md` (request-handling performance), `A3_SCOPE.md` (jobs), `doc/fork-safety.md` (checklist).

## Summary

- **Compatibility.** All five apps (Express, NestJS, Next.js, Prisma 7, Prisma 6) run correctly on forked workers, but none works unchanged once it holds a database connection at the fork: the shared pool crosses replies between workers. A few lines of `beforeFork`/`afterFork` hooks fix every app. Libraries with their own threads (Prisma 6's engine, sharp, pino transports) make `fork()` refuse, not break; the fix is to start them only in workers.
- **Request handling.** Workers start 13-23x faster than `cluster` workers (17-26 ms against 216-604 ms; Prisma 6 4.3x). Idle, the server uses 22-54% less memory at 4 workers (43% less at 8). Under 40 s of load most of that saving is gone (from -15% to +4%), because each worker's heap grows the same way it does under `cluster`; holding the saving is M4's job. Throughput with a socket per worker (`reusePort`) is within 3.6% of stock `cluster` except NestJS (-5.2%). My build alone is 2-8% slower than the official binary, with no fork code involved. Against `cluster` on the same binary, `reusePort` is within 2.5% for Express and Prisma 7, and 3-5% behind for NestJS. With a new connection per request the fork serves 1.6-2x more than `cluster`, whose primary process accepts every connection itself.
- **Short-lived jobs.** A fork per job costs 3.5 ms against 352 ms for a cold spawn of the same 2,000-module app, about 100x cheaper. It pays for itself (overhead under 5%) from about 70 ms jobs, and from 7-18 ms jobs with one fork per 10. A child that crashes, hangs or leaks doesn't affect the runner.
- **Runtime fixes.** The application track found three runtime bugs that the M2 storm and sanitizer runs didn't (`0012`-`0014`), all fixed with tests.
- **Lifecycle.** Under the M3 manager (`packages/fork-server`), every app ran phased restarts and request recycling with zero failed requests, in both accept modes. Two one-hour express-pg runs replaced about 500 workers each, again with zero failures, and the master's fds and memory stayed flat. A worker replacement takes 17-53 ms, and a phased restart of 4 workers takes 110-173 ms.

## 1. Which frameworks work

"Works" means: 4 workers under load with every response body validated, zero errors, zero invalid bodies, zero duplicate IDs across workers, and a clean shutdown.

| app | unchanged (`fork-naive`) | with hooks (`fork-hooks`) | what the hooks do |
|---|---|---|---|
| Express 5 + `pg` | **breaks**: shared pool crosses replies between workers (15k invalid bodies), workers hang at shutdown | works | `pool.end()` before the fork, a new `Pool` after; `nanoid(65537)` after |
| NestJS 12 (Express platform) + `pg` | **breaks** the same way | works | as above; the app is built with `app.init()` and the harness takes `getHttpServer()` instead of Nest calling `listen()` |
| Next.js 16, custom server | **breaks** the same way | works | as above; must use `next()` + `getRequestHandler()`; `next start` calls `listen()` itself and can't be used |
| Prisma 7 + `@prisma/adapter-pg` | **breaks** the same way | works | `$disconnect()` before, new client after |
| Prisma 6 (Rust engine) | `fork()` refused (`EAGAIN`: 15 tokio threads) | refused with `$disconnect()` (the threads survive it); **works** if the master never connects | load `@prisma/client` in the master, connect only in workers |

No framework works unchanged once it holds a connection at the fork, and every one works with a few lines of hooks. The failure is the same in all of them: the master's pooled database socket is shared by every worker. A framework with no connections (the bare `http.Server` in A0) works unchanged.

Thread-using libraries (on top of Express + `pg`):

| library | alive in the master at the fork | fix | result |
|---|---|---|---|
| pino `pino.transport()` | refused (a `worker_threads` worker) | end the transport before, recreate after; or create it in workers | works |
| sharp | refused (libvips thread pool, no shutdown API) | use sharp only in workers | works |
| OpenTelemetry NodeSDK + HTTP instrumentation | forks (no threads) | `sdk.shutdown()` before, new SDK after | works (span export not verified) |

**Known incompatible** (no hook can fix it; the workaround is to not start it in the master): Prisma 6's engine once connected, sharp once used, a live pino transport.

**Other hazards the checklist covers** (`doc/fork-safety.md`): pooled ID generators repeat across workers (nanoid; Node's own `randomUUID`, `randomInt` and `Math.random` are reset); intervals created at load fire in the master and every worker; `socket.end()` or a client `quit()` in a child breaks the parent's connection (`destroy()` is the safe close); `EBUSY`/`ETIMEDOUT` from `fork()` mean "retry after the loop turns".

`fork()` never produced a silently broken child for a library with threads: it refused with `EAGAIN` and named the threads.

## 2. Gains for request handling

From `A2_SCOPE.md`. Server pinned to 4 CPUs, 4 workers, 64 keep-alive connections, every body validated, 3 rounds; 0 errors and 0 invalid bodies in all 83 runs.

| app | worker start: `cluster` → fork | idle memory, total PSS | loaded memory, total PSS | throughput, `reuseport` vs `cluster` | throughput, `shared` vs `cluster` |
|---|---|---|---|---|---|
| Express + `pg` | 216 → 17 ms (13x) | 140 → 105 MB (-25%) | 404 → 415 MB (+3%) | -1.7% | -18.1% |
| NestJS | 604 → 26 ms (23x) | 237 → 159 MB (-33%) | 445 → 462 MB (+4%) | -5.2% | -8.7% |
| Prisma 7 | 360 → 19 ms (19x) | 375 → 172 MB (-54%) | 800 → 678 MB (-15%) | -3.6% | -2.8% |
| Prisma 6 | 226 → 52 ms (4.3x) | 169 → 131 MB (-22%) | 538 → 552 MB (+3%) | -0.2% | -0.6% |
| Next.js | 481 → 26 ms (18x) | 226 → 154 MB (-32%) | 890 → 870 MB (-2%) | -2.6% | +0.3% |

- **Worker start** is the clear gain: a worker serves 17-26 ms after the fork, including its database reconnect, against a full cold boot for a `cluster` worker. All apps except Prisma 6 are under 8% of a cold boot (M3's threshold is 10%). Prisma 6 is at 23%, because its query engine has to start in every worker.
- **Memory**: the idle saving grows with the worker count (NestJS: -33% at 4 workers, -43% at 8). With 1-2 workers the fork uses more, because the master keeps a full copy of the app. Under load the workers' heaps grow to 85-190 MB of private memory each, the same as in `cluster`, and the saving shrinks to between -15% and +4% (NestJS at 8 workers: -19%). Copy-on-write doesn't cost throughput: page fault counts under load match `cluster`.
- **Throughput** depends on how connections reach the workers:
  - With one inherited socket (`shared`), keep-alive connections are split once, at connect time, and unevenly (one worker got 6 of 64, another 34). Light apps lose 9-18%. Apps needing 70 µs or more of CPU per request don't lose anything, because even a worker with few connections stays busy.
  - A socket per worker (`reusePort`) spreads connections by hash. That is within 2.5% of `cluster` on the same binary for Express and Prisma 7, and 3-5% behind for NestJS.
  - My patched build is itself 2-8% slower than the official release binary, even in `cluster` mode where no fork code runs. M3's 3% gate needs either the official build toolchain or a `cluster` baseline on the same binary.
  - With a new connection per request, `cluster` halves throughput (43.8k and 41.0k req/s against 87.7k and 79.1k for the fork). Its primary accepts each connection and passes it to a worker over IPC. Fork workers accept directly.
- **Phased restart and recycling** (M3 manager, Nov 23):
  - Zero failed or invalid requests on every app in both accept modes (60 s runs: a restart every 20 s plus recycling).
  - One-hour express-pg runs: 411-443M requests, 498-530 workers replaced, no failures.
  - With a new connection per request and a restart every 5 s, `reusePort` without `net.ipv4.tcp_migrate_req` resets 170-210 connections per minute; with it on, and with `shared`, it resets none.
  - Against `cluster` on the same binary, the manager with `reusePort` is within -2.6% to +3.9% for req/s on every app. Its p99 is within 3% except Prisma 7 (+8%, an effect of forking that A2 also showed without the manager).

## 3. Gains for short-lived jobs

A runner that preloads a 2,000-module app and dequeues from Redis (`A3_SCOPE.md`). Overhead is wall time per job minus the job's own time.

| mode | overhead per job |
|---|---|
| in-process (no isolation) | 0.002 ms |
| `fork()` per job | 3.5 ms (fork call 1.0, child start 1.2, exit and reap 1.6) |
| `fork()` per 10 jobs | 0.35 ms per job |
| `child_process.spawn()` per job (cold boot) | 352 ms |

- A fork per job is about 100x cheaper than a cold spawn of the same app, and pays for itself (overhead under 5%) at about 70 ms jobs one at a time, 100-140 ms four at a time; a fork per 10 jobs at 7-18 ms.
- The parent can fork at most once per fork pause: about 550 jobs/s with `gc: false`, 70/s with the default `gc: true`. Job runners should pass `gc: false`.
- A fresh database connection per child (about 8 ms here) costs more than the fork. PgBouncer didn't change it; batching jobs per fork does.
- Isolation holds: hung, crashing, throwing and 512 MB-leaking jobs leave the runner and the next job unaffected, and the runner's RSS stays at its baseline.

## 4. Runtime bugs found by the application track

| patch | found by | bug |
|---|---|---|
| `0012` | A1, NestJS | the CA certificate loader thread (started by `require('tls')`) was joined only at exit; every forked worker crashed with SIGSEGV at shutdown. `fork()` now joins it first |
| `0013` (libuv `0002`) | A3, fork per job | `uv_loop_fork()` called from inside an I/O callback let the child continue the parent's epoll batch on a stale epoll fd, deleting a platform thread's wakeup fd; about one child in a few thousand hung at exit. Fixed in libuv with a test that fails without the fix |
| `0014` | A3 | a child that wrote its result and exited at once could be reaped before the parent read the channel (3% of short jobs lost). `ForkedChild` now emits `'close'` after both |
| `0015` | x64 run | test-only: a race in `test-fork-module` on a 2-core host |

## 5. Changes filed against phases 4 and 5

Findings from A0-A3 that change what phases 4-6 should build. Items marked done were fixed during the track.

**Phase 4 (`node:fork` API and runtime)**

| # | finding | evidence | proposal |
|---|---|---|---|
| 4.1 | done: CA loader thread joined before the fork | A1, NestJS | patch `0012` |
| 4.2 | done: forking from an I/O callback | A3 | patch `0013`, libuv `0002`; worth offering upstream to libuv (the bug is in `uv_loop_fork`, not Node-specific) |
| 4.3 | done: results lost on `'exit'` | A3 | `'close'` event, patch `0014` |
| 4.4 | `EBUSY`/`ETIMEDOUT` make every caller write a retry loop | A1 harness, A3 runner | an awaitable `fork.whenReady()` (resolves once the thread pool and V8 background tasks are idle), or document the loop; keep `fork()` itself synchronous |
| 4.5 | inherited client sockets: closing them safely is the app's job, and getting it wrong breaks the parent (`quit()` in A3) | A1 (every app's pool), A3 (Redis) | the hazard is common: every app had a connection open at the fork. Promote `fork({ keepFds })` (point every other inherited socket at `/dev/null` in the child) from candidate to proposal, opt-in first |
| 4.6 | the default `gc: true` caps a job runner at about 70 forks/s | A3 | keep the default for long-lived workers; the docs should tell job runners to pass `gc: false` |

**Phase 5 (server manager)**

| # | finding | evidence | proposal |
|---|---|---|---|
| 5.1 | a shared inherited socket splits keep-alive connections unevenly (-9 to -18% on light apps) | A2, M3 | **decided by the M3 tests (Nov 23):** `accept: 'auto'` is the default. It picks `reusePort` when the port is fixed and `net.ipv4.tcp_migrate_req=1`, which gives zero restart errors at `cluster` throughput; otherwise it picks the master-held shared socket, which loses nothing on restart but costs light apps throughput |
| 5.2 | `cluster`-style round-robin in the master halves throughput for short connections | A2 | don't move accepts into the master |
| 5.3 | frameworks that call `listen()` themselves (`next start`, Nest's `app.listen()`) | A1 | adapters that take the framework's server object; document the custom-server pattern for Next.js |
| 5.4 | readiness and per-worker counters over the channel were hand-rolled in the harness | A0-A2 | a small built-in protocol on `fork({ channel: true })`: ready, heartbeat, request count, memory; recycling limits read it |
| 5.5 | intervals created at load run in the master and every worker | A1 | a hook to run singleton jobs in exactly one designated worker |
| 5.6 | Prisma 6-style libraries must connect only in workers | A1 | the manager's config separates "load in master" from "connect in worker" (`afterFork` alone, with no `beforeFork` needed) |

**Phase 6 (copy-on-write tuning)**

| # | finding | evidence | proposal |
|---|---|---|---|
| 6.1 | the idle memory saving is mostly gone after 40 s of load | A2 | M4's starting point: workers end at 85-104% of `cluster`; heap growth after the fork, not copy-on-write of preloaded code, is what to attack |
| 6.2 | Next.js loads route bundles on the first request, in every worker | A1 | warm-up in the master (already planned) |

**Build**

| # | finding | evidence | proposal |
|---|---|---|---|
| B.1 | my build is 2-8% slower than the official binary with no fork code involved | A2 build check | before the M3 throughput gate, build with the release toolchain and flags, or set the gate against `cluster` on the same binary |
