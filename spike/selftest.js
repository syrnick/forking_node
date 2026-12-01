'use strict';
// Self-tests run inside a forked child (and in the master as a control).
// Requires --expose-gc and --allow-natives-syntax.
const { setImmediate: tick, setTimeout: sleep } = require('timers/promises');
const { PerformanceObserver, constants: perfConst } = require('perf_hooks');
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const dns = require('dns');

const ST = {
  maglev: 1 << 4,
  turbofan: 1 << 5,
  optimized: 1 << 3,
  interpreted: 1 << 6,
  baseline: 1 << 14,
};
function status(fn) { return %GetOptimizationStatus(fn); }
function tierOf(s) {
  if (s & ST.turbofan) return 'turbofan';
  if (s & ST.maglev) return 'maglev';
  if (s & ST.baseline) return 'sparkplug';
  if (s & ST.interpreted) return 'ignition';
  return 'unknown';
}

// ---- pre-fork heap graph, checked after GCs in the child ----
function buildGraph(n = 50000) {
  const nodes = [];
  for (let i = 0; i < n; i++) nodes.push({ i, s: 'node-' + i, next: null, arr: [i, i * 2, i * 3] });
  for (let i = 0; i < n; i++) nodes[i].next = nodes[(i * 7919) % n];
  return nodes;
}
function checksum(nodes) {
  let h = 0;
  for (const nd of nodes) {
    h = (h * 31 + nd.i + nd.next.i + nd.arr[2] + nd.s.length) | 0;
  }
  return h;
}

// ---- GC ----
async function gcTest(count) {
  const graph = globalThis.__preforkGraph;
  const before = graph ? checksum(graph) : null;
  const expected = globalThis.__preforkChecksum;
  const kinds = { minor: 0, major: 0, other: 0 };
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const k = e.detail ? e.detail.kind : e.kind;
      if (k === perfConst.NODE_PERFORMANCE_GC_MINOR) kinds.minor++;
      else if (k === perfConst.NODE_PERFORMANCE_GC_MAJOR) kinds.major++;
      else kinds.other++;
    }
  });
  obs.observe({ entryTypes: ['gc'] });
  const t0 = performance.now();
  const ring = new Array(64).fill(null);
  let requestedMinor = 0, requestedMajor = 0;
  for (let i = 0; i < count; i++) {
    // Churn: short-lived garbage plus a ring of survivors that get promoted
    // and later die, fragmenting old space so compaction has work.
    const keep = [];
    for (let k = 0; k < 2000; k++) {
      const o = { k, s: 'x' + k + ':' + i, a: [k, i] };
      if (k % 50 === 0) keep.push(o);
    }
    ring[i % ring.length] = keep;
    if (i % 4 === 3) { globalThis.gc({ type: 'minor' }); requestedMinor++; }
    else { globalThis.gc(); requestedMajor++; }
  }
  const ms = performance.now() - t0;
  await sleep(50); // let the gc observer flush
  obs.disconnect();
  let ringOk = true;
  ring.forEach((keep, slot) => {
    if (!keep) return;
    for (let j = 0; j < keep.length; j++) {
      if (keep[j].k !== j * 50 || keep[j].a[0] !== j * 50) ringOk = false;
    }
  });
  const after = graph ? checksum(graph) : null;
  return {
    requested: { major: requestedMajor, minor: requestedMinor },
    observed: kinds,
    ms: Math.round(ms),
    graphIntact: graph ? before === expected && after === expected : null,
    survivorsIntact: ringOk,
    heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1048576),
  };
}

// ---- JIT ----
let fnSerial = 0;
function makeHot() {
  // new Function + a unique comment => a fresh SharedFunctionInfo with no
  // feedback or code from before the fork.
  const tag = `${process.pid}-${fnSerial++}-${Math.random()}`;
  return new Function('a', 'b', `/* ${tag} */
    let s = 0;
    for (let i = 0; i < a.length; i++) s = (s + a[i] * b + (i & 7)) | 0;
    return s;`);
}

