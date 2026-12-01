# M3 scope: server manager (phase 5)

Nov 23, 2026 · pinned Node v26.13.1, patches `0001`-`0015` · depends on M2 and the Phase 4 additions; findings from A0-A2 (A4 report, section 5)

**M3 gate (PLAN.md):**
- a one-hour fork-under-load run with zero replacement-related failures;
- throughput and latency within 3% of the `cluster` baseline, which is `cluster` on the same patched binary (decided Nov 23, 2026);
- worker start at most 10% of cold boot.

M3 also closes A2's last gate item: phased restart and worker recycling with zero failed requests, for each app that passed A1.

## Decisions (Nov 23, 2026)

- **Package:** `packages/fork-server/` in this repo, plain JS. It needs the patched Node with `--experimental-fork` and is not part of the Node patch series.
- **Accept mode:** both are built, and the M3 tests choose the default:
  - `shared`: the master binds the socket with `listen()` from `node:fork` and every worker accepts on it.
  - `reuseport`: each worker binds its own socket with `SO_REUSEPORT`.
  - Restarts in `reuseport` mode are tested with `net.ipv4.tcp_migrate_req=1`, which hands connections queued on a closing socket to another socket in the group (kernel 5.14+; both hosts run 6.12, where it is off by default). One run is made with it off. The manager checks the setting at start and warns when it is off.
- **Phased restart:** workers are replaced one at a time from the current master. That reloads nothing, since every worker runs the master's preloaded code. Code reload, where a new master takes over the socket and the old master drains, is a follow-up. Its design is noted below, but it isn't built.
- **Baseline:** `cluster` on the same patched binary. The official binary's numbers are reported beside it.

## The package

```js
// server.js, run with: node --experimental-fork server.js
const { start } = require('fork-server');
start({
  load: () => require('./app').load(), // → { server, beforeFork?, afterFork? }
  workers: 4,
  port: 8080,
  accept: 'auto',                      // or 'shared' / 'reuseport'
  recycle: { requests: 100000, privateMB: 300 },
});
```

- **App contract:** the same as the A1 harness. `load()` returns a non-listening `http.Server` plus optional hooks:
  - `beforeFork`: runs once in the master, before the first fork;
  - `afterFork`: runs in every worker before it listens.
- **Master:**
  - Loads the app, runs `beforeFork`, binds the socket in `shared` mode, then forks the workers.
  - Retries `fork()` on `EBUSY` and `ETIMEDOUT` (letting the loop turn between tries).
  - Holds a `fork({ channel: true })` channel to each worker, carrying newline-delimited JSON messages.
  - The master stays fork-ready for its whole life. It never serves, and it doesn't use the thread pool: `/proc` is read with synchronous calls.
- **Worker lifecycle:** forked → `afterFork` → listening (sends `ready`) → serving (sends a `heartbeat` every second with its request count) → draining → exit.
- **Drain** (shutdown, phased restart, recycling):
  - The worker stops listening through `net.Server`'s close. `http.Server.close()` would close idle keep-alive connections at once and race with clients sending on them.
  - Every later response carries `Connection: close`.
  - Connections still idle after a grace period (default 5 s) are closed.
  - The worker exits once no connections remain, or at the shutdown timeout (default 30 s).
- **Respawn:** a worker that exits unexpectedly is replaced at once. Crash loops back off: a worker that dies within 5 s of starting doubles the delay, up to 30 s.
- **Phased restart** (`SIGUSR2`, or `manager.restart()`): for each worker in turn, fork the replacement, wait for its `ready`, then drain the old worker. `SIGUSR1` is avoided because Node uses it to start the inspector.
- **Recycling:** by requests served (from the heartbeat; each worker's limit gets ±10% jitter so workers don't recycle together) and by private memory (`Private_Clean + Private_Dirty` from `/proc/<pid>/smaps_rollup`, read by the master every 5 s). A recycled worker is replaced the same way as in a phased restart, one at a time.
- **Hung workers:** no heartbeat for 10 s → `SIGKILL` and respawn.
- **Shutdown** (`SIGTERM`, `SIGINT`, or `manager.stop()`): drain every worker; workers still alive at the shutdown timeout get `SIGKILL`; then the master exits.
- **Events** for logs and tests: `ready`, `fork`, `worker-ready`, `worker-error`, `exit`, `restart-start`, `restart-done`, `recycle`, `hung`, `backoff`, `warning`, `failure`, `slow-heartbeat`, `master-stall`, `stop`.
- **Clock:** all interval timing is monotonic (`performance.now()`); a late check by the master is treated as a stall, not as silent workers.

