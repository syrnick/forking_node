'use strict';
// Dynamic scaling: node --experimental-fork --test test/
const { test, after } = require('node:test');
const assert = require('assert');
const { startMaster, load, alive, sleep, freePort, killAll } = require('./helpers');
const { createCpuSampler } = require('../cpu');

after(killAll);

// Short windows so a test takes seconds, not minutes.
const fast = {
  intervalMs: 250, upWindowMs: 1000, upCooldownMs: 1500, downWindowMs: 2000, downCooldownMs: 2500,
};

async function stopMaster(m) {
  m.p.kill('SIGTERM');
  return m.exited;
}

test('cpu sampler: capacity, and headroom from the second sample on', async () => {
  const sample = createCpuSampler();
  const first = sample();
  assert(first.capacityCores > 0, JSON.stringify(first));
  assert.strictEqual(first.headroomCores, null);
  await sleep(200);
  const s = sample();
  assert(s.headroomCores !== null && s.headroomCores >= 0 && s.headroomCores <= s.capacityCores + 0.5,
    JSON.stringify(s));
  assert(s.hostIdleCores !== null, JSON.stringify(s));
});

test('scale: busy workers grow to max; idle shrinks to min; zero failures', { timeout: 90000 }, async () => {
  const m = startMaster({
    accept: 'shared', port: freePort(), heartbeatMs: 250, drainGraceMs: 500,
    scale: { ...fast, min: 1, max: 3, fakeCpu: { capacityCores: 4, headroomCores: 3 } },
  });
  const ready = await m.ready;
  assert.strictEqual(ready.workers.length, 1, 'starts at min');
  assert.deepStrictEqual(ready.scale, { min: 1, max: 3, capacityCores: 4 });

  // Each request keeps a worker's loop busy for 5 ms: ELU near 1 on every worker.
  const busy = load(ready.port, 8, '/spin?ms=5');
  const up2 = await m.waitFor((e) => e.event === 'scale' && e.to === 2, 20000);
  const up3 = await m.waitFor((e) => e.event === 'scale' && e.to === 3, 20000);
  assert(up2.elu >= 0.7 && up3.elu >= 0.7, JSON.stringify([up2, up3]));
  await m.waitFor((e) => e.event === 'worker-ready' && e.slot === 2, 10000);
  await sleep(1500);
  const b = await busy.stop();
  assert.strictEqual(b.failed, 0, b.samples.join(', '));
  assert(b.pids.size >= 3, `busy load reached ${b.pids.size} workers`);
  // No more than max.
  assert(!m.events.some((e) => e.event === 'scale' && e.to > 3));

  // Light keep-alive traffic: the scaled-down workers hand its connections on.
  const from = m.events.length;
  const light = load(ready.port, 2, '/', 50);
  await m.waitFor((e) => e.event === 'scale' && e.to === 2 && e.why === 'idle', 20000, from);
  const down1 = await m.waitFor((e) => e.event === 'scale' && e.to === 1, 20000, from);
  assert(down1.projectedElu < 0.4, JSON.stringify(down1));
  await sleep(1500); // the last removed worker drains
  const l = await light.stop();
  assert.strictEqual(l.failed, 0, l.samples.join(', '));
  const exits = m.events.slice(from).filter((e) => e.event === 'exit');
  assert.strictEqual(exits.length, 2, JSON.stringify(exits));
  for (const e of exits) {
    assert.strictEqual(e.code, 0);
    assert.strictEqual(e.state, 'draining');
    assert(!alive(e.pid));
  }
  // Removed slots aren't respawned.
  await sleep(1000);
  assert(!m.events.slice(from).some((e) => e.event === 'fork'), 'a removed worker was respawned');
  assert.deepStrictEqual(await stopMaster(m), { code: 0, signal: null });
});

test('scale: busy but no idle CPU: no new worker, scale-blocked instead', { timeout: 60000 }, async () => {
  const m = startMaster({
    accept: 'shared', port: freePort(), heartbeatMs: 250,
    scale: { ...fast, min: 1, max: 4, fakeCpu: { capacityCores: 4, headroomCores: 0.1 } },
  });
  const ready = await m.ready;
  const busy = load(ready.port, 4, '/spin?ms=5');
  const blocked = await m.waitFor((e) => e.event === 'scale-blocked', 20000);
  assert.strictEqual(blocked.headroomCores, 0.1);
  await sleep(2000);
  const b = await busy.stop();
  assert.strictEqual(b.failed, 0, b.samples.join(', '));
  assert(!m.events.some((e) => e.event === 'scale'), 'scaled without CPU headroom');
  await stopMaster(m);
});

test('scale: a worker killed while scaled up is respawned in its slot', { timeout: 60000 }, async () => {
  const m = startMaster({
    accept: 'shared', port: freePort(), heartbeatMs: 250,
    scale: { ...fast, min: 1, max: 2, downCooldownMs: 60000, fakeCpu: { capacityCores: 2, headroomCores: 1 } },
  });
  const ready = await m.ready;
  const busy = load(ready.port, 4, '/spin?ms=5');
  await m.waitFor((e) => e.event === 'scale' && e.to === 2, 20000);
  const added = await m.waitFor((e) => e.event === 'worker-ready' && e.slot === 1, 10000);
  const from = m.events.length;
  process.kill(added.pid, 'SIGKILL');
  const back = await m.waitFor((e) => e.event === 'worker-ready' && e.slot === 1, 10000, from);
  assert.notStrictEqual(back.pid, added.pid);
  await busy.stop();
  await stopMaster(m);
});

test('masterInterval: workers forked after it (scale-up) do not run it', { timeout: 60000 }, async () => {
  const m = startMaster({
    accept: 'shared', port: freePort(), heartbeatMs: 250, masterTick: true,
    scale: { ...fast, min: 1, max: 2, fakeCpu: { capacityCores: 2, headroomCores: 1 } },
  });
  const ready = await m.ready;
  const busy = load(ready.port, 4, '/spin?ms=5');
  await m.waitFor((e) => e.event === 'worker-ready' && e.slot === 1, 20000);
  await sleep(1000);
  await busy.stop();
  const ticks = m.events.filter((e) => e.event === 'tick');
  assert(ticks.length > 10);
  assert.deepStrictEqual([...new Set(ticks.map((e) => e.pid))], [m.p.pid]);
  await stopMaster(m);
});

test('scale: options are checked', () => {
  const { Manager } = require('..');
  const load = () => ({});
  assert.throws(() => new Manager({ load, scale: { min: 0 } }), /min/);
  assert.throws(() => new Manager({ load, scale: { min: 3, max: 2 } }), /min/);
  assert.throws(() => new Manager({ load, scale: { upElu: 0.5, downElu: 0.6 } }), /downElu/);
  const m = new Manager({ load, scale: { min: 2 } });
  assert.strictEqual(m.opts.workers, 2);
  assert(m.useIpc);
});
