'use strict';
// fork-server manager tests. Run in the Linux container with the patched
// Node: node --experimental-fork --test test/
const { test, after } = require('node:test');
const assert = require('assert');
const http = require('http');
const { startMaster, get, load, alive, sleep, freePort, migrateOn, killAll } = require('./helpers');

// A failed test must not leave a master (and the test process) running.
after(killAll);

const modes = ['shared', 'reuseport'];

async function stopMaster(m) {
  m.p.kill('SIGTERM');
  return m.exited;
}

for (const accept of modes) {
  test(`${accept}: start, serve on every worker, stop cleanly`, { timeout: 60000 }, async () => {
    const m = startMaster({ accept, workers: 4, port: freePort() });
    const ready = await m.ready;
    assert.strictEqual(ready.event, 'ready', JSON.stringify(ready));
    assert.strictEqual(ready.workers.length, 4);
    const l = load(ready.port, 32);
    await sleep(1500);
    const s = await l.stop();
    assert.strictEqual(s.failed, 0, s.samples.join(', '));
    assert(s.pids.size >= 2, `requests reached ${s.pids.size} worker(s)`);
    const pids = ready.workers.map((w) => w.pid);
    assert.deepStrictEqual(await stopMaster(m), { code: 0, signal: null });
    await sleep(100);
    for (const pid of pids) assert(!alive(pid), `worker ${pid} still alive`);
    assert(m.events.some((e) => e.event === 'stop'));
  });

  test(`${accept}: phased restart under load replaces every worker with zero failures`, { timeout: 60000 }, async (t) => {
    if (accept === 'reuseport' && !migrateOn()) return t.skip('net.ipv4.tcp_migrate_req is off (see the next test)');
    const m = startMaster({ accept, workers: 4, port: freePort(), drainGraceMs: 1000 });
    const ready = await m.ready;
    const before = ready.workers.map((w) => w.pid);
    const l = load(ready.port, 32);
    await sleep(1000);
    const from = m.events.length;
    m.p.kill('SIGUSR2');
    const done = await m.waitFor((e) => e.event === 'restart-done', 30000, from);
    await sleep(2500); // the old workers finish draining
    const s = await l.stop();
    assert.strictEqual(s.failed, 0, s.samples.join(', '));
    for (const pid of before) assert(!done.workers.includes(pid), 'an old worker is still in a slot');
    for (const pid of before) assert(!alive(pid), `old worker ${pid} still alive`);
    for (const pid of done.workers) assert(s.pids.has(String(pid)), `new worker ${pid} served nothing`);
    await stopMaster(m);
  });
}

test('reuseport without tcp_migrate_req: restart reported, resets counted (not a gate)', { timeout: 60000 }, async (t) => {
  if (migrateOn()) return t.skip('migration is on in this namespace');
  const m = startMaster({ accept: 'reuseport', workers: 4, port: freePort(), drainGraceMs: 1000 });
  const ready = await m.ready;
  assert(m.events.some((e) => e.event === 'warning'), 'no warning about tcp_migrate_req');
  const l = load(ready.port, 32);
  await sleep(1000);
  const from = m.events.length;
  m.p.kill('SIGUSR2');
  await m.waitFor((e) => e.event === 'restart-done', 30000, from);
  await sleep(2500);
  const s = await l.stop();
  t.diagnostic(`migration off: ${s.ok} ok, ${s.failed} failed (${[...new Set(s.samples)].join(', ')})`);
  await stopMaster(m);
});

