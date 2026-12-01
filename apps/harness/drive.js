'use strict';
// Drives one application-track run: starts run.js with the right Node
// binary and flags, waits for every worker to listen, runs the load
// generator, optionally SIGKILLs one worker mid-run, stops the server and
// writes a combined JSON report. Runs on stock Node.
//
//   node drive.js --app apps/bare --mode cluster|fork-naive|fork-hooks
//     --stock-node PATH --fork-node PATH [--workers 4] [--duration 30]
//     [--concurrency 32] [--kill-one-at SECONDS] [--out FILE]
//     [--accept shared|reuseport] [--server-cpus LIST] [--loadgens N]
//     [--warmup SECONDS] [--keepalive true|false]
//     [--restart-every SECONDS] [--recycle-requests N] [--drain-grace MS]
//     [--sample-every SECONDS] [--collect true|false]
//
// A2 additions: --server-cpus pins the server (master and workers) with
// taskset; --loadgens N splits the load over N processes (concurrency is
// the total); --warmup runs unmeasured load first. The report adds PSS per
// process (/proc/<pid>/smaps_rollup) before load and at the end of it, and
// the server's CPU time over the measured run.
//
// M3 additions: --mode manager runs the app under packages/fork-server
// (apps/harness/serve.js); --restart-every sends the master SIGUSR2 (phased
// restart) on a timer during the measured run; --recycle-requests and
// --drain-grace pass through; --sample-every records the master's fds,
// threads, PSS and child processes (and zombies) over time; --collect false
// turns off duplicate-ID tracking for long runs.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const loadgen = require('./loadgen');

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? def : argv[i + 1];
};
const app = path.resolve(opt('app'));
const mode = opt('mode', 'fork-hooks');
const workers = Number(opt('workers', 4));
const durationMs = Number(opt('duration', 30)) * 1000;
const concurrency = Number(opt('concurrency', 32));
const killAt = opt('kill-one-at') === undefined ? null : Number(opt('kill-one-at')) * 1000;
const out = opt('out');
const accept = opt('accept', 'shared');
const serverCpus = opt('server-cpus');
const loadgens = Number(opt('loadgens', 1));
const warmupMs = Number(opt('warmup', 0)) * 1000;
const keepAlive = opt('keepalive', 'true') === 'true';
const restartEveryMs = opt('restart-every') === undefined ? null : Number(opt('restart-every')) * 1000;
const recycleRequests = Number(opt('recycle-requests', 0));
const drainGrace = opt('drain-grace');
const sampleEveryMs = opt('sample-every') === undefined ? null : Number(opt('sample-every')) * 1000;
const collect = opt('collect', 'true') === 'true';
const node = mode === 'cluster' ? opt('stock-node', process.execPath) : opt('fork-node');
const flags = mode === 'cluster' ? [] : ['--experimental-fork', '--no-warnings'];
// Below the ephemeral range (32768+): a client socket in TIME_WAIT from an
// earlier run can hold a port there and make listen() fail.
const port = 20000 + Math.floor(Math.random() * 12000);

function startServer() {
  const t0 = performance.now();
  const args = mode === 'manager' ?
    [...flags, path.join(__dirname, 'serve.js'), app, '--workers', String(workers), '--port', String(port),
      '--accept', accept, '--recycle-requests', String(recycleRequests),
      ...(drainGrace === undefined ? [] : ['--drain-grace', drainGrace])] :
    [...flags, path.join(__dirname, 'run.js'), app,
      '--mode', mode, '--workers', String(workers), '--port', String(port)];
  if (mode !== 'cluster' && mode !== 'manager') args.push('--accept', accept);
  // taskset execs the server, so the pid is the master's.
  const p = serverCpus ?
    spawn('taskset', ['-c', serverCpus, node, ...args], { stdio: ['ignore', 'pipe', 'inherit'] }) :
    spawn(node, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const events = [];
  let buf = '';
  const waiters = [];
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      ev.atMs = Math.round(performance.now() - t0);
      events.push(ev);
      for (const w of waiters.splice(0)) w();
    }
  });
  const next = (name, timeoutMs) => new Promise((resolve, reject) => {
    const check = () => {
      const ev = events.find((e) => e.event === name || e.event === 'error');
      if (ev) return ev.event === 'error' ? reject(new Error(ev.error)) : resolve(ev);
      waiters.push(check);
    };
    setTimeout(() => reject(new Error(`no ${name} event within ${timeoutMs} ms`)), timeoutMs).unref();
    check();
  });
  const exited = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
  return { p, next, exited, events, startMs: t0 };
}

