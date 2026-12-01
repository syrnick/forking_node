# A3 scope: background jobs

Nov 20, 2026 · pinned Node v26.13.1 · patches `0001`-`0012` · ioredis 6.0.0, pg 8.23.1 (`apps/versions.json`)

**A3 gate (PLAN.md):** all four job modes run correctly against the Redis queue; the overhead breakdown and the break-even job length are measured; the isolation tests pass.

## Setup (`apps/jobs/`)

- **Queue:** a plain Redis list (`LPUSH` by the producer, `RPOP` by the runner), on `nf-a1-redis`. The runner keeps one ioredis connection open for the whole run, across every fork.
- **Preloaded code:** the runner loads the 2,000-module synthetic app (`spike/app-big`) plus the job code before the first job, so a cold spawn pays a realistic boot.
- **Job:** `{ id, ms, kind }`. `kind: 'cpu'` runs a fixed number of xorshift rounds seeded by `id` (calibrated so a job takes about `ms` on this machine) and returns the final state; the runner checks every result against the expected value. `kind: 'db'` also opens a pg connection, reads one row and closes it.
- **Modes:**
  - `inproc`: the runner runs the job itself (baseline).
  - `fork`: one `fork({ channel: true })` per job; the child already has the payload in memory, runs it, writes the result to `parentChannel` and exits; the runner reads the result from the channel and finishes the job on `'close'` (exited and channel fully read).
  - `forkN`: the runner dequeues N jobs, forks once, the child runs all N.
  - `spawn`: `child_process.spawn()` of a script that loads the same code and runs one job (payload in argv, result on stdout).
  - Concurrency: up to C children at once (C = 1 for the overhead breakdown, C = 4 for throughput).
