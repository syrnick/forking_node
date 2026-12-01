# A1 scope: request-handling compatibility

Nov 20, 2026 · pinned Node v26.13.1 · package versions in `apps/versions.json` · harness from `A0_SCOPE.md`

**A1 gate (PLAN.md):** every app in the table runs in all three modes; every check has a recorded result; every failure in `fork-naive` has either a working `fork-hooks` fix or an entry in a known-incompatible list. Output: a compatibility matrix and a first fork-safety checklist. (Phased restart and recycling moved to A2, Nov 20, 2026.)

## Infrastructure

- `docker/a1-compose.yml`: Postgres 17 and Redis 7 on a private Docker network (`nf-a1`), the harness container joins it. A seeded table `items(id int primary key, name text)` with 1,000 known rows, so every DB-backed response has an exact expected body.
- Each app has its own `package.json` pinned to `apps/versions.json` and a committed `package-lock.json`; `npm ci` runs in the stock-Node container. Fork modes run the same `node_modules` on the patched build.

## Apps

Every app serves the same routes, so the load generator validates them the same way:

| route | response | catches |
|---|---|---|
| `/` | the worker's pid | wrong `x-worker-pid` |
| `/db/:id` | the `items` row as JSON, `id` cycled over 1..1000 | a shared DB connection: replies crossed between workers, protocol errors, hangs |
| `/id` | an ID from the app's ID library (`crypto.randomUUID`, `uuid` v4, `nanoid`) | duplicates across workers |
| `/timers` | the count of firings of a 100 ms interval created at preload, in this worker | duplicated timers (reported, not an error) |

| app | stack | notes |
|---|---|---|
| `express-pg` | Express 5, `pg` Pool | minimal baseline |
| `nest` | NestJS 12 (Express platform), `pg` | large dependency tree; Nest creates the HTTP server, `app.init()` without `listen()`, then the harness takes the underlying `http.Server` |
| `next` | Next.js 16 custom server, one SSR page, one API route | the app is built (`next build`) before the run; `next start` tried once and recorded |
| `prisma7` | Express 5, Prisma 7 with `@prisma/adapter-pg` | the pool lives in `pg` |
| `prisma6` | Express 5, Prisma 6 with the Rust query engine | expected: `fork()` refuses (`EAGAIN`) once the engine has started |

Hooks for `fork-hooks`: `beforeFork` closes the pool / client (`pool.end()`, `$disconnect()`), `afterFork` creates a new one. `fork-naive` keeps the master's pool and connections.

## Checks per app and mode

- [x] Correctness under load: zero errors, zero invalid bodies (ran 20 s, concurrency 32, 4 workers).
- [x] No shared connections: `fork-naive` is expected to show crossed replies, protocol errors or hangs on `/db`; `fork-hooks` must show none.
- [x] Unique IDs: no duplicates across workers, per ID library. Each worker also generates IDs immediately after the fork (before any request) and the master compares those across siblings.
- [x] Duplicated timers: `/timers` shows firings in every worker in the fork modes (expected; the checklist says to create intervals in `afterFork`).
- [x] Thread-using libraries, each loaded in `express-pg` behind an env switch: pino with `pino.transport()`, `sharp` after one resize at preload, OpenTelemetry SDK with the HTTP instrumentation and an OTLP exporter. For each: does `fork()` refuse, does the child break, or does it work after re-initialising in `afterFork`?
- [x] Gains recorded on the side (A2 is the gate): worker start time recorded; PSS per worker not measured, moved to A2.

## Outputs

- `apps/A1_MATRIX.md`: app × mode × check, each cell a result with a link to the JSON.
- A fork-safety checklist (first version) in `doc/fork-safety.md` of this repo.
- A known-incompatible list for anything that fails in `fork-naive` without a `fork-hooks` fix.

## Gate result: **A1 met, Nov 20, 2026, linux/arm64** (matrix: `apps/A1_MATRIX.md`; checklist: `doc/fork-safety.md`)

- Every app ran in all three modes. Prisma 6 forks are refused in both fork modes as written and run cleanly with the master not connecting; that variant is recorded as its `fork-hooks` fix.
- Every check has a recorded result (matrix).
- Every `fork-naive` failure has a `fork-hooks` fix: crossed replies and hangs from shared connections (close in `beforeFork`, open in `afterFork`), nanoid duplicates (`nanoid(65537)` in `afterFork`), refusals from pino transports (end and recreate) and sharp or the Prisma 6 engine (use only in workers). Known-incompatible list: Prisma 6's engine or sharp used in the master, and pino transports alive at the fork.
- One runtime bug found and fixed: patch `0012`, the CA certificate loader thread (every NestJS worker crashed at exit).
- Deviations: Next.js's route bundles load after the fork (no master warm-up yet); span export from OpenTelemetry workers wasn't verified; PSS per worker moved to A2.