async function runUntil(fn, args, predicate, budgetMs) {
  const t0 = performance.now();
  const seen = {};
  let calls = 0;
  while (performance.now() - t0 < budgetMs) {
    for (let k = 0; k < 2000; k++) { fn(...args); calls++; }
    const s = status(fn);
    const tier = tierOf(s);
    if (!(tier in seen)) seen[tier] = Math.round(performance.now() - t0);
    if (predicate(s)) return { reached: true, ms: Math.round(performance.now() - t0), calls, seen };
    await tick(); // lets concurrent-compile results install via the loop too
  }
  return { reached: false, ms: budgetMs, calls, seen, finalStatus: status(fn) };
}

async function jitTest(budgetMs = 10000) {
  const smis = Array.from({ length: 64 }, (_, i) => i);
  const doubles = Array.from({ length: 64 }, (_, i) => i + 0.5);

  // 1. Natural tier-up (uses concurrent Maglev/TurboFan compile jobs, which
  //    run on V8 platform worker threads).
  const f = makeHot();
  const natural = await runUntil(f, [smis, 3], (s) => s & ST.turbofan, budgetMs);
  natural.maglevSeen = 'maglev' in natural.seen;

  // 2. Deopt then re-optimize: feed doubles to code specialized for smis.
  let deopt = null;
  if (natural.reached) {
    f(doubles, 1.5);
    const afterDeopt = status(f);
    const reopt = await runUntil(f, [doubles, 1.5], (s) => s & ST.turbofan, budgetMs);
    deopt = { deoptimized: !(afterDeopt & ST.turbofan), reoptimized: reopt.reached, ms: reopt.ms };
  }

  // 3. Forced synchronous optimization (main thread only, no worker threads).
  const g = makeHot();
  %PrepareFunctionForOptimization(g);
  g(smis, 3); g(smis, 3);
  %OptimizeFunctionOnNextCall(g);
  g(smis, 3);
  const forced = { turbofan: !!(status(g) & ST.turbofan), status: status(g) };

  return { natural, deopt, forced };
}

// ---- libuv pool, timers, promises ----
async function ioTest() {
  const out = {};
  const files = await Promise.all(Array.from({ length: 16 }, () => fs.promises.readFile(__filename, 'utf8')));
  out.fsReadOk = files.every((t) => t === fs.readFileSync(__filename, 'utf8'));
  const pb = await new Promise((res, rej) => crypto.pbkdf2('pw', 'salt', 1000, 32, 'sha256', (e, k) => (e ? rej(e) : res(k))));
  out.pbkdf2Ok = pb.equals(crypto.pbkdf2Sync('pw', 'salt', 1000, 32, 'sha256'));
  const gz = await new Promise((res, rej) => zlib.gzip(Buffer.alloc(100000, 'a'), (e, b) => (e ? rej(e) : res(b))));
  out.zlibOk = zlib.gunzipSync(gz).length === 100000;
  out.dnsLookup = await new Promise((res) => dns.lookup('localhost', (e, a) => res(e ? String(e.code) : a)));
  const t0 = performance.now();
  await sleep(20);
  out.timer20msTook = Math.round(performance.now() - t0);
  out.promiseOk = (await Promise.all([1, 2, 3].map(async (x) => x * 2))).join() === '2,4,6';
  return out;
}

async function runAll({ gcs = 1000, threads } = {}) {
  const t0 = performance.now();
  const res = { pid: process.pid };
  res.threadsAtStart = threads ? threads() : null;
  res.gc = await gcTest(gcs);
  res.jit = await jitTest();
  res.io = await ioTest();
  res.random = { math: Math.random(), bytes: crypto.randomBytes(8).toString('hex'), uuid: crypto.randomUUID() };
  res.threadsAtEnd = threads ? threads() : null;
  res.totalMs = Math.round(performance.now() - t0);
  return res;
}

module.exports = { buildGraph, checksum, gcTest, jitTest, ioTest, runAll };
