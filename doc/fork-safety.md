# Fork-safety checklist for application code (first version)

For apps run under `node:fork` (patched Node v26.13.1, `--experimental-fork`): a master loads the app once, then forks workers that serve requests. Each item comes from a failure seen in the A1 runs (`apps/A1_MATRIX.md`).

## The rule

Everything that is alive in the master at the fork is alive in every worker: open sockets, pools, timers, library state. Workers share the underlying descriptors with the master and with each other. Close what must not be shared before the fork, and open it again in each worker.

```js
const { fork, listen, beforeFork, afterFork } = require('node:fork');

const app = await loadApp();          // modules, routes, config: share these
const { fd } = listen({ port: 8080 }); // the master never accepts

for (let i = 0; i < 4; i++) {
  if (fork() === 0) {                 // worker
    await app.openConnections();
    app.server.listen({ fd });
    break;
  }
}
```

## Checklist

1. **Database and cache connections: open them in the worker, never share them.** A pooled connection inherited by several workers crosses replies (one worker gets another's query result), hangs requests, and can leave workers unable to shut down. Close pools in `beforeFork` (`pool.end()`, `prisma.$disconnect()`), or don't connect in the master at all, and create new ones after the fork.
2. **Never `end()` or `quit()` an inherited connection in a worker.** `socket.end()` sends a TCP FIN that closes the master's connection too, and client `quit()` commands do the same at the protocol level. If a worker inherits a socket it must not use, `socket.destroy()` closes only the worker's copy.
3. **Inherited client sockets keep reading.** A socket that is active in the master is active in each worker's event loop too: a worker can read data meant for the master. `destroy()` such sockets first thing in the worker.
4. **Pooled ID generators repeat across workers.** Node's own `crypto.randomUUID()`, `randomInt()` and `Math.random()` are reset in every worker. Userland pools are not: nanoid keeps a pool of pre-generated characters, and every worker hands out the same next IDs. Refill it in `afterFork`: `nanoid(65537)` (longer than any pool nanoid keeps, so it refills from fresh random bytes). For other libraries with an internal pool, create the generator in the worker.
5. **Intervals and scheduled jobs created at load run in the master and in every worker.** A job meant to run once runs N + 1 times. Start them in a worker (one designated worker for singleton jobs), or clear them in `beforeFork`.
6. **Libraries with their own threads block the fork.** `fork()` refuses (`EAGAIN`) while any extra thread or `worker_threads` worker is alive:
   - pino transports (`pino.transport()`): end the transport in `beforeFork` and create a new one in `afterFork`, or create transports only in workers.
   - sharp: its thread pool persists after first use; use sharp only in workers.
   - Prisma 6 with the Rust query engine: connecting starts threads that `$disconnect()` doesn't stop; load the client in the master but connect only in workers, or use Prisma 7 with a driver adapter.
   - Native addons in general: initialise them in workers.
7. **Frameworks that call `listen()` themselves need their server object.** Build the app without listening (NestJS: `app.init()` and `app.getHttpServer()`; Next.js: a custom server with `next()` and `getRequestHandler()`), then call `server.listen({ fd })` in each worker. `next start` can't be used.
8. **Retry `EBUSY` and `ETIMEDOUT`.** They mean thread pool work or a background V8 task was in flight; let the event loop run (`setImmediate`) and fork again.
9. **Expect uneven load across workers on a shared socket.** Workers sharing one inherited socket split keep-alive connections unevenly (6 to 34 of 64 on one worker in A2); light apps lost 9-18% throughput to it. Binding a socket per worker after the fork with `server.listen({ port, reusePort: true })` spreads them by hash, within 3% of `cluster` on the same binary for most apps; it gives up the master-held socket, so connections queued on a worker that exits are reset. With short connections (one request each) both spread evenly and beat `cluster` 1.6-2x, because `cluster`'s primary accepts every connection itself.
10. **`process.uptime()` and `performance.timeOrigin` count from the master's start** in every worker.