// ---- memory and CPU of the server processes ----

function smaps(pid) {
  try {
    const out = {};
    for (const line of fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').split('\n')) {
      const m = /^(\w+):\s+(\d+) kB/.exec(line);
      if (m) out[m[1]] = Number(m[2]);
    }
    const mb = (k) => Math.round((out[k] || 0) / 102.4) / 10;
    return {
      rssMB: mb('Rss'), pssMB: mb('Pss'), pssAnonMB: mb('Pss_Anon'), pssFileMB: mb('Pss_File'),
      privateMB: Math.round(((out.Private_Clean || 0) + (out.Private_Dirty || 0)) / 102.4) / 10,
      sharedMB: Math.round(((out.Shared_Clean || 0) + (out.Shared_Dirty || 0)) / 102.4) / 10,
    };
  } catch (e) {
    return { error: e.code || e.message };
  }
}

const CLK_TCK = 100;
// CPU time (user + system) and minor page faults of one process.
function procStat(pid) {
  try {
    // Fields after the parenthesised command name: minflt is the 10th field,
    // utime the 14th, stime the 15th.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { cpuMs: ((Number(f[11]) + Number(f[12])) * 1000) / CLK_TCK, minflt: Number(f[7]) };
  } catch {
    return null;
  }
}

function memory(pids) {
  const procs = Object.fromEntries(Object.entries(pids).map(([role, pid]) => [role, { pid, ...smaps(pid) }]));
  const workerList = Object.entries(procs).filter(([r]) => r !== 'master').map(([, v]) => v);
  const sum = (k, list) => Math.round(list.reduce((a, v) => a + (v[k] || 0), 0) * 10) / 10;
  return {
    procs,
    totalPssMB: sum('pssMB', Object.values(procs)),
    workerPssMB: sum('pssMB', workerList),
    meanWorkerPssMB: Math.round((sum('pssMB', workerList) / workerList.length) * 10) / 10,
    meanWorkerPrivateMB: Math.round((sum('privateMB', workerList) / workerList.length) * 10) / 10,
  };
}

// The master's descriptors, threads, PSS, children and zombie children.
function masterSample(pid) {
  const out = {};
  try { out.fds = fs.readdirSync(`/proc/${pid}/fd`).length; } catch { out.fds = null; }
  try { out.threads = fs.readdirSync(`/proc/${pid}/task`).length; } catch { out.threads = null; }
  out.pssMB = smaps(pid).pssMB ?? null;
  let children = 0;
  let zombies = 0;
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); } catch { continue; }
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(f[1]) !== pid) continue;
    children++;
    if (f[0] === 'Z') zombies++;
  }
  return { ...out, children, zombies };
}

// Per-CPU time counters from /proc/stat (USER_HZ ticks), for the CPUs the
// server is pinned to: shows steal and idle on a VM.
function cpuTicks() {
  const out = {};
  for (const line of fs.readFileSync('/proc/stat', 'utf8').split('\n')) {
    const m = /^cpu(\d+) (.*)$/.exec(line);
    if (!m) continue;
    const [user, nice, system, idle, iowait, irq, softirq, steal] = m[2].split(' ').map(Number);
    out[m[1]] = { user: user + nice, system: system + irq + softirq, idle: idle + iowait, steal };
  }
  return out;
}
function cpuDelta(a, b, cpus) {
  const out = {};
  for (const c of cpus) {
    const d = {};
    for (const k of ['user', 'system', 'idle', 'steal']) d[k] = b[c][k] - a[c][k];
    const tot = d.user + d.system + d.idle + d.steal || 1;
    out[c] = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Math.round((1000 * v) / tot) / 10]));
  }
  return out;
}
function cpuList(spec) {
  if (!spec) return Object.keys(cpuTicks());
  return spec.split(',').flatMap((r) => {
    const [a, b] = r.split('-').map(Number);
    return Array.from({ length: (b ?? a) - a + 1 }, (_, i) => String(a + i));
  });
}