- **Child's copy of the runner's Redis connection** (`--child-redis`): `destroy` (default: `socket.destroy()` closes only the child's descriptor), `leave` (do nothing), `quit` (call `redis.quit()`). Only `destroy` should leave the runner unaffected.

## Measurements

- [x] Per-job overhead with C = 1, split into: parent fork pause (time inside `fork()`), child start (fork call start to the child's first statement, same monotonic clock), and exit and reap (result received to `'exit'`). Also `spawn` start (spawn to the child's first statement) and total wall time per job against `inproc`.
- [x] Throughput, C = 4, at job lengths 1, 10, 100 and 1,000 ms, for all four modes; break-even job length where the fork overhead is under 5% of the job.
- [x] Parent stall: maximum fork rate with `gc: true` and `gc: false` (jobs of 0 ms).
- [x] Connection cost: `kind: 'db'` per job, direct to Postgres and through PgBouncer (`edoburu/pgbouncer`, transaction mode).
- [x] Inherited descriptors: with `destroy`, the runner's Redis connection keeps working through every run (the queue drains, `PING` after the run, no protocol errors); `leave` and `quit` are run once each to show what goes wrong.
- [x] Isolation: a hanging job (killed by the runner after a timeout), a crashing job (`process.abort()`), a throwing job, and a job that allocates 512 MB. The runner and the other jobs are unaffected, and the runner's RSS returns to its baseline after the leaking child exits.

## Results (Nov 21, 2026, linux/arm64, Docker VM; patches `0001`-`0014`; `build/results-a3/*.json`)

All runs drain the queue completely with every result checked: **0 wrong results and 0 failed jobs in every run** below, and the runner's Redis connection answers `PING` afterwards with no errors or reconnects (except `quit`, as intended).

Two runtime bugs were found by the first suite run and fixed before this one (the first run's results are in `build/results-a3/run1/`):

- **`0013`** (libuv `0002`): children forked from inside an I/O callback could hang at exit (about one fork in a few thousand). See M2_SCOPE.md, "Found after the gate".
- **`0014`**: `ForkedChild` `'close'`. A child that writes its result and exits at once could be reaped before the runner read the result; the first run lost about 3% of short jobs that way when reading results on `'exit'`.

**Method note.** Each run calibrates the work per job on its own, so "1 ms" isn't exactly the same work in every run (the in-process runs measured 3.4 ms and 25 ms for the 1 ms and 10 ms settings). The comparable figure is the **overhead**: wall time per job minus the job's own time, both measured.

### Per-job overhead, one job at a time (1 ms jobs)

| mode | overhead per job (mean / p50 / p90) | split |
|---|---|---|
| in-process | 0.002 ms | |
| fork per job | 3.5 / 3.3 / 4.4 ms | fork call 0.97 ms (parent pause), child start 1.22 ms (fork call start to the child's first statement), exit and reap 1.56 ms (result received to `'exit'`); medians |
| fork per 10 jobs | 0.35 / 0.32 / 0.45 ms per job | one fork (1.1 ms) + start + reap shared by 10 jobs |
| cold spawn per job | 352 / 351 / 367 ms | process start 11.6 ms, loading the 2,000-module app 334 ms |

### Throughput, 4 at a time

| job length setting | in-process | fork per job | fork per 10 | cold spawn |
|---|---|---|---|---|
| 1 ms | 288/s (3.4 ms measured jobs, one process) | 531/s, overhead 5.7 ms | 2,321/s, overhead 0.52 ms | 5.0/s, overhead 789 ms |
| 10 ms | 40/s (25 ms measured) | 241/s, overhead 4.8 ms | 331/s, overhead 0.58 ms | 5.0/s, overhead 787 ms |
| 100 ms | 9.6/s | 33.6/s, overhead 5.8 ms | 34.8/s, overhead 0.75 ms | 4.3/s, overhead 795 ms |
| 1,000 ms | 1.0/s | 3.5/s, overhead 7.1 ms | 3.6/s, overhead 0.88 ms | 2.1/s, overhead 786 ms |

**Break-even (overhead under 5% of the job):** fork per job at about 70 ms jobs one at a time (3.5 ms overhead) and 100-140 ms four at a time (4.8-7.1 ms); fork per 10 jobs at about 7-18 ms; a cold spawn of this app only past about 16 s. Against a cold spawn, a fork is about 100x cheaper per job.

### Parent stall (0 ms jobs, 8 at a time)

| pre-fork GC | fork call (median) | jobs/s |
|---|---|---|
| `gc: false` | 1.3 ms | 546 |
| `gc: true` | 13.5 ms | 70 |

The runner can't fork faster than one fork per fork pause: about 750/s without the GC and 74/s with it. Job runners should use `gc: false` (the default `gc: true` is for long-lived workers).

### Connection cost (fork per job, 4 at a time, each job opens a pg connection)

| target | connect (mean) | jobs/s |
|---|---|---|
| Postgres direct | 7.9 ms | 98.6 |
| PgBouncer (transaction mode, SCRAM) | 7.6 ms | 101.9 |
| in-process, direct (for reference) | 1.6 ms | 291 |

A fresh connection per child costs about 8 ms here, more than the fork itself, and PgBouncer doesn't help. Both paths authenticate the client with SCRAM, so the handshake is the likely cost rather than the server's backend start (not profiled). Fork per N jobs, or a pooler with cheaper client authentication, amortises it.

### Inherited Redis connection

| child does | result |
|---|---|
| `destroy`: `socket.destroy()` on its copy | runner unaffected: 300/300 jobs, `PING` OK, no errors |
| `leave`: nothing | 300/300, no harm seen with children this short-lived; nothing guarantees it (the inherited socket stays active in the child's loop and could read the runner's replies) |
| `quit`: `redis.quit()` | **runner broken**: the child's `QUIT` went out on the shared connection, the runner read the `OK` reply as the answer to its own `RPOP` and crashed (`TypeError: (raw || []).map is not a function`) |

### Isolation (fork per job)

| bad job | outcome | next job | runner RSS |
|---|---|---|---|
| hang | killed by the runner after 3 s (`SIGKILL`) | correct | 144 MB |
| crash (`process.abort()`) | `SIGABRT` reported | correct | 144 MB |
| throw | exit 1, error message on the channel | correct | 144 MB |
| allocate 512 MB | exit 0 | correct | 144 MB (baseline 144 MB) |

## Gate result: **A3 met, Nov 21, 2026, linux/arm64**

All four modes run correctly against the Redis queue; the overhead breakdown and break-even lengths are measured; the isolation tests pass. Two runtime bugs found and fixed on the way (`0013`, `0014`). Follow-up check: the 10,000-cycle storm (`gc: true`) on the fixed build (`0001`-`0014`): 0 failures, fork pause median 18.0 ms, max 29.2 ms, 10,000 TurboFan children, 10,000 distinct `Math.random`, master back to its baseline threads and fds with no children (`spike/results/a3-fixed-gc-true-storm-big-arm64.json`).