## Tests (node:test, in the Linux container)

`packages/fork-server/test/`, 15 tests. Passed Nov 23, 2026 on the final code with `net.ipv4.tcp_migrate_req` at 1 and at 0: 14 pass and 1 skips each time. The skipped one is the test that needs the other setting.

- [x] Start and serve in both accept modes; `stop()` exits cleanly with no zombies or leaked descriptors.
- [x] Respawn after `SIGKILL`; crash-loop backoff (delays 0, 1, 2, 4 s).
- [x] Phased restart under keep-alive load: every worker pid replaced, zero failed requests, in both modes. `reuseport` with migration off is a diagnostic test that counts resets and has no pass threshold.
- [x] Recycling by requests and by private memory.
- [x] Hung worker detected and replaced.
- [x] A stalled master (`SIGSTOP` for longer than `hungMs`) kills no healthy worker (added after the clock bug below).
- [x] Drain: an in-flight slow request completes; idle keep-alive connections are closed after the grace period; the shutdown timeout ends a worker that doesn't finish.
- [x] The master stays fork-ready over many replacements (fds and threads). Over hours, this is checked by the one-hour runs.

## Gate runs

Same setup as A2: linux/arm64 Docker VM, server on CPUs 0-3, load on 4-9, Postgres on 10-13; 4 workers; 64-66 keep-alive connections with validated bodies. Run Nov 23, 2026 with `docker/m3-suite.sh`, results in `build/results-m3/`, tables in `build/results-m3/tables.md` (`docker/m3-table.py`).

- [x] **One-hour fork-under-load run** (express-pg, 3600 s, a phased restart every 60 s, request recycling at ±10% jitter, drain grace 2 s). Both runs had zero failed or invalid requests. The master's fds and PSS stayed flat and no zombies were left behind:

  | accept | req/s | requests | errors / invalid | restarts | recycles | workers replaced (unexpected exits) | restart ms | master fds start → end | master PSS MB start → end | p50 / p99 / p99.9 ms |
  |---|---|---|---|---|---|---|---|---|---|---|
  | `reuseport` (migration on) | 123.0k | 442.7M | **0 / 0** | 59 | 292 | 530 (0) | 110-173 | 22 → 22 | 40.3 → 38.0 | 0.49 / 1.42 / 3.68 |
  | `shared` | 114.3k | 411.3M | **0 / 0** | 59 | 258 | 498 (0) | 120-158 | 23 → 23 | 40.1 → 37.1 | 0.52 / 1.51 / 3.60 |

  The master was sampled every 30 s. A sample occasionally caught one exited worker before it was reaped (max 1, 0 at the end). Its thread count read 6, with occasional readings of 1-3 when a sample landed while `fork()` had paused the platform threads.
- [~] **Throughput and latency** against `cluster` on the patched binary, median of 3 rounds:

  | app | `reuseport` req/s | p50 | p99 | `shared` req/s | p99 | official binary `cluster` req/s |
  |---|---|---|---|---|---|---|
  | express-pg | -2.6% | +2.3% | +2.5% | -19.1% (98-125k) | +28.7% | -1.0% |
  | nest | +1.9% | -2.1% | -3.1% | -4.2% (90-133k) | +14.8% | +8.9% |
  | prisma7 | +2.3% | -5.7% | **+8.2%** | +1.4% | +9.6% | +6.9% |
  | prisma6 | +3.9% | -4.6% | +0.8% | +6.2% | +3.1% | +5.2% |
  | next | +3.8% | -4.1% | +0.9% | +2.4% | +10.0% | +5.5% |

  With `reuseport`, req/s and p50 are within 3% or better on every app, and p99 is within 3% on four apps. Prisma 7's p99 is the exception at +8.2% (5.15-5.45 ms against 4.98-5.01 ms, every round). This comes from forking, not the manager: A2's fork harness without the manager showed the same thing (5.26-5.38 ms against 4.53 ms). `shared` misses on the light apps because keep-alive connections split unevenly across workers (A2, A4 5.1). The official binary is up to 9% faster than the patched one; that gap is A4 B.1, not this gate's.
