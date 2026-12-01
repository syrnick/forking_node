'use strict';
// Phase 0 spike driver. Run with:
//   node --expose-gc --allow-natives-syntax master.js correctness [opts]
//   node --expose-gc --allow-natives-syntax master.js starttime  [opts]
//   node --expose-gc --allow-natives-syntax master.js storm      [opts]
// Options: --children N  --gcs N  --exit hard|process.exit|natural  --app minimal|big  --selftest-timeout MS
//          --runs N  --out FILE  --no-control
//          --fork-impl naive|safe|api  --fork-gc true|false  --parallel K (storm)
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const addon = require('./addon/build/forkspike.node');
const selftest = require('./selftest.js');
const { loadApp } = require('./app.js');

const argv = process.argv.slice(2);
const mode = argv[0];
function opt(name, def) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return typeof def === 'number' ? Number(v) : v;
}
const flag = (name) => argv.includes(`--${name}`);

// --fork-impl naive: the Phase 0 addon (bare fork + uv_loop_fork).
// --fork-impl safe:  internalBinding('fork').fork() from the patches
//                    (needs --expose-internals --disable-sigusr1).
// --fork-impl api:   require('node:fork').fork() (needs --experimental-fork
//                    --expose-internals; internals only for the timings).
// --fork-gc true|false: the pre-fork GC (default true).
const forkImpl = opt('fork-impl', 'naive');
const forkGc = opt('fork-gc', 'true') === 'true';
const forkBinding = forkImpl === 'safe' ?
  require('internal/test/binding').internalBinding('fork') : null;
const forkApi = forkImpl === 'api' ? require('node:fork') : null;
const forkStats = forkImpl === 'api' ? require('internal/fork').lastStats :
  forkImpl === 'safe' ? new Float64Array(forkBinding.kStatsLength) : null;
// stats columns: prepare (GC/flush), platform stop, pool stop, checks, fork(), restart, reason
const forkLog = { attempts: 0, refusals: {}, stats: [] };
// --fork-impl api: node:fork reaps its own children, so their exit status
// comes from ForkedChild 'exit' events instead of the addon's waitpid().
const apiChildren = new Map();  // pid -> { exit: null | [code, signalNumber] }
function forkOnce() {
  if (forkImpl === 'safe') return forkBinding.fork(1000, forkGc, forkStats);
  try {
    const child = forkApi.fork({ gc: forkGc });
    if (child === 0) return 0;
    const rec = { exit: null };
    apiChildren.set(child.pid, rec);
    child.on('exit', (code, signal) => {
      rec.exit = [code, signal === null ? 0 : require('os').constants.signals[signal]];
    });
    return child.pid;
  } catch (e) {
    if (e.syscall !== 'fork') throw e;
    return `${e.code}: ${e.message}`;
  }
}
async function doFork() {
  if (forkImpl === 'naive') return addon.fork();
  let last;
  for (let attempt = 0; attempt < 100; attempt++) {
    forkLog.attempts++;
    const pid = forkOnce();
    if (typeof pid === 'number' && pid >= 0) {
      if (pid > 0) forkLog.stats.push(Array.from(forkStats, (x) => Math.round(x * 1000) / 1000));
      return pid;
    }
    last = pid;
    forkLog.refusals[pid] = (forkLog.refusals[pid] || 0) + 1;
    await new Promise((res) => setImmediate(res));  // let pending callbacks run
  }
  throw new Error(`fork refused 100 times, last error ${last}`);
}

