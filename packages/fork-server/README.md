# fork-server

A prefork HTTP server manager on `node:fork`. The master loads the app once and forks workers that serve it. The manager respawns workers that die, replaces them one at a time (phased restart), recycles them by request count or memory, kills hung ones, and drains them without dropping requests.

Requires the patched Node v26.13.1 from this repo, run with `--experimental-fork`. Linux only.

```js
// server.js: node --experimental-fork server.js
const { start } = require('fork-server');

start({
  workers: 4,
  port: 8080,
  load: async () => {
    const app = await buildApp();          // modules, routes, config: loaded once
    return {
      server: http.createServer(app),      // not listening; the workers listen
      beforeFork: async () => { await db.end(); },   // master, once, before the first fork
      afterFork: async () => { db = connect(); },    // every worker, before it listens
      close: async () => { await db.end(); },        // every worker, after draining
    };
  },
});
```

## Options

| option | default | meaning |
|---|---|---|
| `load` | required | async function returning `{ server, beforeFork?, afterFork?, close?, warm? }` |
| `workers` | 4 | number of workers |
| `port`, `host`, `backlog` | 0, all addresses, 511 | where to listen |
| `accept` | `'auto'` | `'shared'`: the master binds one socket and every worker accepts on it. `'reuseport'`: each worker binds its own socket with `SO_REUSEPORT` (needs a fixed `port`). `'auto'`: `'reuseport'` when `port` is fixed and `net.ipv4.tcp_migrate_req` is 1, otherwise `'shared'`. See "Accept modes" |
| `gc` | true | pre-fork GC (`node:fork`'s default) |
| `heartbeatMs` | 1000 | worker heartbeat interval |
| `hungMs` | 10000 | no heartbeat for this long: the worker is killed and replaced |
| `readyTimeoutMs` | 30000 | a new worker must listen within this time |
| `drainGraceMs` | 5000 | while draining, connections idle for this long are closed |
| `shutdownTimeoutMs` | 30000 | a draining worker exits after this time, finished or not |
| `recycle.requests` | 0 (off) | replace a worker after this many requests (±`recycle.jitter`, default 10%) |
| `recycle.privateMB` | 0 (off) | replace a worker whose private memory (`/proc/<pid>/smaps_rollup`) exceeds this |
| `memoryCheckMs` | 5000 | how often private memory is read |
| `fastExitMs`, `maxBackoffMs` | 5000, 30000 | workers that die younger than `fastExitMs` back off: 0, 1, 2, 4 ... s, up to the cap |
| `signals` | true | `SIGTERM`/`SIGINT`: stop and exit; `SIGUSR2`: phased restart |
| `handoff` | false | a worker drained for a taint, recycle or restart hands its keep-alive connections to its replacement (see "Connection handoff and balancing") |
| `balance` | off | `{ intervalMs, slack: 1, mode: 'move' }`: every `intervalMs`, workers with more than their share of connections (+ `slack`) give up the excess. `'move'` hands them to the least-loaded workers, `'shed'` closes them after their next response |
| `scale` | off | `true` or `{ min, max, ... }`: dynamic scaling by worker event-loop utilization and idle CPU (see "Dynamic scaling"). `workers` is then the starting count (default `min`) |
| `onUncaught` | `'taint'` | `'taint'`: an uncaught exception in a serving worker taints it (see "Tainted workers"). `'crash'`: Node's default, the worker exits and is respawned |

`start()` resolves with the `Manager` once every worker is listening (with `warm`, the cold ones). `manager.restart()` and `manager.stop()` return promises; `manager.scaleState()` returns the scaling inputs (or null). Events (each with `{ event, at, ... }`): `ready`, `fork`, `worker-ready`, `worker-error`, `exit`, `restart-start`, `restart-done`, `recycle`, `hung`, `backoff`, `warning`, `failure`, `slow-heartbeat`, `master-stall`, `warm-start`, `warm-done`, `taint`, `balance`, `scale`, `scale-blocked`, `stop` (with `handoffs: { moved, dropped }`). Timing uses the monotonic clock; if the master's own check runs more than `hungMs/2` late (the machine or VM stalled), workers get a fresh heartbeat window instead of being killed.

## Serve cold, then roll onto warm workers

If `load()` returns `warm`, the manager forks the workers as soon as `load()` returns, then runs `warm()` in the master while they serve. When it resolves, a phased restart (`restart-start`/`restart-done` with `reason: 'warm'`) replaces every worker with a fork of the warmed master. Respawns wait until `warm()` is done, so no worker is forked from a half-warmed master. If `warm()` throws, the manager emits `failure` and the cold workers keep serving.

`warm()` runs in the master, so the master rules apply to it: when it resolves, nothing it opened may still be open (listening sockets, client pools, timers, threads). It should also yield: while it blocks the event loop, the master can't respawn or check heartbeats, and a block longer than `hungMs/2` shows up as a `master-stall`.

## Tainted workers

A worker that hits an uncaught exception, or whose app calls `require('fork-server').taint(reason)`, is no longer trusted, but it doesn't crash. Crashing would fail every request in flight on it, and the requests on connections still queued on its socket.

1. The worker sends `taint` to the master and keeps serving. With `onUncaught: 'taint'` the manager installs an `uncaughtException` handler in each worker; the app's own handlers still run.
2. The master emits `taint` and queues a replacement, like a recycle. Replacements run one at a time, and each one listens before the worker it replaces is told to drain. So a fault that taints every worker at once retires them in turn, and capacity never drops.
3. The tainted worker drains and exits with code 0. Its exit isn't respawned: its slot already has the replacement.

Before it listens, a worker's uncaught exceptions still end it (`worker-error` or an exit before ready, with backoff). A tainted worker that crashes before its replacement is ready is respawned as usual. Unhandled rejections taint too when Node raises them as uncaught exceptions (its default), unless the app handles them (Next.js does).

## Connection handoff and balancing

Keep-alive connections stay on the worker that accepted them. After a worker is replaced or dies, its clients reconnect to whichever workers are listening at that moment and stay there, so a new worker can sit mostly idle while others are overloaded.

- **`handoff: true`:** a worker drained because it is being replaced (taint, recycle, phased restart; not `stop`) doesn't close its keep-alive connections. Each idle one moves to its replacement through the master: the worker stops reading it, sends its descriptor over `node:fork`'s IPC channel (`fork({ ipc: true })`, so every worker gets one), and closes its own copy, which doesn't end the connection. Busy connections move once their response is flushed. Clients don't reconnect, and nothing they send is lost: a connection only moves when nothing has been read from it since its last response.
- **`balance: { intervalMs }`:** workers report their connection counts in heartbeats. Every `intervalMs` the master asks each worker holding more than its share (+ `slack`) to give up the excess. `mode: 'move'` hands the connections over as above, to the least-loaded workers; `mode: 'shed'` (no IPC needed) closes them after their next response, and their clients reconnect wherever the kernel sends them.

A crashed worker's connections can't be handed over: they are gone with it. Balancing still moves the survivors' extra connections to its replacement.

## Dynamic scaling

With `scale`, the number of workers follows the load: a worker is added while the workers are busy and the CPU has room for one more, and removed when the others could carry its load. Use it when the host or container has more cores than the steady load needs, or shares them with other work; for a fixed share of a dedicated machine, a fixed `workers` count does as well.

Inputs, read by the master every `intervalMs`:

- **Event-loop utilization (ELU)** of every worker, sent in each heartbeat: the share of time its loop ran code rather than waited. A worker near 1 can't take more requests; one near 0 is mostly idle (or waiting on I/O, which another worker wouldn't speed up).
- **Idle CPU** (`cpu.js`), the smaller of two views: the container's cgroup quota minus its usage (cgroup v2 or v1), and idle time on the host's CPUs this process may run on (`/proc/stat`, restricted to its cpuset; steal counts as busy). Without `/proc`, headroom is unknown and only `max` bounds scaling.

