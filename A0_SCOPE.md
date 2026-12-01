# A0 scope: application-track harness

Nov 20, 2026 · pinned Node v26.13.1 · depends on M2 and the Phase 4 additions (PLAN.md, Phase 4, "Decided Nov 20, 2026 (application-track review)")

**A0 gate (PLAN.md):** listen-in-master and accept-in-worker works for a bare `http.Server`; the three run modes and the validating load generator exist; framework versions are pinned and recorded.

## Prerequisite: `node:fork` additions (patch `0011`)

- [x] `fork()` returns a `ForkedChild` in the parent: `pid`, `kill()`, `ref()`/`unref()`, `exitCode`/`signalCode`, `'exit'` (code, signal). Reaping: a SIGCHLD watcher (Node's internal signal wrap, so nothing shows among user signal listeners) calls `waitpid(pid, WNOHANG)` for node:fork's own pids only. A live child holds the parent's loop open, as `ChildProcess` does.
- [x] `fork({ channel: true })`: `socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC)` before the fork; `child.channel` / `parentChannel` are `net.Socket`s created after the fork, one end per process.
- [x] In the child, before the `afterFork` hooks: inherited `ForkedChild` channels and an inherited `parentChannel` are destroyed (only the child's descriptors close), the inherited children are forgotten and the SIGCHLD watcher closed. Without this, a sibling would never see EOF on its channel while another sibling held a copy of the parent's end.
- [x] `listen({ port, host = '::', backlog = 511 })` returns `{ fd, port }`: `socket`, `SO_REUSEADDR`, dual-stack for `::` (falling back to `0.0.0.0` when IPv6 is unavailable), `bind`, `listen`, no accept. Children call `server.listen({ fd })`.
- [x] Docs (`doc/api/fork.md`, `doc/type-map.json`), tests (`test-fork-child.js`, `test-fork-listen.js`), and the existing tests and helpers moved to the new return value.
- [x] Release build passes the fork tests (20 repeats) on linux/arm64 (linux/x64: see below); the M2 storm harness (`--fork-impl api`) moved to `ForkedChild`, smoke-tested.

## Harness (`apps/`)

- `apps/harness/run.js <app> --mode cluster|fork-naive|fork-hooks --workers N`
  - **cluster:** stock Node v26.13.1 (`build/stock`), `node:cluster`, each worker loads the app and listens on the shared port.
  - **fork-naive:** patched Node, `--experimental-fork`. The master loads the app including its connections (the app's `connect()` runs in the master), takes the socket with `listen()`, forks N workers, and each worker serves `server.listen({ fd })`. No hooks.
  - **fork-hooks:** same, but the app's `beforeFork` / `afterFork` hooks are registered (connections closed in the master, opened in each worker).
  - The master reports, per worker: pid, time from `fork()` to the worker's first served request, and exit status (through `ForkedChild`). Workers report readiness and counters over `fork({ channel: true })`; in `cluster` mode, over the cluster IPC channel.
- **App contract** (`apps/<name>/app.js`): `load()` returns `{ server, connect?, beforeFork?, afterFork?, routes }`. `server` is a non-listening `http.Server` (or the framework's equivalent), `routes` lists `{ path, validate(body, headers) }` for the load generator. Every response carries `x-worker-pid`.
- **Load generator** (`apps/harness/loadgen.js`): keep-alive HTTP clients at concurrency C for D seconds over the app's routes. It validates every body (not only status codes) and reports requests per second, latency p50/p90/p99/max, errors, invalid responses with samples, and requests per worker pid (the accept distribution). Runs on stock Node.
- **Apps for the A0 gate:** `apps/bare` (plain `http.Server`: `/` returns the pid, `/id` returns a `crypto.randomUUID()`, `/work` does a small synchronous computation with a known answer).

## Pins

- [x] `apps/versions.json`: exact versions, resolved from npm on the date recorded in the file, for every package in the PLAN.md app table and job setup: express, pg, @nestjs/core, @nestjs/common, @nestjs/platform-express, reflect-metadata, rxjs, next, react, react-dom, prisma 7 (+ `@prisma/client`, `@prisma/adapter-pg`), prisma 6 (+ `@prisma/client` 6), ioredis, bullmq, nanoid, uuid, pino. Each app's `package.json` uses these exact versions with a committed lockfile.

## Gate runs

- [x] `apps/bare` in all three modes, 4 workers, 30 s at concurrency 32: zero errors, zero invalid bodies, all four workers serve requests, per-worker counts reported.
- [x] Fork modes: no duplicate `/id` values across workers.
- [x] The master survives a worker kill (`SIGKILL` one worker mid-run; its `'exit'` is reported; the remaining workers keep serving). Respawn is Phase 5 and not part of A0.

## Results (Nov 20, 2026, linux/arm64, Docker VM; the verify-heap build was compiling alongside, so throughput is indicative only)

**Patch `0011`** (`fork: add ForkedChild, fork({ channel }) and listen()`): fork tests 180/180 (9 tests x 20 repeats), `test-fork-listen` 50/50 on its own; storm harness on `ForkedChild`, 200 cycles: 0 failures, 200 TurboFan children, 200 distinct `Math.random`, master back to baseline.

`test-fork-listen` first failed 18 of 30 runs, and the cause is the application-track hazard in miniature: the parent's client socket was an active handle at fork time, so both children inherited it, and a child's loop read the parent's HTTP response off the shared descriptor. The test now `destroy()`s the inherited socket in each child (the documented pattern). This is the behaviour A1's "no shared connections" check is built to expose.

**A0 gate runs** (`docker/a0-gate.sh`, results in `build/results-a0/bare-*.json`): `apps/bare`, 4 workers, 30 s, concurrency 32.

| mode | fork to listening | req/s | errors | invalid | duplicate `/id` | per-worker requests |
|---|---|---|---|---|---|---|
| cluster (stock) | 29-63 ms | 55.0k | 0 | 0 | 0 of 550k | 324k / 397k / 385k / 544k |
| fork-naive | 5-13 ms (fork call 2.6-3.6 ms) | 58.1k | 0 | 0 | 0 of 581k | 116k / 173k / 174k / 1,278k |
| fork-hooks | 5-14 ms | 54.8k | 0 | 0 | 0 of 548k | 217k / 215k / 890k / 322k |
| fork-hooks, worker SIGKILLed at 10 s | 5-13 ms | 55.4k | 4 (`ECONNRESET` at 10,036 ms, in flight on the killed worker) | 0 | 0 of 554k | 70k (killed) / 438k / 349k / 806k |

- Listen in master, accept in worker works: the master never accepts; a connection made before any worker exists waits in the backlog and is served by a worker (`test-fork-listen`).
- All workers serve in every mode. The shared inherited socket spreads keep-alive connections unevenly (one worker took 73% in `fork-naive`); `cluster` on Linux hands connections out round-robin from the primary. This is the A2 `reusePort` comparison's subject.
- The kill: `'exit'` reported as `(null, 'SIGKILL')`, the other three workers kept serving, and the master shut down cleanly.
- `apps/bare` has no connections, so `fork-naive` and `fork-hooks` behave the same; they first differ in A1.

**A0 gate: met on linux/arm64**, conditional on the M2 gate (the `--verify-heap` correctness run is still in progress).

## linux/x64 (Nov 21, 2026)

Release build on the x64 host (2 cores, 7.7 GB, Ubuntu 24.04, Docker) with patches `0001`-`0014`: fork tests 20 repeats, 217/220. The 3 failures were all `test-fork-module`: the inspector's signal thread hadn't named itself yet when the test looked for it. Fixed in the test (patch `0015`), then 40/40 on x64 and 20/20 on arm64. Every other fork test passed all 20 repeats on x64, including `test-fork-in-io-callback`, `test-fork-tls` and the refusal and randomness tests.