// Counts and timings of the manager's events (mode manager).
function summarizeManager(events) {
  const m = events.filter((e) => typeof e.event === 'string' && e.event.startsWith('m:'));
  const count = {};
  for (const e of m) count[e.event.slice(2)] = (count[e.event.slice(2)] || 0) + 1;
  const restarts = m.filter((e) => e.event === 'm:restart-done').map((e) => e.ms);
  const readyMs = m.filter((e) => e.event === 'm:worker-ready').map((e) => e.readyMs).sort((a, b) => a - b);
  const exits = m.filter((e) => e.event === 'm:exit');
  return {
    count,
    restartMs: restarts.length ? { n: restarts.length, min: Math.min(...restarts), max: Math.max(...restarts) } : null,
    workerReadyMs: readyMs.length ? { n: readyMs.length, p50: readyMs[Math.floor(readyMs.length / 2)], max: readyMs.at(-1) } : null,
    unexpectedExits: exits.filter((e) => e.state !== 'draining').map((e) => ({ pid: e.pid, code: e.code, signal: e.signal, state: e.state })),
    failures: m.filter((e) => e.event === 'm:failure' || e.event === 'm:worker-error').slice(0, 10),
    recycles: m.filter((e) => e.event === 'm:recycle').length,
    slowHeartbeats: m.filter((e) => e.event === 'm:slow-heartbeat' || e.event === 'm:hung').slice(0, 30),
  };
}

// ---- load ----

function pct(sorted, p) {
  return sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

// Runs the load over N processes and merges their reports.
async function multiLoad(ms) {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-load-'));
  const per = Math.ceil(concurrency / loadgens);
  const files = [];
  await Promise.all(Array.from({ length: loadgens }, (_, i) => new Promise((resolve, reject) => {
    const f = path.join(dir, `${i}.json`);
    files.push(f);
    const cp = spawn(process.execPath, [path.join(__dirname, 'loadproc.js'),
      JSON.stringify({ app, port, concurrency: per, durationMs: ms, keepAlive, collect }), f], { stdio: 'inherit' });
    cp.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`load process ${i} exit ${code}`))));
  })));
  const rs = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  fs.rmSync(dir, { recursive: true, force: true });
  const hist = new loadgen.Hist();
  for (const r of rs) hist.merge(loadgen.Hist.from(r.latencyHist));
  const perWorker = {};
  const connsPerWorker = {};
  for (const r of rs) for (const [k, v] of Object.entries(r.perWorker)) perWorker[k] = (perWorker[k] || 0) + v;
  for (const r of rs) for (const [k, v] of Object.entries(r.connsPerWorker)) connsPerWorker[k] = (connsPerWorker[k] || 0) + v;
  const collected = {};
  const duplicates = {};
  const seen = {};
  for (const r of rs) {
    for (const [p, vals] of Object.entries(r.collectedValues ?? {})) {
      seen[p] ??= new Set();
      for (const v of vals) {
        if (seen[p].has(v)) duplicates[p] = (duplicates[p] || 0) + 1;
        else seen[p].add(v);
      }
    }
    for (const [p, n] of Object.entries(r.duplicates)) duplicates[p] = (duplicates[p] || 0) + n;
  }
  for (const [p, set] of Object.entries(seen)) collected[p] = set.size;
  const seconds = Math.max(...rs.map((r) => r.seconds));
  const sum = (k) => rs.reduce((a, r) => a + r[k], 0);
  const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
  return {
    loadgens, concurrency: per * loadgens, keepAlive, seconds,
    requests: sum('requests'), ok: sum('ok'), rps: Math.round(sum('ok') / seconds),
    latencyMs: hist.summary(),
    errors: sum('errors'), errorSamples: rs.flatMap((r) => r.errorSamples).slice(0, 20),
    invalid: sum('invalid'), invalidSamples: rs.flatMap((r) => r.invalidSamples).slice(0, 20),
    perWorker, connsPerWorker, collected, duplicates,
    clientCores: rs.map((r) => r.clientCores),
  };
}