test('warm: serve cold, then roll onto workers forked from the warm master', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 3, port: freePort(), drainGraceMs: 500 }, { FIXTURE_WARM_MS: '1500' });
  const ready = await m.ready;
  const cold = ready.workers.map((w) => w.pid);
  // Cold workers serve while the master warms.
  const l = load(ready.port, 16);
  await sleep(500);
  assert(l.stats.ok > 0 && l.stats.warm === 0, `ok ${l.stats.ok}, warm ${l.stats.warm} before warm-done`);
  const done = await m.waitFor((e) => e.event === 'restart-done' && e.reason === 'warm', 20000);
  assert(m.events.some((e) => e.event === 'warm-done'));
  await sleep(1500); // the cold workers finish draining
  const okBefore = l.stats.ok;
  const warmBefore = l.stats.warm;
  await sleep(500);
  const s = await l.stop();
  assert.strictEqual(s.failed, 0, s.samples.join(', '));
  assert.strictEqual(s.ok - okBefore, s.warm - warmBefore, 'a cold response after the roll');
  for (const pid of cold) assert(!done.workers.includes(pid) && !alive(pid), `cold worker ${pid} still around`);
  await stopMaster(m);
});

test('warm: a failing warm() keeps the cold workers serving', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 2, port: freePort() }, { FIXTURE_WARM_MS: '200', FIXTURE_WARM_FAIL: '1' });
  const ready = await m.ready;
  const f = await m.waitFor((e) => e.event === 'failure', 10000);
  assert.match(f.error, /warm: Error: warm failed/);
  const r = await get(ready.port);
  assert.strictEqual(r.status, 200);
  assert(ready.workers.some((w) => String(w.pid) === r.pid));
  assert(!m.events.some((e) => e.event === 'restart-start'));
  await stopMaster(m);
});

test('taint: an uncaught exception replaces the worker, then drains it; zero failures', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 2, port: freePort(), drainGraceMs: 500 });
  const ready = await m.ready;
  const l = load(ready.port, 16);
  await sleep(500);
  const r = await get(ready.port, '/throw');
  const victim = Number(r.pid);
  const t = await m.waitFor((e) => e.event === 'taint' && e.pid === victim, 5000);
  assert.match(t.reason, /fixture uncaught/);
  const exit = await m.waitFor((e) => e.event === 'exit' && e.pid === victim, 20000);
  assert.strictEqual(exit.code, 0, 'a tainted worker drains and exits cleanly');
  assert.strictEqual(exit.state, 'draining');
  await sleep(500);
  const s = await l.stop();
  assert.strictEqual(s.failed, 0, s.samples.join(', '));
  const forks = m.events.filter((e) => e.event === 'fork' && e.reason !== 'start');
  assert.deepStrictEqual(forks.map((e) => e.reason), ['taint'], 'one replacement, no respawn on the exit');
  // The replacement listened before the tainted worker was told to drain.
  const iReady = m.events.findIndex((e) => e.event === 'worker-ready' && e.pid === forks[0].pid);
  assert(iReady >= 0 && iReady < m.events.indexOf(exit));
  await stopMaster(m);
});

test('taint: every worker tainted at once is replaced one at a time, zero failures', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 4, port: freePort(), drainGraceMs: 500 });
  const ready = await m.ready;
  const orig = new Set(ready.workers.map((w) => w.pid));
  const l = load(ready.port, 16);
  await sleep(500);
  // New connections spread over every worker: each throws.
  await Promise.all(Array.from({ length: 40 }, () => get(ready.port, '/throw')));
  for (const pid of orig) await m.waitFor((e) => e.event === 'exit' && e.pid === pid, 30000);
  await sleep(500);
  const s = await l.stop();
  assert.strictEqual(s.failed, 0, s.samples.join(', '));
  const taints = m.events.filter((e) => e.event === 'taint' && orig.has(e.pid));
  assert.strictEqual(taints.length, 4, `${taints.length} of 4 workers tainted`);
  // One replacement at a time: each fork comes after the previous one listened.
  const seq = m.events.filter((e) => (e.event === 'fork' && e.reason === 'taint') || e.event === 'worker-ready');
  let open = 0;
  for (const e of seq) {
    if (e.event === 'fork') assert.strictEqual(open++, 0, 'two replacements at once');
    else if (open) open--;
  }
  assert(!m.events.some((e) => e.event === 'fork' && e.reason === 'respawn'));
  await stopMaster(m);
});