- [~] **Worker start** (fork to `ready`, including `afterFork`) against a `cluster` worker's cold boot:

  | app | cold boot ms | manager `shared` | manager `reuseport` | as % of cold boot |
  |---|---|---|---|---|
  | express-pg | 194 | 18 | 17 | 9.2% |
  | nest | 623 | 26 | 26 | 4.2% |
  | prisma7 | 368 | 20 | 19 | 5.3% |
  | prisma6 | 226 | 51 | 53 | **23.3%** |
  | next | 498 | 24 | 24 | 4.9% |

  Four apps are within 10%. Prisma 6 is not: its master must not connect (A1), so every worker's `afterFork` starts the Rust query engine, which accounts for most of the 51 ms. The worker is still 4.3x faster than a cold boot.
- [x] **A2 lifecycle** (each app, 60 s, a phased restart every 20 s plus request recycling about every 10 s of a worker's traffic): **zero failed or invalid requests in all 10 runs** (5 apps × 2 accept modes), 11-16 recycles and 0 unexpected exits per run.
- [x] **New connection per request, restart every 5 s** (express-pg, 60 s): `shared` 0 errors; `reuseport` with migration on 0 errors; `reuseport` with migration off 172 `ECONNRESET` (206 and 200 in earlier runs). Without migration, connections queued on a closing socket are reset.

## Gate status: **M3 met, Nov 23, 2026, linux/arm64, with two accepted exceptions** (decided Nov 24, 2026)

| gate item | status |
|---|---|
| one-hour run, zero replacement-related failures | **met** in both accept modes |
| throughput and latency within 3% of `cluster` (same binary) | **met** for req/s and p50 on every app with `reuseport`; p99 met on 4 of 5. **Accepted exception:** Prisma 7 p99 +8.2%, which comes from forking (seen in A2 without the manager). The cause is a later item (heap and GC state after the fork, or copy-on-write faults), possibly part of M4 |
| worker start at most 10% of cold boot | **met** on 4 of 5 (4.2-9.2%). **Accepted exception:** Prisma 6 at 23%, set by its `afterFork` engine start (still 4.3x faster than a cold boot) |
| A2 lifecycle (closes A2) | **met**: zero failures, every app, both modes |

## Decision from the tests: the accept default is `'auto'`

`'auto'` picks `reuseport` when the port is fixed and `net.ipv4.tcp_migrate_req` is 1, and `shared` otherwise.

- With migration on, `reuseport` is the only mode that holds `cluster`'s throughput on light apps, and it restarts with zero errors.
- With migration off, `reuseport` resets connections on every restart, while `shared` loses none. `shared` costs throughput on light apps and is the safe fallback.
- The manager warns at start when `accept: 'reuseport'` is set explicitly and migration is off.

## Findings while building M3

- **Wall clock in the hung check (fixed).** The manager first timed heartbeats with `Date.now()`. The Mac host went to sleep during a run. When it woke, the Docker VM's wall clock jumped 10-15 minutes, every worker looked silent, and the manager killed all four at once (2,815 resets in one lifecycle run; results kept in `build/results-m3/sleep-clock-bug/`). All interval timing now uses `performance.now()`. If the master's own check runs more than `hungMs/2` late, it emits `master-stall` and gives every worker a fresh window instead of killing them. Checks run at least four times per `hungMs`. The earlier unexplained hang kills during Prisma 6 and Next.js runs fit this cause. The gate suite was then rerun under `caffeinate` on AC power and recorded 0 stalls.
- **Per-request bookkeeping costs real throughput.** The first worker tracked in-flight requests in a `Set` with `res.once('close')`. That made the manager 17-30% slower than the plain fork harness on light apps. With a counter and a `prependListener` that only sets `shouldKeepAlive` while draining, the manager matches the harness (A/B in `build/results-m3/ab/`).
- **`http.Server.close()` is unsafe for a drain.** It calls `closeIdleConnections()` at once (`lib/_http_server.js:690`), which races keep-alive clients that are already sending. The drain uses `net.Server`'s close instead (see the package README).
- **Throughput noise.** Shared-socket runs vary by up to 25% between rounds, for the reason above. In 18 diagnostic runs (`build/results-m3/diag2/`), all other variants stayed within 1-4%.

## Follow-up, not built in M3: code reload

A new master process starts with the new code. It gets the listening socket from the old master: inherited across `exec`, or passed over a Unix socket with `SCM_RIGHTS`. In `reuseport` mode it binds its own sockets. It forks its workers and reports ready. The old master then drains its workers and exits. The open questions are which side owns the pid file, and how a supervisor (systemd, Kubernetes) sees the handover.
