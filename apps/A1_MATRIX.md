# A1 compatibility matrix

Nov 20, 2026 · linux/arm64, Docker VM · patched Node v26.13.1 with patches `0001`-`0012` (fork modes), stock v26.13.1 (`cluster`) · versions in `apps/versions.json` · 4 workers, 20 s, concurrency 32 (thread libraries: 10 s) · results in `build/results-a1/<app>-<mode>.json`

Every body is validated exactly: `/db/:id` must return that row, `/id/*` must be well-formed and unique, `/` must carry the worker's own pid. Throughput is indicative only (shared VM, load generator on the same machine); A2 measures it properly.

## Request-handling apps

| app | mode | worker start (fork to listening) | req/s | errors | invalid bodies | duplicate IDs | clean shutdown |
|---|---|---|---|---|---|---|---|
| express-pg | cluster | 207-232 ms | 50.6k | 0 | 0 | 0 | yes |
| | fork-naive | 5-16 ms | 26.6k | 8 | 15,279 (crossed replies) | nanoid 18 under load (post-fork samples lost: the stop timed out) | no: workers stuck on the shared connection, stop timed out |
| | fork-hooks | 9-16 ms | 54.7k | 0 | 0 | 0 | yes |
| nest | cluster | 580-606 ms | 51.7k | 0 | 0 | 0 | yes |
| | fork-naive | 10-28 ms | 26.2k | 2 | 54,152 (crossed replies) | nanoid 18 | no: stop timed out |
| | fork-hooks | 15-31 ms | 52.9k | 0 | 0 | 0 | yes (before patch `0012`: every worker SIGSEGV at exit) |
| prisma7 | cluster | 305-331 ms | 54.5k | 0 | 0 | 0 | yes |
| | fork-naive | 7-21 ms | 31.0k | 2 | 32,885 (crossed replies) | nanoid 27, samples 15 | yes |
| | fork-hooks | 13-21 ms | 50.7k | 0 | 0 | 0 | yes |
| prisma6 | cluster | 230-255 ms | 42.1k | 0 | 0 | 0 | yes |
| | fork-naive | refused | | | | | `EAGAIN`, other threads: 15 `tokio-runtime-w` + `futures-timer` |
| | fork-hooks (`$disconnect()` in `beforeFork`) | refused | | | | | `EAGAIN`: `$disconnect()` doesn't stop the engine's threads |
| | fork-hooks, master never connects | 43-57 ms | 41.6k | 0 | 0 | 0 | yes |
| next | cluster | 432-460 ms | 40.4k | 0 | 0 | 0 | yes |
| | fork-naive | 9-34 ms | 16.4k | 2 | 8,748 (crossed replies) | nanoid 27, samples 15 | yes |
| | fork-hooks | 15-33 ms | 26.4k | 0 | 0 | 0 | yes |

Notes:

- **express-pg fork-naive** row is the run with three IDs generated at load (`express-pg-ids3-*`); the first run generated one, which empties nanoid's first pool, and showed no duplicates. Whether a pooled ID library duplicates depends on its pool state at the fork.
- **Shared connections.** In every `fork-naive` app the master's pooled connection is inherited by all workers. Replies cross: worker A's query returns the row worker B asked for (`/db/101` answered with `item-1`). Some requests hang (`request timeout`), and in express-pg and nest workers stayed stuck and couldn't shut down.
- **Timers.** A 100 ms interval created at load keeps firing in the master (about 200 firings in 20 s) and in every worker, in both fork modes. In `cluster` each worker loads the app and has its own; the master doesn't.
- **Accept distribution.** `cluster` spreads connections evenly (the primary hands them out). Fork modes share one inherited socket and spread them unevenly (express-pg fork-hooks: 47k / 95k / 404k / 548k requests per worker). For a CPU-bound app this costs throughput: Next.js in fork-hooks served 26.4k req/s against 40.4k in `cluster`, with two workers busy and two mostly idle. Lighter apps hit the load generator's limit first. This is A2's subject (shared socket against `reusePort`).
- **Worker start** is 13-45x faster than `cluster` (fork to listening, including the app's `afterFork` reconnect).
- **Next.js:** route bundles are loaded on first request, in each worker after the fork, so the master's preload doesn't cover them; a warm-up in the master (Phase 6) would. `next start` runs one `next-server` process (no helper processes in 16.4.6) and calls `listen()` itself, so `node:fork` needs the custom server.

## Thread-using libraries (`apps/threads`, on top of express-pg)

| library | set up in the master | fork-naive | fork-hooks fix | fork-hooks result |
|---|---|---|---|---|
| pino `pino.transport()` | transport started, one line logged | refused: `EAGAIN`, other isolates (`worker_threads`) | `beforeFork`: `transport.end()` and wait for `'close'`; `afterFork`: new transport | works: 0 errors, 0 invalid |
| pino transport, lazy | none (transport created in each worker) | forks; base app's shared-pg failures | create it in `afterFork` | works |
| sharp | one resize | refused: `EAGAIN`, other threads (libvips pool, no shutdown API) | none possible in the hooks | refused |
| sharp, lazy | none (`require('sharp')` and first use in each worker) | forks | use sharp only in workers | works |
| OpenTelemetry NodeSDK + HTTP instrumentation + OTLP exporter | `sdk.start()` | forks (no threads); base app's shared-pg failures | `beforeFork`: `sdk.shutdown()`; `afterFork`: new SDK | works (span export not verified) |

## Known incompatible

| what | why | workaround |
|---|---|---|
| Prisma 6 Rust query engine, connected in the master | the engine's tokio runtime threads (16) outlive `$disconnect()`, so `fork()` refuses | load `@prisma/client` in the master but connect only in workers (works), or Prisma 7 with a driver adapter |
| sharp, used in the master | libvips keeps its thread pool | use sharp only in workers |
| pino transports, alive at fork time | a transport is a `worker_threads` worker | end it in `beforeFork`, or create it only in workers |

## Runtime fixes found

- **`0012`, CA certificate loader thread.** `require('tls')` (NestJS's dependencies load it) starts a thread that is joined only at exit; a forked worker tried to join its parent's thread and crashed with SIGSEGV on every shutdown. `fork()` now joins the loader first (`test-fork-tls.js`).