test("taint() from the app; onUncaught: 'crash' keeps Node's default", { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), drainGraceMs: 200 });
  const ready = await m.ready;
  const a = Number((await get(ready.port, '/taint')).pid);
  const t = await m.waitFor((e) => e.event === 'taint' && e.pid === a, 5000);
  assert.strictEqual(t.reason, 'fixture taint');
  await m.waitFor((e) => e.event === 'exit' && e.pid === a, 20000);
  await stopMaster(m);

  const c = startMaster({ workers: 1, port: freePort(), onUncaught: 'crash' });
  const ready2 = await c.ready;
  const b = Number((await get(ready2.port, '/throw')).pid);
  const exit = await c.waitFor((e) => e.event === 'exit' && e.pid === b, 5000);
  assert.notStrictEqual(exit.code, 0);
  await c.waitFor((e) => e.event === 'fork' && e.reason === 'respawn', 5000);
  assert(!c.events.some((e) => e.event === 'taint'));
  await stopMaster(c);
});

// Keep-alive load on a fixed set of connections that counts every new
// connection the agent opens, and requests per worker pid.
function pinnedLoad(port, conns) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: conns });
  let opened = 0;
  const create = agent.createConnection.bind(agent);
  agent.createConnection = (...a) => {
    opened++;
    return create(...a);
  };
  const st = { ok: 0, failed: 0, samples: [], pids: new Map() };
  let running = true;
  const loops = Array.from({ length: conns }, async () => {
    while (running) {
      try {
        const r = await get(port, '/', agent);
        if (r.status === 200 && r.body === r.pid) {
          st.ok++;
          st.pids.set(r.pid, (st.pids.get(r.pid) || 0) + 1);
        } else {
          st.failed++;
          st.samples.push(`status ${r.status}`);
        }
      } catch (e) {
        st.failed++;
        if (st.samples.length < 10) st.samples.push(e.code || e.message);
      }
    }
  });
  return {
    st,
    opened: () => opened,
    async stop() {
      running = false;
      await Promise.all(loops);
      agent.destroy();
      return st;
    },
  };
}

test('handoff: a tainted worker hands its connections to its replacement; no reconnects, zero failures', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 2, port: freePort(), handoff: true, drainGraceMs: 500 });
  const ready = await m.ready;
  const l = pinnedLoad(ready.port, 8);
  await sleep(500);
  const opened = l.opened();
  assert.strictEqual(opened, 8);
  // The worker serving the most: it holds connections to hand over (on a
  // shared socket, one worker can hold all of them).
  const victim = Number([...l.st.pids.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  // /taint on a separate connection: the request reaches a worker at random.
  let tainted;
  for (;;) {
    const r = await get(ready.port, `/taint?pid=${victim}`);
    if (Number(r.pid) === victim) { tainted = victim; break; }
    await sleep(20);
  }
  const exit = await m.waitFor((e) => e.event === 'exit' && e.pid === tainted, 20000);
  assert.strictEqual(exit.code, 0);
  const neu = m.events.find((e) => e.event === 'fork' && e.reason === 'taint').pid;
  assert.strictEqual(m.events.filter((e) => e.event === 'taint').length, 1);
  const before = l.st.pids.get(String(neu)) || 0;
  await sleep(500);
  const s = await l.stop();
  assert.strictEqual(s.failed, 0, s.samples.join(', '));
  assert.strictEqual(l.opened(), opened, 'clients reconnected');
  assert((s.pids.get(String(neu)) || 0) > before,
    `the replacement ${neu} serves the handed-over connections: ${JSON.stringify([...s.pids])}, before ${before}, ` +
    `victim ${victim}, events ${JSON.stringify(m.events.filter((e) => ['fork', 'exit', 'taint'].includes(e.event)).map((e) => [e.event, e.pid, e.reason]))}`);
  await stopMaster(m);
  const stop = m.events.find((e) => e.event === 'stop');
  assert(stop.handoffs.moved > 0 && stop.handoffs.dropped === 0, JSON.stringify(stop.handoffs));
});

