'use strict';
// fork-server: a prefork HTTP server manager on node:fork.
//
//   const { start } = require('fork-server');
//   const manager = await start({ load, workers: 4, port: 8080 });
//
// Run with the patched Node and --experimental-fork. See README.md.

const { EventEmitter } = require('events');
const { closeSync, readFileSync } = require('fs');
const { runWorker, privateMB, taint } = require('./worker');
const { createCpuSampler } = require('./cpu');

const defaults = {
  workers: 4,
  port: 0,
  host: undefined,
  // 'auto': 'reuseport' when the port is fixed and the kernel migrates
  // queued connections (net.ipv4.tcp_migrate_req=1), else 'shared'.
  accept: 'auto', // 'auto' | 'shared' | 'reuseport'
  backlog: 511,
  gc: true, // pre-fork GC (node:fork's default)
  heartbeatMs: 1000,
  hungMs: 10000,
  readyTimeoutMs: 30000,
  drainGraceMs: 5000,
  shutdownTimeoutMs: 30000,
  memoryCheckMs: 5000,
  recycle: { requests: 0, privateMB: 0, jitter: 0.1 },
  fastExitMs: 5000, // a worker dying sooner than this counts towards backoff
  maxBackoffMs: 30000,
  signals: true, // SIGTERM/SIGINT stop, SIGUSR2 phased restart
  // 'taint': an uncaught exception in a serving worker taints it (replaced,
  // then drained). 'crash': Node's default, the worker exits.
  onUncaught: 'taint',
  // Needs the IPC channel of node:fork (fork({ ipc: true })):
  // handoff: a worker drained for a taint, recycle or restart hands its
  // keep-alive connections to its replacement instead of closing them.
  handoff: false,
  // balance: every intervalMs, workers holding more than their share of
  // connections (+ slack) give up the excess: 'move' hands them to the
  // least-loaded workers, 'shed' closes them after their next response so
  // their clients reconnect. 0: off.
  balance: { intervalMs: 0, slack: 1, mode: 'move' },
  // Dynamic scaling (scale: true or an object, see scaleDefaults): the master
  // adds a worker while workers are busy and the CPU has room, and removes one
  // when the rest could carry the load. Off by default.
  scale: null,
};

const scaleDefaults = {
  min: 1,
  max: 0, // 0: the CPU capacity (cgroup quota or available CPUs), rounded up
  intervalMs: 1000, // how often the master decides
  // Up: the workers' average event-loop utilization over upWindowMs is at
  // least upElu, and at least minHeadroomCores of CPU are idle.
  upElu: 0.7,
  upWindowMs: 3000,
  minHeadroomCores: 0.5,
  // Down: the same load spread over one worker fewer would average below
  // downElu, over downWindowMs.
  downElu: 0.4,
  downWindowMs: 30000,
  // Time since the last change before the next one. A new worker runs slowly
  // for its first second, so the up window starts after that.
  upCooldownMs: 5000,
  downCooldownMs: 30000,
  // () => ({ capacityCores, headroomCores, ... }), sampled every intervalMs.
  // Default: cpu.js (cgroup quota and usage, host /proc/stat).
  cpu: null,
};

const never = new Promise(() => {});

