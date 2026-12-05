# Dependency changes for "stop, fork, start"

Dec 5, 2026 · patched Node v26.13.1 (`patches/node` 0001-0016, `patches/libuv` 0001-0002) · findings from A0-A4, the demo app and the take-home API (`apps/api/src/fork.ts`).

This report lists every dependency that has to change, or be used differently, for an application to fork from a warmed-up process. It covers how big and how hard each change is, and what we would ask each maintainer for. In this project the runtime dependencies are patched and the libraries are worked around in application code. The goal of the maintainer discussions is one interface that every layer implements, so that applications don't need workarounds.

## The flow every dependency has to support

A fork copies the whole process, but only the calling thread. Every dependency that owns something process-wide (threads, sockets, timers, random state, cached process identity) has to take part in three steps:

1. **Stop** (parent, before the fork): finish or park in-flight work, join its threads, close or set aside what must not be shared. This can be asynchronous: closing a database pool is.
2. **Fork**: synchronous, with exactly one thread alive. `node:fork` refuses (`EAGAIN`, `EBUSY`, `ETIMEDOUT`) rather than produce a broken child.
3. **Start**, in both processes:
   - the **child** starts fresh: new threads, new connections, new random state, its own pid;
   - the **parent** resumes what it had: the same threads and connections.

Node's runtime now does all three for its own parts (V8 platform threads, the libuv pool, RNGs). Libraries do not: each one needs its own application-level workaround today, and some have no workaround except "never start it in the parent".

## Summary table

Size counts changed lines (added + removed) in our patches. Complexity is about the change itself, not its size: how much concurrency, internal state or API design it involves. Upstream effort is our estimate of the work to get it accepted, including review rounds. It is not a commitment from any maintainer.

### Runtime layer (patched)