for (const mode of ['move', 'shed']) {
  test(`balance (${mode}): a respawned worker gets its share of keep-alive connections`, { timeout: 60000 }, async () => {
    const m = startMaster({ workers: 2, port: freePort(), balance: { intervalMs: 200, slack: 0, mode } });
    const ready = await m.ready;
    const l = pinnedLoad(ready.port, 12);
    await sleep(300);
    // Every connection of the killed worker reconnects to the survivor
    // before the replacement listens.
    const from = m.events.length;
    process.kill(ready.workers[0].pid, 'SIGKILL');
    const neu = await m.waitFor((e) => e.event === 'worker-ready', 10000, from);
    await m.waitFor((e) => e.event === 'balance', 10000, from);
    await sleep(1500);
    const at = new Map(l.st.pids);
    await sleep(1000);
    const s = await l.stop();
    const share = (s.pids.get(String(neu.pid)) - (at.get(String(neu.pid)) || 0)) /
      [...s.pids.keys()].reduce((a, p) => a + s.pids.get(p) - (at.get(p) || 0), 0);
    assert(share > 0.3, `replacement served ${(share * 100).toFixed(0)}% in the last second`);
    // Only the killed worker's connections are reopened: moving needs no reconnects.
    if (mode === 'move') assert(l.opened() <= 12 + s.failed, `opened ${l.opened()}, failed ${s.failed}`);
    await stopMaster(m);
  });
}

test('respawn after SIGKILL', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 2, port: freePort() });
  const ready = await m.ready;
  const victim = ready.workers[0].pid;
  const from = m.events.length;
  process.kill(victim, 'SIGKILL');
  const exit = await m.waitFor((e) => e.event === 'exit' && e.pid === victim, 5000, from);
  assert.strictEqual(exit.signal, 'SIGKILL');
  const fork = await m.waitFor((e) => e.event === 'worker-ready' && e.slot === ready.workers[0].slot, 5000, from);
  assert.notStrictEqual(fork.pid, victim);
  for (let i = 0; i < 20; i++) assert.strictEqual((await get(ready.port)).status, 200);
  await stopMaster(m);
});

test('start fails when no worker can start', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), readyTimeoutMs: 5000 }, { FIXTURE_CRASH: '1' });
  const first = await m.ready;
  assert.strictEqual(first.event, 'fatal', 'start must fail when no worker can start');
  assert.match(first.error, /crash in afterFork/);
  await m.exited;
});

test('respawned workers that crash young back off', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), fastExitMs: 5000 });
  const ready = await m.ready;
  // Kill the slot's worker as soon as each replacement is ready.
  let pid = ready.workers[0].pid;
  const delays = [];
  for (let i = 0; i < 4; i++) {
    const from = m.events.length;
    process.kill(pid, 'SIGKILL');
    const r = await m.waitFor((e) => e.event === 'worker-ready', 20000, from);
    const b = m.events.slice(from).find((e) => e.event === 'backoff');
    delays.push(b ? b.delayMs : 0);
    pid = r.pid;
  }
  assert.deepStrictEqual(delays, [0, 1000, 2000, 4000]);
  await stopMaster(m);
});

test('recycling by requests, zero failures', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 2, port: freePort(), recycle: { requests: 2000 }, drainGraceMs: 500 });
  const ready = await m.ready;
  const l = load(ready.port, 16);
  await m.waitFor((e) => e.event === 'recycle' && e.why === 'requests', 30000);
  const from = m.events.length;
  await m.waitFor((e) => e.event === 'worker-ready', 10000, from - 5);
  await sleep(1500);
  const s = await l.stop();
  assert.strictEqual(s.failed, 0, s.samples.join(', '));
  const recycles = m.events.filter((e) => e.event === 'recycle');
  assert(recycles.length >= 1);
  for (const r of recycles) assert(r.requests >= 1800, `recycled at ${r.requests}`);
  await stopMaster(m);
});

test('recycling by private memory', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), recycle: { privateMB: 80 }, memoryCheckMs: 200 });
  const ready = await m.ready;
  const pid = ready.workers[0].pid;
  await get(ready.port, '/alloc?mb=100');
  const r = await m.waitFor((e) => e.event === 'recycle', 5000);
  assert.strictEqual(r.why, 'memory');
  assert.strictEqual(r.pid, pid);
  assert(r.privateMB > 80);
  await m.waitFor((e) => e.event === 'exit' && e.pid === pid, 10000);
  assert.notStrictEqual((await get(ready.port)).pid, String(pid));
  await stopMaster(m);
});