| option | default | meaning |
|---|---|---|
| `min`, `max` | 1, CPU capacity | worker count bounds; capacity is the cgroup quota or the available CPUs, rounded up |
| `intervalMs` | 1000 | how often the master decides |
| `upElu`, `upWindowMs` | 0.7, 3000 | add a worker when the workers' average ELU over the window is at least this... |
| `minHeadroomCores` | 0.5 | ...and at least this much CPU is idle. Otherwise the master emits `scale-blocked` (at most once per `upCooldownMs`): a worker would only compete for the same cores |
| `downElu`, `downWindowMs` | 0.4, 30000 | remove one when the same load spread over one worker fewer would average below this (`elu × n / (n − 1)`), over the window |
| `upCooldownMs`, `downCooldownMs` | 5000, 30000 | time since the last change before the next one. A new worker runs slowly for its first second (copy-on-write faults), so the up window starts after that |
| `cpu` | `cpu.js` | `() => ({ capacityCores, headroomCores })`, for tests or other CPU sources |

One change at a time, in the replacement queue, and only while every slot has a serving worker and nothing is being replaced. Adding forks a worker into a new slot, then moves its share of the keep-alive connections to it (as `balance` would); removing drains the last slot's worker with handoff, so its connections move to the others and its exit isn't respawned. Scaling turns on the IPC channel for this. A worker that dies while scaled up is respawned in its slot, as usual.

Events: `scale` (`{ from, to, why: 'busy' | 'idle', elu, headroomCores | projectedElu }`) and `scale-blocked` (`{ workers, elu, headroomCores }`).

Per-worker resources (database pools, concurrency limits) are fixed when a worker forks: size them for `max` workers, so that the total stays within budget at any count.

## How a worker drains

On a phased restart, a recycle or a stop, the master first starts the replacement and waits for it to listen. Then it tells the old worker to drain:

1. The old worker stops listening. It uses `net.Server`'s close, not `http.Server.close()`, because the latter closes idle keep-alive connections at once, racing clients that are sending on them.
2. Every response from then on carries `Connection: close`, so keep-alive clients reconnect, to another worker.
3. Connections still idle after `drainGraceMs` are closed.
4. The app's `close()` runs, and the worker exits once its last connection ends, or at `shutdownTimeoutMs`.

## Accept modes

- **`shared`:** connections queued on the socket stay there when a worker exits, so the other workers pick them up and restarts lose nothing. Long-lived keep-alive connections can end up unevenly spread across workers. In the A2 measurements, light apps lost 9-18% throughput to this.
- **`reuseport`:** the kernel spreads connections by hash. When a worker closes its socket, connections queued on it are reset, unless `net.ipv4.tcp_migrate_req=1` (Linux 5.14+, per network namespace). With it on, the kernel moves them to another worker's socket. The manager warns at start when the setting is off.

## Rules for code around `start()`

Everything in the master's memory at the fork is copied into every worker, including event listeners and timers. So:

- Don't install `process.on('SIGTERM')` and similar handlers in the master yourself; use the manager's signals or events. Handlers you add are inherited by every worker. The manager removes its own handlers in each worker.
- Code after `await start()` runs only in the master. In a worker, `start()` never resolves.
- The master forks again later (respawns, restarts, scaling), and each new worker inherits whatever the master holds at that moment. For the master's own periodic work after `start()`, use `manager.masterInterval(fn, ms)`: a plain `setInterval` would also run in every worker forked after it. Don't open connections in the master (no `fetch`, no pools) at any point.
- Read `doc/fork-safety.md` (connections, ID generators, timers, threads).