| dependency | what it owns that must stop and start | our change | size (code / tests) | complexity | upstream effort | status |
|---|---|---|---|---|---|---|
| **V8** | heap pages marked `MADV_DONTFORK`; concurrent compiler and sweeper threads (through the platform); random number generators | build flag off (`0001`); `Isolate::PrepareForFork()`, `GetLocalHeapCount()`, `ReseedRandomNumberGenerators()` (`0007`) | 74 / tested through Node | **Medium**: small diff, but it touches GC, sweeping and compiler flush internals. The build flag is a trade-off: `child_process.spawn` is slower without it | Medium-High: needs V8 team buy-in for a new public API; the flag should become a runtime switch (re-mark pages before `spawn`, or only when `node:fork` is enabled) | patched, M1/M2 tested |
| **libuv**: thread pool | worker threads of `uv_queue_work` (fs, DNS, crypto, zlib) | `uv_threadpool_stop()` / `uv_threadpool_start()`, `EBUSY` while work is queued or running; `pthread_atfork` child handler fixed (it joined the parent's threads at exit) | 111 / 285 (libuv tree) | **Medium**: lifecycle of a global pool that was designed to start once and never stop | Medium: new public API in a conservative project, but small and testable | patched; libuv test suite passes |
| **libuv**: `uv_loop_fork()` | the epoll instance | safe when called from inside an I/O callback (the child kept dispatching the parent's epoll batch; 1 hang in a few thousand forks) | 43 / 86 | **Low**: a bug fix with a failing test | **Low**: independent of Node, good first upstream contribution | patched (`0013`, libuv `0002`) |
| **Node platform** (`src/node_platform`) | V8 platform worker threads, delayed-task scheduler thread | `StopThreads()` / `StartThreads()`: retire workers through the task queue, export delayed tasks with their remaining delay, withdraw the stop on timeout (`0003`, `0005`) | 254 / 239 (cctest) | **High**: lock-step with V8 background tasks; a worker can wait on the main thread, so the stop has to be cancellable | Medium: internal to Node, no public API, but subtle; needs reviewers who know the platform | patched |
| **Node core**: `node:fork` | the fork sequence; `ForkedChild`, channels, IPC, `listen()`, hooks; inspector signal thread; `process.pid` | `internalBinding('fork')`, `node:fork` behind `--experimental-fork` (`0004`, `0008`, `0010`, `0011`, `0014`, `0016`) | 1,020 + 322 docs / 1,264 | **Medium-High**: mostly new code, but it is the public API maintainers will judge | High: a new core module needs TSC agreement; expect several API rounds | patched, experimental |
| **Node crypto / OpenSSL** | random-byte caches; CA certificate loader threads started by `require('tls')` | caches dropped in the child (`0008`); loader threads joined before the fork (`0012`) | 56 / 29 | **Low** | Low, once `node:fork` exists | patched |

Runtime total: about 1,560 lines of code and 1,550 lines of tests, plus 320 lines of docs. Most of the risk is in the platform thread stop/start and in the V8 trade-off, not in the size.

### Library layer (not patched; application workarounds)

| dependency (version tested) | what it holds at the fork | what goes wrong | workaround today | change a library would need | complexity |
|---|---|---|---|---|---|
| **`pg`** 8.23 (and any pooled client) | pooled TCP connections | every worker shares the parent's sockets: replies cross between workers (15k invalid bodies), requests hang, workers can't shut down | `pool.end()` before, new `Pool` after; or never query in the parent (pools connect lazily) | drop inherited connections in the child with `destroy()`, never a protocol-level close; reconnect lazily | **Low** |
| **Prisma 7** 7.10 + `adapter-pg` | the adapter's `pg` pool | as `pg` | `$disconnect()` before, new client after | as `pg`, through the adapter | **Low** |
| **Prisma 6** 6.19 (Rust engine) | 16 tokio runtime threads once connected | `fork()` refused (`EAGAIN`); `$disconnect()` doesn't stop the threads | load `@prisma/client` in the parent, connect only in workers | an engine shutdown that joins the tokio runtime, and a restart | **High** (Rust runtime lifecycle in a native addon); superseded by Prisma 7's driver adapters |
| **ioredis** 6.0 / **BullMQ** 6.7 | Redis connections | `quit()` in the child closes the parent's connection at the protocol level (A3) | `destroy()` the inherited connection in the child; create clients after the fork | a child-side "forget this connection" that never sends `QUIT` | **Low** |
| **undici / `fetch`**, AWS SDK v3 | keep-alive pool of the global dispatcher; SDK HTTP agents | not observed: we never used them in a parent. A pooled socket would be shared like `pg`'s | don't call `fetch` or the SDK in the parent (the take-home API defers the ECS task-id lookup to workers) | per-process dispatcher reset in the child | **Low** (to verify) |
| **sharp** 0.35 (libvips) | libvips thread pool, started by the first image operation | `fork()` refused (`EAGAIN`); no API stops the pool. Loading sharp without using it is fine | use sharp only in workers | stop and restart the libvips pool (libvips has `vips_shutdown()`, but no restart) | **Medium-High** (C library, process-wide state) |
| **pino** 10.4: transports | `pino.transport()` runs in a `worker_threads` worker | `fork()` refused (`EAGAIN`) | `transport.end()` and wait for `'close'` before; new transport after; or create transports only in workers | end and recreate the transport through the hooks | **Low** |
| **pino** 10.4: base bindings | `pid` and `hostname`, captured when the logger is created | every worker logs the parent's pid (seen Dec 5 on the take-home API: requests served by worker 29 logged `"pid":1`) | create the logger in the worker, or set `base` again with a child logger after the fork | refresh `pid` in the child | **Low** |
| **nanoid** 6.0 (pooled ID generators) | a pool of pre-generated random bytes | siblings hand out the same next IDs (18-27 duplicates under load) | `nanoid(65537)` after the fork, which empties and refills the pool | refill pools in the child (or detect a pid change) | **Low**. Node's own `randomUUID`, `randomInt` and `Math.random` are already reset; `uuid` 14 not verified |
| **OpenTelemetry** SDK 0.301 | exporters' timers and HTTP connections | forks (no threads), but the exporter's state is shared; span export after a fork not verified | `sdk.shutdown()` before, new SDK after | stop and start for the SDK; reset batch processors and exporter connections in the child | **Low-Medium** |
| **Next.js** 16.4 | its server calls `listen()` itself; route bundles load on first request; `uncaughtException` swallowed; `unstable_preloadEntries()` is synchronous | `next start` can't be used under a fork manager. Workers re-load every route bundle after the fork. A crash can't be detected, so injected faults needed `process.abort()`. The synchronous preload blocks the parent's event loop for about 11 s | custom server (`next()` + `getRequestHandler()`); preload in the parent's warm-up | a "build the server without listening" mode, an async preload, and a hook to report fatal errors instead of swallowing them | **Medium** (framework API) |
| **NestJS** 12 | calls `listen()` itself; loads `tls` (CA loader thread, fixed in the runtime) | `listen()` unusable under a manager | `app.init()` and `getHttpServer()` | none required; document the pattern | **Low** |
| **Fastify** 5.12 | nothing at load | works: `app.ready()` in the parent, then `app.server` given to the manager | none | none; document the pattern | **None** |
| **Application timers and metrics** (`setInterval`, `perf_hooks` observers) | timers and observers created at load | they run in the parent and in every worker, including workers forked later | start them in workers (`afterFork`); master-only timers through `manager.masterInterval()` | a cron or scheduler library would pause in the parent and resume in workers | **Low** |

## What we would ask each maintainer for

### V8

- **Ask:** public `Isolate` methods to prepare for a fork (optional GC, finish sweeping, flush the concurrent compilers) and to reseed RNGs in a child. Plus a runtime way to keep the heap visible to a child: today `v8_enable_private_mapping_fork_optimization` is a build flag.
- **Why it is needed:** without the optimisation off, a child has no heap and crashes on first use. Without the flush, a fork can catch a compiler or sweeper thread mid-task.
- **Open question:** can the `MADV_DONTFORK` marking be switched per process at run time? Node would then keep the faster `spawn` for processes that never use `node:fork`.

### libuv

- **Ask:** accept the `uv_loop_fork()` fix inside an I/O callback first. It is a bug fix with a test that fails without it, and it is independent of Node.
- **Ask:** `uv_threadpool_stop()` / `uv_threadpool_start()`, loop-thread only, returning `UV_EBUSY` while work is queued, running or waiting for its callback. Alternatively, a way to quiesce the pool and get it restarted after `fork()`.
- **Discussion:** libuv documents `uv_loop_fork()` but not how to make the pool safe across one. Our `pthread_atfork` fix (the child joined the parent's threads at exit) is also a bug fix on its own.

### Node.js

- **The module:** `node:fork` behind `--experimental-fork`. The API surface to review:
  - `fork()` with `gc`, `timeout`, `channel` and `ipc`;
  - `listen()`, `ForkedChild`, `parentChannel` / `parentIpc`;
  - `beforeFork` / `afterFork`.
- **Internals behind it:** platform thread stop/start, crypto cache reset, the CA loader join, and the inspector signal thread kept off.
- **Open items for the API** (from the A4 report):
  - an awaitable `whenReady()` instead of every caller retrying `EBUSY` and `ETIMEDOUT`;
  - opt-in `fork({ keepFds })`, which closes every other inherited socket in the child.
- **Known regression:** slower `child_process.spawn` from the V8 build flag.

### Library maintainers

One request for all of them: implement the stop and start steps through a standard hook, so that an application doesn't need a workaround per library. Three kinds of change cover every library in the table:

1. **Connections** (`pg`, Prisma, ioredis, undici, the AWS SDK, OpenTelemetry exporters). In the child, drop inherited sockets with `destroy()`, never with a protocol-level close (`QUIT`, `Terminate`, TLS `close_notify`). Then reconnect lazily. The parent keeps its connections, so nothing needs to happen there. This is the common case and the cheapest.
2. **Threads** (sharp/libvips, the Prisma 6 engine, pino transports, any addon with a pool). Stop and join every thread in the parent, then start them again in both processes. Each library needs a real implementation; libvips and tokio-based addons have the most work.
3. **Process identity and randomness** (pino's `pid`, nanoid's pool, any cached `process.pid`, any userland RNG pool). Refresh them in the child. Each is a few lines.

## Proposed interface

The hooks in `node:fork` today are synchronous: `beforeFork(fn)` runs in the parent and `afterFork(fn)` in the child, both inside `fork()`. They are enough for the runtime, but not for libraries:

- **Stopping is often asynchronous.** `pool.end()`, `transport.end()` and `sdk.shutdown()` all return promises, and a synchronous hook can't wait for them. fork-server works around this with an `async beforeFork` that it awaits once, before its first fork.
- **The parent has no "start again" step.** A library that stops threads to allow a fork has to restart them in the parent too. Today it can't tell when the fork is done.
- **Libraries can't register without the application.** Every hook in the A1 apps was written by the application, which has to know each library's internals.

A shape to discuss, modelled on `pthread_atfork(prepare, parent, child)` with an asynchronous stop step:

```js
// Registered by the library itself, once, when it is loaded.
const fork = require('node:fork');
fork.register({
  name: 'pg',
  async stop() {},          // parent: quiesce and join threads; may be async
  child() { pool.forgetConnections(); },  // child, synchronous, inside fork()
  parent() {},              // parent, synchronous, after fork() returns
});

// The application, or a manager like fork-server:
await fork.prepare();       // runs every stop(); resolves when the process is fork-safe
const child = fork.fork();  // synchronous; runs child() / parent()
await fork.resume();        // parent: restarts what stop() stopped, if it forks no more
```

Design points for the discussion:

- **Opt-in by feature detection.** Libraries call `register` only if `node:fork` exists, so nothing changes for anyone else.
- **Connection-holding libraries need only `child()`.** Most libraries are in the first category above, and need no `stop()` or `parent()`.
- **Readiness.** `fork.prepare()` could also absorb the `EBUSY` / `ETIMEDOUT` retry by resolving only once the thread pool and V8 background tasks are idle (A4 item 4.4).
- **Forking repeatedly.** A manager that forks many times keeps the process stopped between forks and calls `resume()` only if it stops forking. fork-server's master never resumes: it doesn't serve.
- **Inherited sockets.** `keepFds` (A4 item 4.5) is the safety net for libraries that don't register: the child closes every inherited socket not on the list, so an unaware library at worst reconnects.

## Order of work

1. **libuv `uv_loop_fork()` fix**: smallest and independent. It establishes contact with the libuv maintainers.
2. **Node `node:fork` proposal**: an issue or discussion with the A4 numbers. This is where the hook interface above is decided.
3. **V8 `Isolate` methods and the build-flag trade-off**: needed before `node:fork` can ship without a custom build.
4. **libuv thread pool stop/start**: needed by the Node change.
5. **Libraries, cheapest first**: `pg`, then ioredis, pino and nanoid. Each is a small change that removes a workaround from every app, and they can be prototyped against our patched build before Node ships the interface.
6. **sharp/libvips and native addons with threads**: the most work outside Node, and the least urgent, because "use it only in workers" is a workable rule.