test('a hung worker is killed and replaced', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), hungMs: 2000 });
  const ready = await m.ready;
  const pid = ready.workers[0].pid;
  get(ready.port, '/hang', false, 20000).catch(() => {});
  const h = await m.waitFor((e) => e.event === 'hung', 8000);
  assert.strictEqual(h.pid, pid);
  const r = await m.waitFor((e) => e.event === 'worker-ready' && e.pid !== pid, 8000);
  assert.strictEqual((await get(ready.port)).pid, String(r.pid));
  await stopMaster(m);
});

test('a stalled master does not kill healthy workers', { timeout: 60000 }, async () => {
  // A frozen master (or VM) sees every heartbeat as late when it resumes.
  const m = startMaster({ workers: 2, port: freePort(), hungMs: 2000 });
  const ready = await m.ready;
  m.p.kill('SIGSTOP');
  await sleep(3500);
  m.p.kill('SIGCONT');
  await m.waitFor((e) => e.event === 'master-stall', 5000);
  await sleep(3000);
  assert(!m.events.some((e) => e.event === 'hung'), 'a worker was killed as hung');
  for (const w of ready.workers) assert(alive(w.pid), `worker ${w.pid} gone`);
  await stopMaster(m);
});

test('drain: in-flight request completes, idle keep-alive closed after the grace period', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), drainGraceMs: 800 });
  const ready = await m.ready;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  await get(ready.port, '/', agent); // one idle keep-alive connection now
  const idleSocket = Object.values(agent.freeSockets)[0][0];
  let idleClosedAt = null;
  idleSocket.on('close', () => (idleClosedAt = performance.now()));
  const slow = get(ready.port, '/slow?ms=1500');
  await sleep(100);
  const t0 = performance.now();
  m.p.kill('SIGTERM');
  const r = await slow;
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.connection, 'close');
  assert.deepStrictEqual(await m.exited, { code: 0, signal: null });
  assert(idleClosedAt !== null, 'idle connection not closed');
  const after = idleClosedAt - t0;
  assert(after >= 700 && after < 2000, `idle connection closed ${Math.round(after)} ms after SIGTERM`);
  agent.destroy();
});

test('drain: the shutdown timeout ends a worker that does not finish', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 1, port: freePort(), shutdownTimeoutMs: 1000, drainGraceMs: 200 });
  const ready = await m.ready;
  const slow = get(ready.port, '/slow?ms=10000').then(() => 'answered', (e) => e.code || e.message);
  await sleep(100);
  const t0 = performance.now();
  m.p.kill('SIGTERM');
  assert.deepStrictEqual(await m.exited, { code: 0, signal: null });
  const took = performance.now() - t0;
  assert(took >= 900 && took < 4000, `stopped after ${Math.round(took)} ms`);
  assert.notStrictEqual(await slow, 'answered');
});

test('the master stays fork-ready over many replacements', { timeout: 60000 }, async () => {
  const m = startMaster({ workers: 2, port: freePort(), drainGraceMs: 100 });
  const ready = await m.ready;
  const fds = () => require('fs').readdirSync(`/proc/${m.p.pid}/fd`).length;
  const threads = () => require('fs').readdirSync(`/proc/${m.p.pid}/task`).length;
  const fd0 = fds();
  const th0 = threads();
  for (let i = 0; i < 10; i++) {
    const from = m.events.length;
    m.p.kill('SIGUSR2');
    await m.waitFor((e) => e.event === 'restart-done', 20000, from);
  }
  await sleep(1000); // drained workers exit
  assert.strictEqual((await get(ready.port)).status, 200);
  assert.strictEqual(m.events.filter((e) => e.event === 'fork').length, 2 + 20);
  assert(fds() <= fd0 + 2, `master fds ${fd0} -> ${fds()}`);
  assert.strictEqual(threads(), th0);
  await stopMaster(m);
});