(async () => {
  const srv = startServer();
  const ready = await srv.next('ready', 120000);
  const { routes } = await require(path.join(app, 'app.js')).load({ routesOnly: true });
  const pids = { master: srv.p.pid };
  ready.workers.forEach((w, i) => (pids[`worker${i}`] = w.pid));
  // Let the workers settle (connect, first GC) before the idle sample.
  await new Promise((r) => setTimeout(r, 1000));
  const memIdle = memory(pids);
  let warmup = null;
  if (warmupMs > 0) {
    const w = loadgens > 1 ? await multiLoad(warmupMs) :
      await loadgen.run({ port, routes, concurrency, durationMs: warmupMs, keepAlive });
    warmup = { rps: w.rps, ok: w.ok, errors: w.errors, invalid: w.invalid };
  }
  const memWarm = warmupMs > 0 ? memory(pids) : null;
  const stat0 = Object.fromEntries(Object.entries(pids).map(([r, p]) => [r, procStat(p)]));
  const ticks0 = cpuTicks();
  let killed = null;
  // Phased restarts on a timer, and samples of the master, during the
  // measured run.
  const timers = [];
  const restarts = [];
  if (restartEveryMs) {
    timers.push(setInterval(() => {
      restarts.push(Date.now());
      srv.p.kill('SIGUSR2');
    }, restartEveryMs));
  }
  const samples = [];
  const tRun = performance.now();
  if (sampleEveryMs) {
    const sample = () => samples.push({ atS: Math.round((performance.now() - tRun) / 1000), ...masterSample(srv.p.pid) });
    sample();
    timers.push(setInterval(sample, sampleEveryMs));
  }
  const report = loadgens > 1 ? await multiLoad(durationMs) : await loadgen.run({
    port, routes, concurrency, durationMs, keepAlive, collect,
    onTick(elapsed) {
      if (killAt !== null && killed === null && elapsed >= killAt) {
        killed = { pid: ready.workers[0].pid, atMs: Math.round(elapsed) };
        process.kill(killed.pid, 'SIGKILL');
      }
    },
  });
  // Every CPU, grouped: the server's, the load generator's (this process's
  // affinity) and the rest (Postgres in the A2/M3 setup).
  const ticks1 = cpuTicks();
  const all = Object.keys(ticks1);
  const serverSet = cpuList(serverCpus);
  const loadSet = cpuList(fs.readFileSync('/proc/self/status', 'utf8').match(/Cpus_allowed_list:\s+(\S+)/)[1]);
  const group = (set) => {
    const d = cpuDelta(ticks0, ticks1, set);
    const mean = (k) => Math.round((set.reduce((a, c) => a + d[c][k], 0) / set.length) * 10) / 10;
    return { cpus: set.join(','), user: mean('user'), system: mean('system'), idle: mean('idle'), steal: mean('steal') };
  };
  const serverCpuSplit = {
    server: group(serverSet), load: group(loadSet),
    other: group(all.filter((c) => !serverSet.includes(c) && !loadSet.includes(c))),
  };
  for (const t of timers) clearInterval(t);
  if (sampleEveryMs) samples.push({ atS: Math.round((performance.now() - tRun) / 1000), ...masterSample(srv.p.pid) });
  const cpu = {};
  const faults = {};
  for (const [r, p] of Object.entries(pids)) {
    const a = stat0[r];
    const b = procStat(p);
    cpu[r] = a && b ? b.cpuMs - a.cpuMs : null;
    faults[r] = a && b ? b.minflt - a.minflt : null;
  }
  const cpuTotal = Object.values(cpu).reduce((a, x) => a + (x || 0), 0);
  const faultTotal = Object.values(faults).reduce((a, x) => a + (x || 0), 0);
  const serverCpu = {
    perProcessMs: cpu, totalMs: cpuTotal,
    cores: Math.round((cpuTotal / 1000 / report.seconds) * 100) / 100,
    usPerRequest: Math.round((cpuTotal * 1000) / Math.max(1, report.ok)),
    // Minor faults over the measured run (copy-on-write breaks show up here).
    minorFaults: faults, minorFaultsTotal: faultTotal,
    // % of each server CPU's time: user, system, idle, steal (from /proc/stat).
    cpuSplit: serverCpuSplit,
  };
  const memLoaded = memory(pids);
  srv.p.kill('SIGTERM');
  const exit = await srv.next('exit', 30000).catch((e) => ({ error: e.message }));
  const proc = await srv.exited;
  const result = {
    app: path.basename(app), mode, accept: mode === 'cluster' ? 'cluster' : accept, workers,
    node: process.version, serverNode: node, serverCpus: serverCpus ?? null,
    ready, warmup, load: report, serverCpu, memory: { idle: memIdle, warm: memWarm, loaded: memLoaded },
    killed, exit, serverExit: proc,
    ...(restartEveryMs ? { restartsSent: restarts.length } : {}),
    ...(mode === 'manager' ? { managerEvents: summarizeManager(srv.events) } : {}),
    ...(sampleEveryMs ? { masterSamples: samples } : {}),
  };
  const json = JSON.stringify(result, null, 2);
  if (out) fs.writeFileSync(out, json);
  console.log(json);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