class Manager extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = {
      ...defaults, ...opts,
      recycle: { ...defaults.recycle, ...opts.recycle },
      balance: { ...defaults.balance, ...opts.balance },
    };
    this.scale = opts.scale ? { ...scaleDefaults, ...(opts.scale === true ? {} : opts.scale) } : null;
    if (this.scale) {
      const sc = this.scale;
      if (!(sc.min >= 1) || (sc.max && sc.max < sc.min)) throw new Error('scale: need 1 <= min <= max');
      if (!(sc.downElu > 0 && sc.downElu < sc.upElu && sc.upElu <= 1)) {
        throw new Error('scale: need 0 < downElu < upElu <= 1');
      }
      // Without explicit workers, start at min.
      this.opts.workers = opts.workers ?? sc.min;
    }
    if (!['move', 'shed'].includes(this.opts.balance.mode)) {
      throw new Error(`balance.mode must be 'move' or 'shed', got ${this.opts.balance.mode}`);
    }
    // Scaling moves connections too: onto a new worker, off a removed one.
    this.useIpc = this.opts.handoff || !!this.scale ||
      (this.opts.balance.intervalMs > 0 && this.opts.balance.mode === 'move');
    this.handoffs = { moved: 0, dropped: 0 };
    if (!['taint', 'crash'].includes(this.opts.onUncaught)) {
      throw new Error(`onUncaught must be 'taint' or 'crash', got ${this.opts.onUncaught}`);
    }
    if (!['auto', 'shared', 'reuseport'].includes(this.opts.accept)) {
      throw new Error(`accept must be 'auto', 'shared' or 'reuseport', got ${this.opts.accept}`);
    }
    if (this.opts.accept === 'auto') {
      this.opts.accept = this.opts.port && readSysctl('net/ipv4/tcp_migrate_req') === '1' ? 'reuseport' : 'shared';
    }
    if (this.opts.accept === 'reuseport' && !this.opts.port) {
      throw new Error("accept: 'reuseport' needs a fixed port");
    }
    this.app = null;
    this.sock = null; // { fd, port } in shared mode
    this.port = this.opts.port;
    this.slots = []; // slot -> current worker record
    this.workers = new Map(); // pid -> record (current, starting and draining)
    this.generation = 0;
    this.pending = 0; // retirements (taint, recycle) queued or running
    this.stopping = false;
    this.queue = Promise.resolve(); // replacements run one at a time
    this.timers = new Set(); // every master timer, cleared in a forked child
    this.signalHandlers = [];
    this.isWorker = false;
  }

  // ---- master timers (a forked child must not run them) ----

  _timeout(fn, ms) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  _interval(fn, ms) {
    const t = setInterval(fn, ms);
    this.timers.add(t);
    return t;
  }

  _clear(t) {
    clearTimeout(t);
    this.timers.delete(t);
  }

  _sleep(ms) {
    return new Promise((r) => this._timeout(r, ms));
  }

  _emit(event, data = {}) {
    this.emit(event, { event, at: Date.now(), ...data });
  }

  // ---- start ----

  async start() {
    const o = this.opts;
    const t0 = performance.now();
    this.app = await o.load();
    if (!this.app || !this.app.server) throw new Error('load() must return { server }');
    if (this.app.beforeFork) await this.app.beforeFork();
    if (o.accept === 'shared') {
      const { listen } = require('node:fork');
      this.sock = listen({ port: o.port, host: o.host, backlog: o.backlog });
      this.port = this.sock.port;
    } else {
      const migrate = readSysctl('net/ipv4/tcp_migrate_req');
      this.migrate = migrate;
      if (migrate !== '1') {
        this._emit('warning', {
          message: 'net.ipv4.tcp_migrate_req is not 1: connections queued on an exiting ' +
            "worker's socket are reset during restarts",
          value: migrate,
        });
      }
    }
    if (o.signals) this._installSignals();
    if (this.scale) {
      const sc = this.scale;
      this._cpu = typeof sc.cpu === 'function' ? sc.cpu : createCpuSampler();
      const first = this._cpu(); // the baseline for the first interval
      this.maxWorkers = sc.max || Math.max(sc.min, Math.ceil(first.capacityCores ?? sc.min));
      o.workers = Math.min(this.maxWorkers, Math.max(sc.min, o.workers));
      this.cpuState = first;
    }
    const started = [];
    for (let slot = 0; slot < o.workers; slot++) {
      started.push(this._spawn(slot, 'start'));
      // In a forked child the loop must not go on: it would fork again.
      if (this.isWorker) return never;
    }
    const recs = await Promise.all(started);
    for (const r of recs) this.slots[r.slot] = r;
    // Check at least four times per hungMs, so a late check (hungMs/2) means a stall.
    this._lastCheck = performance.now();
    this._monitor = this._interval(() => this._check(), Math.min(o.heartbeatMs, o.hungMs / 4, 1000));
    if (o.balance.intervalMs > 0) {
      this._balanceTimer = this._interval(() => this._balance(), o.balance.intervalMs);
    }
    if (o.recycle.privateMB > 0) {
      this._memTimer = this._interval(() => this._checkMemory(), o.memoryCheckMs);
    }
    if (this.scale) {
      this._lastScaleAt = performance.now();
      this._scaleTimer = this._interval(() => this._scaleTick(), this.scale.intervalMs);
    }
    this._emit('ready', {
      port: this.port, accept: o.accept, bootMs: ms(t0),
      scale: this.scale ? { min: this.scale.min, max: this.maxWorkers, capacityCores: this.cpuState.capacityCores } : undefined,
      workers: recs.map((r) => ({ pid: r.pid, slot: r.slot, forkMs: r.forkMs, readyMs: r.readyMs })),
    });
    // Serve cold, then roll onto warm workers: the master warms itself after
    // the first workers listen, then replaces them with forks of the warm
    // master. It runs in the replacement queue, so no respawn forks a
    // half-warmed master.
    if (this.app.warm) {
      this.warmed = this._enqueue(() => this._warm());
    }
    return this;
  }

  async _warm() {
    const t0 = performance.now();
    this._emit('warm-start', {});
    try {
      await this.app.warm();
    } catch (e) {
      // The cold workers keep serving.
      this._emit('failure', { error: `warm: ${e?.stack || e}` });
      return;
    }
    if (this.stopping) return;
    this._emit('warm-done', { ms: ms(t0) });
    await this._roll('warm');
  }

  _installSignals() {
    const on = (sig, fn) => {
      process.on(sig, fn);
      this.signalHandlers.push([sig, fn]);
    };
    const stop = () => this.stop().then(() => process.exit(0));
    on('SIGTERM', stop);
    on('SIGINT', stop);
    on('SIGUSR2', () => this.restart().catch((e) => this._emit('failure', { error: String(e) })));
  }

  // ---- forking ----

  // Forks one worker for `slot` and resolves with its record once it's ready.
  // In the forked child this never resolves: the child becomes the worker.
  async _spawn(slot, reason) {
    if (this.isWorker) return never;
    const o = this.opts;
    const { fork } = require('node:fork');
    const tf = performance.now();
    let child;
    for (let attempt = 0; ; attempt++) {
      try {
        child = fork({ channel: true, gc: o.gc, ipc: this.useIpc });
        break;
      } catch (e) {
        // Thread pool work or a V8 background task in flight: let the loop
        // turn and try again.
        if ((e.code !== 'EBUSY' && e.code !== 'ETIMEDOUT') || attempt > 200) throw e;
        await new Promise((r) => setImmediate(r));
      }
    }
    if (child === 0) {
      this._becomeWorker(slot);
      return never;
    }
    const rec = {
      pid: child.pid, slot, generation: ++this.generation, child, reason,
      state: 'starting', startedAt: performance.now(), forkMs: ms(tf), readyMs: null,
      lastHb: performance.now(), requests: 0, privateMB: null, conns: 0,
      recycleAt: jittered(o.recycle.requests, o.recycle.jitter),
    };
    this.workers.set(rec.pid, rec);
    this._emit('fork', { pid: rec.pid, slot, reason, forkMs: rec.forkMs });
    const ready = new Promise((resolve, reject) => {
      rec.resolveReady = resolve;
      rec.rejectReady = reject;
    });
    this._listen(rec, tf);
    const timer = this._timeout(() => {
      rec.rejectReady(new Error(`worker ${rec.pid} not ready within ${o.readyTimeoutMs} ms`));
      rec.child.kill('SIGKILL');
    }, o.readyTimeoutMs);
    try {
      await ready;
    } finally {
      this._clear(timer);
    }
    return rec;
  }

  _listen(rec, tf) {
    const ch = rec.child.channel;
    let buf = '';
    ch.setEncoding('utf8');
    ch.on('error', () => {});
    ch.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        let msg;
        try { msg = JSON.parse(buf.slice(0, i)); } catch { msg = null; }
        buf = buf.slice(i + 1);
        if (msg) this._onMessage(rec, msg, tf);
      }
    });
    rec.child.on('exit', (code, signal) => this._onExit(rec, code, signal));
    // Connections a worker hands over: forward each to another worker.
    if (rec.child.ipc) {
      rec.child.ipc.on('message', (msg, handle) => {
        if (msg.t === 'conn' && handle) this._forwardConn(rec, handle);
      });
    }
  }

  _onMessage(rec, msg, tf) {
    if (msg.t === 'ready') {
      rec.state = 'ready';
      rec.readyMs = ms(tf);
      rec.lastHb = performance.now();
      this._emit('worker-ready', { pid: rec.pid, slot: rec.slot, readyMs: rec.readyMs });
      rec.resolveReady(rec);
    } else if (msg.t === 'hb') {
      const now = performance.now();
      const gap = now - rec.lastHb;
      if (gap > 3 * this.opts.heartbeatMs) {
        this._emit('slow-heartbeat', {
          pid: rec.pid, slot: rec.slot, gapMs: gap, lagMaxMs: msg.lagMaxMs, transitMs: now - msg.sentAt,
        });
      }
      rec.lastHb = now;
      rec.requests = msg.requests;
      rec.conns = msg.conns ?? 0;
      if (this.scale && typeof msg.elu === 'number') {
        (rec.elu ??= []).push({ at: now, v: msg.elu });
        const keep = Math.max(this.scale.upWindowMs, this.scale.downWindowMs) + this.opts.heartbeatMs;
        while (rec.elu.length && rec.elu[0].at < now - keep) rec.elu.shift();
      }
    } else if (msg.t === 'taint') {
      // Granted by queueing its replacement: the worker keeps serving until
      // the replacement listens, then gets the drain. Replacements run one at
      // a time, so many taints at once retire workers in turn.
      if (rec.state !== 'ready' || rec.tainted) return;
      rec.tainted = true;
      this._emit('taint', { pid: rec.pid, slot: rec.slot, reason: msg.reason, queued: this.pending });
      if (this.slots[rec.slot] === rec && !rec.recycling) this._retire(rec, 'taint');
    } else if (msg.t === 'error') {
      this._emit('worker-error', { pid: rec.pid, slot: rec.slot, error: msg.error });
      rec.rejectReady(new Error(msg.error));
    }
  }

  _onExit(rec, code, signal) {
    this.workers.delete(rec.pid);
    const lifeMs = performance.now() - rec.startedAt;
    this._emit('exit', { pid: rec.pid, slot: rec.slot, code, signal, state: rec.state, lifeMs, requests: rec.requests });
    if (rec.state === 'starting') rec.rejectReady(new Error(`worker ${rec.pid} exited before ready (${code ?? signal})`));
    // Respawn only the slot's current worker, and only if nobody asked it to go.
    if (this.stopping || rec.state === 'draining' || this.slots[rec.slot] !== rec) return;
    const fails = lifeMs < this.opts.fastExitMs ? (rec.fastFails ?? 0) + 1 : 0;
    this.slots[rec.slot] = null;
    this._respawn(rec.slot, fails);
  }

  // Forks a replacement for a slot whose worker died. Workers that keep dying
  // young back off: no delay for the first, then 1 s, 2 s, ... up to the cap.
  _respawn(slot, fails) {
    const delay = fails <= 1 ? 0 : Math.min(this.opts.maxBackoffMs, 1000 * 2 ** (fails - 2));
    if (delay > 0) this._emit('backoff', { slot, delayMs: delay, fastFails: fails });
    this._enqueue(async () => {
      if (delay) await this._sleep(delay);
      // The slot may be gone (scaled down) or already refilled.
      if (this.stopping || slot >= this.slots.length || this.slots[slot]) return;
      let neu;
      try {
        neu = await this._spawn(slot, 'respawn');
      } catch (e) {
        this._emit('failure', { slot, error: String(e.message) });
        this._respawn(slot, fails + 1);
        return;
      }
      neu.fastFails = fails;
      this.slots[slot] = neu;
    });
  }

  // ---- replacement ----

  _enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  // Replaces the worker in `slot`: fork the new one, wait for it to listen,
  // then drain the old one.
  async _replace(slot, reason) {
    const old = this.slots[slot];
    if (this.stopping) return;
    const neu = await this._spawn(slot, reason);
    if (this.stopping) {
      this._drain(neu, 'stop');
      return;
    }
    this.slots[slot] = neu;
    if (old && this.workers.has(old.pid)) this._drain(old, reason);
  }

  // Sends a handed-over connection to the slot's current worker when it
  // comes from a worker being replaced, else to the least-loaded worker.
  // The master closes its own descriptor once it is sent.
  _forwardConn(from, handle) {
    const ok = (r) => r && r !== from && r.state === 'ready' && r.child.ipc?.connected;
    let to = from.state === 'draining' && ok(this.slots[from.slot]) ? this.slots[from.slot] : null;
    if (!to) {
      for (const r of this.workers.values()) {
        if (ok(r) && (!to || r.conns < to.conns)) to = r;
      }
    }
    if (!to) {
      // Nobody can take it: closing the last descriptors ends it, and the
      // client reconnects.
      this.handoffs.dropped++;
      handle.close();
      return;
    }
    to.conns++; // until its next heartbeat
    this.handoffs.moved++;
    to.child.ipc.send({ t: 'conn' }, handle, () => handle.close());
  }

  // Asks workers over their share of connections to give up the excess.
  _balance(mode = this.opts.balance.mode) {
    const { slack } = this.opts.balance;
    const live = this.slots.filter((r) => r && r.state === 'ready');
    if (live.length < 2) return;
    const total = live.reduce((a, r) => a + r.conns, 0);
    const fair = total / live.length;
    for (const r of live) {
      const n = Math.floor(r.conns - fair);
      if (r.conns > fair + slack && n > 0 && !r.child.channel.destroyed) {
        r.child.channel.write(`${JSON.stringify({ t: 'balance', mode, n })}\n`);
        this._emit('balance', { pid: r.pid, slot: r.slot, mode, n, conns: r.conns, fair: Math.round(fair * 10) / 10 });
        r.conns -= n;
      }
    }
  }

  _drain(rec, reason) {
    if (rec.state === 'draining') return;
    rec.state = 'draining';
    rec.drainAt = performance.now();
    // Hand connections over only when something replaces this worker, or
    // when it is scaled away and the others take them.
    const handoff = reason !== 'stop' && (this.opts.handoff || (reason === 'scale-down' && this.useIpc));
    if (!rec.child.channel.destroyed) {
      rec.child.channel.write(`${JSON.stringify({ t: 'drain', reason, handoff })}\n`);
    }
    // A worker that ignores the drain is killed after the shutdown timeout.
    this._timeout(() => {
      if (this.workers.has(rec.pid)) rec.child.kill('SIGKILL');
    }, this.opts.shutdownTimeoutMs + 2000);
  }

  // Phased restart: every slot in turn.
  restart() {
    return this._enqueue(() => this._roll('restart'));
  }

  // Replaces every slot in turn. Runs inside the queue.
  async _roll(reason) {
    const t0 = performance.now();
    this._emit('restart-start', { reason, workers: this.slots.map((r) => r?.pid) });
    for (let slot = 0; slot < this.slots.length; slot++) {
      if (this.stopping) return;
      await this._replace(slot, reason);
    }
    this._emit('restart-done', { reason, ms: ms(t0), workers: this.slots.map((r) => r?.pid) });
  }

  _check() {
    const now = performance.now();
    const o = this.opts;
    // Intervals use the monotonic clock: a wall-clock step (NTP, a VM
    // resyncing after the host slept) must not make every worker look silent.
    // If the master's own check ran late, the whole machine (or the master)
    // stalled and the silence says nothing about the workers: give each a
    // fresh window instead of killing them all at once.
    const lateMs = now - this._lastCheck;
    this._lastCheck = now;
    if (lateMs > o.hungMs / 2) {
      this._emit('master-stall', { gapMs: Math.round(lateMs) });
      for (const rec of this.workers.values()) rec.lastHb = now;
      return;
    }
    for (const rec of this.workers.values()) {
      if (rec.state === 'ready' && now - rec.lastHb > o.hungMs) {
        // _onExit respawns it: it is still the slot's current worker.
        rec.state = 'hung';
        this._emit('hung', { pid: rec.pid, slot: rec.slot, silentMs: now - rec.lastHb });
        rec.child.kill('SIGKILL');
      }
      if (rec.state === 'ready' && rec.recycleAt && rec.requests >= rec.recycleAt && !rec.recycling &&
          this.slots[rec.slot] === rec) {
        this._recycle(rec, 'requests');
      }
    }
  }

  // ---- dynamic scaling ----

  // Average over `recs` of each worker's mean ELU over the last windowMs; null
  // if no worker reported in that window.
  _windowElu(recs, windowMs, now) {
    let sum = 0;
    let n = 0;
    for (const r of recs) {
      const xs = (r.elu || []).filter((e) => e.at >= now - windowMs);
      if (!xs.length) continue;
      sum += xs.reduce((a, e) => a + e.v, 0) / xs.length;
      n++;
    }
    return n ? sum / n : null;
  }

  // A timer for the master's own periodic work after start() (metrics, logs).
  // Workers forked later don't inherit it, unlike a plain setInterval in the
  // master. Returns a function that clears it.
  masterInterval(fn, ms) {
    const t = this._interval(fn, ms);
    return () => this._clear(t);
  }

  // Current scaling inputs, for monitoring.
  scaleState() {
    if (!this.scale) return null;
    const now = performance.now();
    const live = this.slots.filter((r) => r && r.state === 'ready');
    return {
      workers: this.slots.length, min: this.scale.min, max: this.maxWorkers,
      eluUp: round3(this._windowElu(live, this.scale.upWindowMs, now)),
      eluDown: round3(this._windowElu(live, this.scale.downWindowMs, now)),
      cpu: roundAll(this.cpuState),
    };
  }

  _scaleTick() {
    const sc = this.scale;
    const now = performance.now();
    this.cpuState = this._cpu();
    // Decide only when every slot has a serving worker and nothing else is
    // being replaced: the queue would run the change after that anyway, on
    // stale numbers.
    if (this.stopping || this._scaling || this.pending > 0) return;
    const live = this.slots.filter((r) => r && r.state === 'ready');
    const n = this.slots.length;
    if (live.length !== n) return;
    const since = now - this._lastScaleAt;
    const headroom = this.cpuState.headroomCores;
    const up = this._windowElu(live, sc.upWindowMs, now);
    if (n < this.maxWorkers && up !== null && up >= sc.upElu && since >= sc.upCooldownMs) {
      // Unknown headroom (no /proc): max bounds it.
      if (headroom === null || headroom >= sc.minHeadroomCores) {
        this._scaleTo(n + 1, 'busy', { elu: round3(up), headroomCores: round3(headroom) });
        return;
      }
      // Busy, but another worker would only compete for the same cores.
      if (!this._blockedAt || now - this._blockedAt >= sc.upCooldownMs) {
        this._blockedAt = now;
        this._emit('scale-blocked', { workers: n, elu: round3(up), headroomCores: round3(headroom) });
      }
    }
    if (n > sc.min && since >= sc.downCooldownMs) {
      const down = this._windowElu(live, sc.downWindowMs, now);
      if (down !== null && (down * n) / (n - 1) < sc.downElu) {
        this._scaleTo(n - 1, 'idle', { elu: round3(down), projectedElu: round3((down * n) / (n - 1)) });
      }
    }
  }

  // Adds or removes one worker, in the replacement queue. A new worker gets
  // its share of the keep-alive connections right away; a removed one drains,
  // handing its connections to the others.
  _scaleTo(to, why, info) {
    const from = this.slots.length;
    this._scaling = true;
    this._lastScaleAt = performance.now();
    this._emit('scale', { from, to, why, ...info });
    return this._enqueue(async () => {
      try {
        if (this.stopping) return;
        if (to > this.slots.length) {
          const slot = this.slots.length;
          this.slots.push(null);
          let neu;
          try {
            neu = await this._spawn(slot, 'scale-up');
          } catch (e) {
            if (this.slots.length === slot + 1 && !this.slots[slot]) this.slots.pop();
            this._emit('failure', { slot, error: `scale-up: ${e.message}` });
            return;
          }
          if (this.stopping) return void this._drain(neu, 'stop');
          this.slots[slot] = neu;
          this._balance('move');
        } else if (to < this.slots.length && this.slots.length > 1) {
          const rec = this.slots.pop();
          if (rec && this.workers.has(rec.pid)) this._drain(rec, 'scale-down');
        }
      } finally {
        this._scaling = false;
        this._lastScaleAt = performance.now();
      }
    });
  }

  _checkMemory() {
    const limit = this.opts.recycle.privateMB;
    for (const rec of this.workers.values()) {
      if (rec.state !== 'ready') continue;
      rec.privateMB = privateMB(rec.pid);
      if (rec.privateMB !== null && rec.privateMB > limit && !rec.recycling && this.slots[rec.slot] === rec) {
        this._recycle(rec, 'memory');
      }
    }
  }

  _recycle(rec, why) {
    this._emit('recycle', { pid: rec.pid, slot: rec.slot, why, requests: rec.requests, privateMB: rec.privateMB });
    this._retire(rec, `recycle-${why}`);
  }

  // Queues the replacement of a worker that is still serving: fork the new
  // one, wait for it to listen, then drain this one (whose exit isn't
  // respawned).
  _retire(rec, reason) {
    rec.recycling = true;
    this.pending++;
    this._enqueue(() => (this.slots[rec.slot] === rec ? this._replace(rec.slot, reason) : null))
      .catch((e) => this._emit('failure', { error: String(e.message) }))
      .finally(() => this.pending--);
  }

  // ---- stop ----

  async stop() {
    if (this.stopping) return this._stopped;
    this.stopping = true;
    this._stopped = (async () => {
      const exits = [...this.workers.values()].map((r) => new Promise((res) => {
        if (!this.workers.has(r.pid)) return res();
        r.child.once('exit', () => res());
      }));
      for (const r of this.workers.values()) this._drain(r, 'stop');
      await Promise.all(exits);
      for (const t of this.timers) clearTimeout(t);
      this.timers.clear();
      if (this.sock) closeSync(this.sock.fd);
      for (const [sig, fn] of this.signalHandlers) process.off(sig, fn);
      this._emit('stop', { handoffs: this.handoffs });
    })();
    return this._stopped;
  }

  // ---- in the forked child ----

  _becomeWorker(slot) {
    this.isWorker = true;
    // The master's timers, signal handlers and listeners stay behind.
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const [sig, fn] of this.signalHandlers) process.off(sig, fn);
    this.signalHandlers = [];
    this.removeAllListeners();
    const o = this.opts;
    runWorker(this.app, {
      slot, accept: o.accept, fd: this.sock?.fd, port: this.port, host: o.host,
      heartbeatMs: o.heartbeatMs, drainGraceMs: o.drainGraceMs, shutdownTimeoutMs: o.shutdownTimeoutMs,
      onUncaught: o.onUncaught,
    });
  }
}

function ms(t) {
  return Math.round((performance.now() - t) * 100) / 100;
}

function round3(x) {
  return x === null || x === undefined ? null : Math.round(x * 1000) / 1000;
}

function roundAll(o) {
  return o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? round3(v) : v]));
}

function jittered(n, jitter) {
  if (!n) return 0;
  return Math.round(n * (1 + (Math.random() * 2 - 1) * jitter));
}

function readSysctl(path) {
  try {
    return readFileSync(`/proc/sys/${path}`, 'utf8').trim();
  } catch {
    return null;
  }
}

// Starts a manager; resolves once every worker is listening. In a forked
// worker it never resolves.
function start(opts) {
  const m = new Manager(opts);
  if (opts.on) for (const [ev, fn] of Object.entries(opts.on)) m.on(ev, fn);
  return m.start();
}

module.exports = { start, Manager, taint };