function get(port, urlPath, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms on ${urlPath}`)));
    req.on('error', reject);
  });
}

// ---- child side ----
function childMain(fd, handler, exitMode, gcs) {
  // Node caches process.pid at bootstrap, so a forked child still reports the
  // master's pid. Record that, then correct it (an afterFork-hook duty).
  // The safe and api paths update process.pid natively.
  globalThis.__stalePid = process.pid;
  Object.defineProperty(process, 'pid', { value: addon.getpid(), configurable: true });
  const server = http.createServer(async (req, res) => {
    if (req.url === '/selftest') {
      const r = await selftest.runAll({ gcs, threads: addon.threads });
      r.stalePidBeforeFix = globalThis.__stalePid;
      res.setHeader('connection', 'close');
      res.end(JSON.stringify(r));
    } else if (req.url === '/storm') {
      // Short GC + JIT + I/O workload for the fork storm. The trace file
      // lets the master tell which child held a request that timed out.
      const trace = `${STORM_TRACE_DIR}/${process.pid}`;
      fs.appendFileSync(trace, `recv ${Date.now()}\n`);
      const r = await selftest.runAll({ gcs: 20, threads: addon.threads });
      fs.appendFileSync(trace, `done ${Date.now()} gcMs=${r.gc.ms}\n`);
      res.setHeader('connection', 'close');
      res.end(JSON.stringify({
        pid: process.pid,
        ok: r.gc.graphIntact && r.gc.survivorsIntact && r.jit.natural.reached &&
          r.io.fsReadOk && r.io.pbkdf2Ok && r.io.zlibOk && r.io.promiseOk,
        turbofan: r.jit.natural.reached, random: r.random,
      }));
    } else if (req.url === '/exit') {
      res.setHeader('connection', 'close');
      res.end('bye', () => {
        if (exitMode === 'hard') addon.hardExit(0);
        else if (exitMode === 'process.exit') process.exit(0);
        else { server.close(); server.closeAllConnections(); }
      });
    } else {
      handler(req, res);
    }
  });
  server.keepAliveTimeout = 100;
  server.listen({ fd });
}

// ---- master side ----
const STORM_TRACE_DIR = '/tmp/storm-trace';

// What a stuck storm child was doing, from the outside: its trace file,
// scheduler state, kernel wait channel, plus host memory pressure.
function stormDiag(pid) {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return `(${e.code})`; } };
  const stat = read(`/proc/${pid}/stat`);
  const mem = read('/proc/meminfo').split('\n')
    .filter((l) => /^(MemAvailable|SwapTotal|SwapFree):/.test(l)).join('; ');
  return {
    trace: read(`${STORM_TRACE_DIR}/${pid}`),
    state: stat.startsWith('(') ? stat : stat.split(') ')[1]?.split(' ')[0],
    wchan: read(`/proc/${pid}/wchan`),
    loadavg: read('/proc/loadavg'),
    mem,
  };
}

// [pid, code, signal] once the child has exited, [0] while it runs.
function pollExit(pid) {
  const rec = apiChildren.get(pid);
  if (rec === undefined) return addon.waitpid(pid, true);
  if (rec.exit === null) return [0];
  apiChildren.delete(pid);
  return [pid, ...rec.exit];
}

async function waitExit(pid, watchdogMs, label) {
  const t0 = Date.now();
  for (;;) {
    const [r, code, sig] = pollExit(pid);
    if (r === pid) return { exited: true, code, signal: sig, ms: Date.now() - t0 };
    if (r < 0) return { exited: false, error: r };
    if (Date.now() - t0 > watchdogMs) {
      const dump = gdbDump(pid, label);
      process.kill(pid, 'SIGKILL');
      if (apiChildren.has(pid)) {
        while (pollExit(pid)[0] !== pid) await sleep(5);
      } else {
        addon.waitpid(pid, false);
      }
      return { exited: false, hang: true, ms: Date.now() - t0, dump };
    }
    await sleep(10);
  }
}

function gdbDump(pid, label) {
  const file = path.join(outDir(), `hang-${process.arch}-${label}-${pid}.txt`);
  const r = spawnSync('gdb', ['-batch', '-p', String(pid), '-ex', 'info threads', '-ex', 'thread apply all bt 25'],
    { encoding: 'utf8', timeout: 30000 });
  fs.writeFileSync(file, (r.stdout || '') + (r.stderr || ''));
  return file;
}

function outDir() {
  const d = path.join(__dirname, 'results');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  const r = (x) => Math.round(x * 100) / 100;
  return { n: s.length, min: r(s[0]), p10: r(q(0.1)), median: r(q(0.5)), p90: r(q(0.9)), max: r(s[s.length - 1]) };
}

async function correctness() {
  const children = opt('children', 10);
  const gcs = opt('gcs', 1000);
  const exitMode = opt('exit', 'hard');
  const kind = opt('app', 'big');
  const { handler } = loadApp(kind);
  globalThis.__preforkGraph = selftest.buildGraph();
  globalThis.__preforkChecksum = selftest.checksum(globalThis.__preforkGraph);
  const [fd, port] = addon.listenTcp(0);

  const report = {
    mode: 'correctness', node: process.version, v8: process.versions.v8, uv: process.versions.uv,
    arch: process.arch, execArgv: process.execArgv, children, gcs, exitMode, app: kind,
    masterThreadsBeforeControl: addon.threads(),
  };
  if (!flag('no-control')) {
    report.control = await selftest.runAll({ gcs, threads: addon.threads });
  }
  report.masterThreadsAtFork = addon.threads();
  report.results = [];

  for (let i = 0; i < children; i++) {
    const t0 = performance.now();
    const pid = await doFork();
    const forkMs = performance.now() - t0;
    if (pid === 0) return childMain(fd, handler, exitMode, gcs);
    if (pid < 0) throw new Error(`fork failed: ${pid}`);
    const r = { i, pid, forkMs: Math.round(forkMs * 100) / 100 };
    try {
      let served = 0;
      for (let k = 0; k < 50; k++) {
        const res = await get(port, '/', 10000);
        if (res.status === 200 && JSON.parse(res.body).pid === pid) served++;
      }
      r.served = served;
      r.selftest = JSON.parse((await get(port, '/selftest', opt('selftest-timeout', 120000))).body);
      await get(port, '/exit', 10000);
    } catch (e) {
      r.error = String(e && e.message);
    }
    r.exit = await waitExit(pid, 10000, `${exitMode}-${i}`);
    r.pass = evaluate(r);
    report.results.push(r);
    const st = r.selftest;
    console.log(`child ${i} pid=${pid} served=${r.served}/50 ` +
      (st ? `gc(major=${st.gc.observed.major},minor=${st.gc.observed.minor},intact=${st.gc.graphIntact && st.gc.survivorsIntact},${st.gc.ms}ms) ` +
            `jit(natural=${st.jit.natural.reached ? 'turbofan@' + st.jit.natural.ms + 'ms' : 'NO'},maglev=${st.jit.natural.maglevSeen},` +
            `reopt=${st.jit.deopt && st.jit.deopt.reoptimized},forced=${st.jit.forced.turbofan}) ` +
            `io=${JSON.stringify(st.io)} ` : '') +
      `exit=${JSON.stringify(r.exit)} ${r.error ? 'error=' + r.error : ''} => ${r.pass ? 'PASS' : 'FAIL'}`);
  }
  report.masterThreadsAtEnd = addon.threads();
  report.forkImpl = forkImpl;
  report.forkLog = forkLog;
  report.summary = {
    pass: report.results.filter((r) => r.pass).length,
    fail: report.results.filter((r) => !r.pass).length,
    hangs: report.results.filter((r) => r.exit && r.exit.hang).length,
    distinctMathRandom: new Set(report.results.map((r) => r.selftest && r.selftest.random.math)).size,
    distinctRandomBytes: new Set(report.results.map((r) => r.selftest && r.selftest.random.bytes)).size,
    distinctUUID: new Set(report.results.map((r) => r.selftest && r.selftest.random.uuid)).size,
  };
  write(report, `correctness-${exitMode}`);
  console.log(JSON.stringify(report.summary));
}

function evaluate(r) {
  const st = r.selftest;
  if (!st || r.error) return false;
  const io = st.io;
  return r.served === 50 &&
    st.gc.observed.major >= st.gc.requested.major && st.gc.graphIntact && st.gc.survivorsIntact &&
    st.jit.natural.reached && st.jit.deopt && st.jit.deopt.reoptimized && st.jit.forced.turbofan &&
    io.fsReadOk && io.pbkdf2Ok && io.zlibOk && io.promiseOk &&
    r.exit.exited && r.exit.code === 0;
}

async function starttime() {
  const runs = opt('runs', 30);
  const kind = opt('app', 'big');
  const coldboot = path.join(__dirname, 'coldboot.js');
  const tl0 = performance.now();
  const { handler } = loadApp(kind);
  const masterLoadMs = performance.now() - tl0;
  const [fd, port] = addon.listenTcp(0);
  addon.clearCloexec(fd);
  const cold = [], forked = [], forkCall = [], failures = [];
  for (let i = 0; i < runs + 2; i++) {
    // Cold boot: spawn -> first response, socket pre-bound and inherited as fd 3.
    let t0 = performance.now();
    const cp = spawn(process.execPath, [...process.execArgv, coldboot, kind],
      { stdio: ['ignore', 'inherit', 'inherit', fd] });
    const exited = new Promise((res) => cp.on('exit', res));
    let res = await get(port, '/', 30000);
    const coldMs = performance.now() - t0;
    if (JSON.parse(res.body).pid !== cp.pid) throw new Error('cold response from wrong process');
    cp.kill('SIGKILL');
    await exited;

    // Fork: fork() call -> first response from that child.
    t0 = performance.now();
    const pid = await doFork();
    const tf = performance.now();
    if (pid === 0) return childMain(fd, handler, 'hard', 0);
    let forkMs = null;
    try {
      res = await get(port, '/', 5000);
      forkMs = performance.now() - t0;
      if (JSON.parse(res.body).pid !== pid) throw new Error('fork response from wrong process');
      await get(port, '/exit', 5000);
    } catch (e) {
      failures.push({ i, pid, error: String(e.message) });
    }
    const ex = await waitExit(pid, forkMs === null ? 0 : 5000, `starttime-${i}`);
    if (!ex.exited && forkMs !== null) failures.push({ i, pid, error: 'no exit', ex });
    if (i >= 2) { cold.push(coldMs); if (forkMs !== null) forked.push(forkMs); forkCall.push(tf - t0); } // first 2 = warm-up
  }
  const report = {
    mode: 'starttime', forkImpl, forkLog: { attempts: forkLog.attempts, refusals: forkLog.refusals }, node: process.version, arch: process.arch, app: kind, runs,
    execArgv: process.execArgv, masterAppLoadMs: Math.round(masterLoadMs),
    coldBootToFirstResponseMs: stats(cold),
    forkToFirstResponseMs: stats(forked),
    forkSyscallMs: stats(forkCall),
    forkGc, forkPauseMs: pauseBreakdown(),
    forkFailures: failures,
    ratioMedian: Math.round((stats(forked).median / stats(cold).median) * 10000) / 100 + '%',
  };
  write(report, `starttime-${kind}`);
  console.log(JSON.stringify(report, null, 2));
}

// Fork storm: N fork/serve/exit cycles, K children in flight. Each child
// runs a short GC + JIT + I/O self-test over HTTP, then exits. After every
// batch the master checks it is back to its own baseline: thread names,
// open descriptors, no unreaped children.
async function storm() {
  const runs = opt('runs', 10000);
  const parallel = opt('parallel', 4);
  // Per-batch deadline for the children's answers (sanitizer builds are slower).
  const stormDeadline = opt('storm-deadline', 10000);
  const kind = opt('app', 'big');
  const { handler } = loadApp(kind);
  globalThis.__preforkGraph = selftest.buildGraph();
  globalThis.__preforkChecksum = selftest.checksum(globalThis.__preforkGraph);
  const [fd, port] = addon.listenTcp(0);
  const threadNames = () => addon.threads().map((t) => t.split(':')[1]).sort().join(',');
  const fdCount = () => fs.readdirSync('/proc/self/fd').length;
  // Child processes of the master, by name. ThreadSanitizer's runtime keeps
  // an llvm-symbolizer child once it has symbolized a stack (suppressed races
  // included); that one is the sanitizer's, not a leaked worker.
  const childNames = () => {
    const names = [];
    for (const tid of fs.readdirSync('/proc/self/task')) {
      const f = `/proc/self/task/${tid}/children`;
      if (!fs.existsSync(f)) continue;
      for (const pid of fs.readFileSync(f, 'utf8').trim().split(/\s+/).filter(Boolean)) {
        let comm = '?';
        try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch {}
        names.push(comm);
      }
    }
    return names;
  };
  const sanitizerHelpers = new Set();
  const children = () => childNames().filter((c) => {
    if (!/symbolizer/.test(c)) return true;
    sanitizerHelpers.add(c);
    return false;
  }).length;
  // Settle once so lazily opened descriptors exist before the baseline.
  await get(port, '/', 100).catch(() => {});
  const base = { threads: threadNames(), fds: fdCount(), rssMB: process.memoryUsage().rss / 2 ** 20 };
  const failures = [];
  const forkMs = [];
  const pauses = [];
  let done = 0, turbofan = 0, leakChecks = 0;
  const transientDrift = [];
  fs.mkdirSync(STORM_TRACE_DIR, { recursive: true });
  const randoms = new Set();
  const t0 = Date.now();
  while (done < runs) {
    const batch = [];
    for (let k = 0; k < parallel && done + batch.length < runs; k++) {
      const tf = performance.now();
      const pid = await doFork();
      if (pid === 0) return childMain(fd, handler, 'hard', 0);
      forkMs.push(performance.now() - tf);
      pauses.push(forkStats.reduce((a, x, i) => (i < 6 ? a + x : a), 0));
      batch.push(pid);
    }
    // Requests on the shared socket land on any live child; ask until every
    // child in the batch has answered its own self-test.
    const pending = new Set(batch);
    const deadline = Date.now() + stormDeadline;
    while (pending.size && Date.now() < deadline) {
      try {
        const r = JSON.parse((await get(port, '/storm', 10000)).body);
        if (!pending.has(r.pid)) continue;
        pending.delete(r.pid);
        if (!r.ok) failures.push({ pid: r.pid, error: 'selftest', r });
        if (r.turbofan) turbofan++;
        randoms.add(r.random.math);
        // This child is done: stop it so it no longer accepts.
        process.kill(r.pid, 'SIGKILL');
      } catch (e) {
        // Keep the batch's pids so the trace files show who held it.
        failures.push({ error: String(e.message), pending: [...pending],
                        diag: Object.fromEntries([...pending].map((p) => [p, stormDiag(p)])) });
        break;
      }
    }
    // Watchdog: a child still silent after 10 s is dumped with gdb and
    // killed by waitExit().
    for (const pid of batch) {
      const ex = await waitExit(pid, pending.has(pid) ? 0 : 10000, `storm-${done}`);
      if (pending.has(pid)) failures.push({ pid, error: 'no selftest response', ex, trace: stormDiag(pid).trace });
      else if (!ex.exited) failures.push({ pid, error: 'no exit', ex });
    }
    done += batch.length;
    // Master back to baseline?
    leakChecks++;
    for (const pid of batch) fs.rmSync(`${STORM_TRACE_DIR}/${pid}`, { force: true });
    // A just-closed client socket can still be counted for a moment, so a
    // drift only counts if it is still there 200 ms later.
    const snap = () => ({ threads: threadNames(), fds: fdCount(), children: children() });
    const drifted = (n) => n.threads !== base.threads || n.fds !== base.fds || n.children !== 0;
    let now = snap();
    if (drifted(now)) {
      const first = now;
      await sleep(200);
      now = snap();
      if (drifted(now)) failures.push({ at: done, error: 'master state drift', base, now });
      else transientDrift.push({ at: done, first });
    }
    if (done % 500 < parallel) {
      console.log(`storm ${done}/${runs} failures=${failures.length} ${Math.round((Date.now() - t0) / 1000)}s`);
    }
    if (failures.length > 20) break;
  }
  const report = {
    mode: 'storm', forkImpl, forkGc, node: process.version, arch: process.arch, app: kind, execArgv: process.execArgv,
    runs: done, parallel, seconds: Math.round((Date.now() - t0) / 1000),
    failures: failures.length, failureSamples: failures.slice(0, 20),
    turbofanChildren: turbofan, distinctMathRandom: randoms.size, leakChecks, transientDrift, sanitizerHelpers: [...sanitizerHelpers],
    masterBaseline: base,
    masterEnd: { threads: threadNames(), fds: fdCount(), children: children(), rssMB: process.memoryUsage().rss / 2 ** 20 },
    forkCallMs: stats(forkMs), forkPauseMs: stats(pauses),
    forkLog: { attempts: forkLog.attempts, refusals: forkLog.refusals },
  };
  write(report, `storm-${kind}`);
  console.log(JSON.stringify(report, null, 2));
}

// Per-step fork pause from forkLog.stats (ms), skipping the warm-up forks.
function pauseBreakdown(skip = 2) {
  const rows = forkLog.stats.slice(skip);
  if (!rows.length) return null;
  const names = ['prepare', 'platformStop', 'poolStop', 'checks', 'fork', 'restart'];
  const out = {};
  names.forEach((n, i) => { out[n] = stats(rows.map((r) => r[i])); });
  out.total = stats(rows.map((r) => r.slice(0, 6).reduce((a, x) => a + x, 0)));
  return out;
}

function write(report, name) {
  const f = path.join(outDir(), `${opt('tag', '') ? opt('tag', '') + '-' : ''}${name}-${process.arch}.json`);
  fs.writeFileSync(f, JSON.stringify(report, null, 2));
  console.log(`wrote ${f}`);
}

(mode === 'correctness' ? correctness() : mode === 'starttime' ? starttime() : mode === 'storm' ? storm() : Promise.reject(new Error(`mode? ${mode}`)))
  .catch((e) => { console.error(e); process.exitCode = 1; });
