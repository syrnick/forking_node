'use strict';
// Demo benchmark driver (DEMO_SCOPE.md). Runs inside the Linux container with
// the patched node: starts the mock upstream (CPUs 10-13), the server
// (CPUs 0-3), and, the moment the server reports ready, the load processes
// (CPUs 4-9). Records the boot timeline, per-second latency from ready on,
// memory and upstream traffic.
//
//   node bench.js --variant lazy|preload|parallel|roll|cluster [--workers 4]
//     [--seconds 40] [--loadgens 6] [--conc 48] [--out file.json]

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Hist } = require('../harness/loadgen');

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i < 0 ? d : argv[i + 1];
};
const variant = opt('variant', 'lazy');
const workers = Number(opt('workers', 4));
const seconds = Number(opt('seconds', 40));
const loadgens = Number(opt('loadgens', 6));
const conc = Number(opt('conc', 48));
const out = opt('out', null);
const node = process.execPath;
const port = 20000 + Math.floor(Math.random() * 12000);
const upPort = 7070;
const epoch = () => performance.timeOrigin + performance.now();
const r1 = (x) => (x == null ? x : Math.round(x * 10) / 10);

function getJSON(p, method = 'GET') {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: upPort, path: p, method }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(JSON.parse(b)));
    }).on('error', reject).end();
  });
}

function lines(proc, onLine) {
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        onLine(JSON.parse(l));
      } catch { /* not JSON */ }
    }
  });
}

// PSS (MB) of a process and all its descendants.
function treePss(root) {
  const kids = {};
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      (kids[ppid] ??= []).push(Number(d));
    } catch { /* gone */ }
  }
  let thp = {};
  const pss = (pid) => {
    try {
      const sr = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      thp = { anonHugeMB: r1(Number(/^AnonHugePages:\s+(\d+)/m.exec(sr)[1]) / 1024),
        anonMB: r1(Number(/^Anonymous:\s+(\d+)/m.exec(sr)[1]) / 1024) };
      return Number(/^Pss:\s+(\d+)/m.exec(sr)[1]) / 1024;
    } catch {
      thp = {};
      return 0;
    }
  };
  const res = { total: 0, procs: [] };
  const walk = (pid) => {
    const mb = pss(pid);
    res.total += mb;
    res.procs.push({ pid, mb: r1(mb), ...thp });
    for (const k of kids[pid] ?? []) walk(k);
  };
  walk(root);
  res.total = r1(res.total);
  return res;
}

// Once a second from ready: per process in the server tree, minor page
// faults and CPU (cumulative, from /proc/<pid>/stat) and established
// connections on the server port (socket inodes in /proc/<pid>/fd matched
// against /proc/net/tcp).
function sampleTree(root, port) {
  const kids = {};
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      (kids[ppid] ??= []).push(Number(d));
    } catch { /* gone */ }
  }
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const estab = new Set();
  const tcp = ['/proc/net/tcp', '/proc/net/tcp6'].map((f) => {
    try { return fs.readFileSync(f, 'utf8'); } catch { return ''; }
  }).join('\n');
  for (const l of tcp.split('\n')) {
    const f = l.trim().split(/\s+/);
    if (f.length > 9 && f[1].endsWith(`:${hexPort}`) && f[3] === '01') estab.add(f[9]);
  }
  const out = {};
  const walk = (pid) => {
    try {
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').slice(0);
      const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
      let conns = 0;
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
          if (m && estab.has(m[1])) conns++;
        } catch { /* closed */ }
      }
      out[pid] = { minflt: Number(f[7]), majflt: Number(f[9]), cpuTicks: Number(f[11]) + Number(f[12]), conns };
    } catch { /* gone */ }
    for (const k of kids[pid] ?? []) walk(k);
  };
  walk(root);
  return out;
}

async function main() {
  // Upstream: started once per container and reused.
  try {
    await getJSON('/stats');
  } catch {
    const up = spawn('taskset', ['-c', '10-13', node, path.join(__dirname, 'upstream.js'), String(upPort)],
      { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    await new Promise((r) => lines(up, (o) => o.event === 'upstream-ready' && r()));
    up.unref();
  }
  await getJSON('/reset', 'POST');

  const env = { ...process.env, DEMO_WARMUP: variant === 'cluster' ? 'preload' : variant, NEXT_TELEMETRY_DISABLED: '1' };
  const harness = path.join(__dirname, '..', 'harness');
  const args = variant === 'cluster' ?
    [path.join(harness, 'run.js'), __dirname, '--mode', 'cluster', '--workers', String(workers), '--port', String(port)] :
    ['--experimental-fork', '--no-warnings', path.join(harness, 'serve.js'), __dirname,
      '--workers', String(workers), '--port', String(port), '--accept', opt('accept', 'reuseport'),
      // e.g. --server-args --handoff,--balance-ms,500
      ...(opt('server-args', '') || '').split(',').filter(Boolean)];
  const t0 = epoch();
  const nodeFlags = (opt('node-flags', '') || '').split(',').filter(Boolean);
  const srv = spawn('taskset', ['-c', '0-3', node, ...nodeFlags, ...args], { stdio: ['ignore', 'pipe', 'inherit'], env });
  const serverLog = opt('server-log', null);
  if (serverLog) srv.stdout.on('data', (d) => fs.appendFileSync(serverLog, d));
  const timelines = [];
  const events = [];
  const marks = [];
  const lifecycle = [];
  let handoffs = null;
  let readyAt = null;
  const ready = new Promise((resolve, reject) => {
    srv.on('exit', (c, s) => reject(new Error(`server exited ${c ?? s} before ready`)));
    lines(srv, (o) => {
      if (o.event === 'app-timeline') timelines.push(o);
      else if (o.event === 'ready' && !readyAt) {
        readyAt = epoch();
        resolve(o);
      } else if (['m:exit', 'm:worker-ready', 'm:backoff', 'm:taint', 'c:exit', 'c:worker-ready'].includes(o.event)) {
        // Crashes and replacements (manager: m:, cluster primary: c:).
        lifecycle.push({ event: o.event, atMs: r1(epoch() - t0), pid: o.pid, code: o.code, readyMs: o.readyMs, delayMs: o.delayMs });
        events.push(o.event);
      } else if (o.event === 'exit' && o.handoffs) {
        handoffs = o.handoffs;
      } else if (o.event?.startsWith('m:')) {
        events.push(o.event);
        // The warm-up and roll in 'roll' mode, in ms from start.
        if (['m:warm-start', 'm:warm-done', 'm:restart-done'].includes(o.event)) {
          marks.push({ event: o.event.slice(2), atMs: r1(epoch() - t0), ms: o.ms });
        }
      }
    });
  });
  const readyEv = await ready;
  const bootMs = readyAt - t0;

  // Load starts at once; windows count from the ready moment.
  const gens = Array.from({ length: loadgens }, () => new Promise((resolve, reject) => {
    const p = spawn('taskset', ['-c', '4-9', node, path.join(__dirname, 'bench-load.js'),
      String(port), String(seconds), String(Math.ceil(conc / loadgens)), String(readyAt)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let b = '';
    p.stdout.on('data', (d) => (b += d));
    // 'close', not 'exit': stdout may still hold data at exit.
    p.on('close', (c) => (c === 0 ? resolve(JSON.parse(b)) : reject(new Error(`load process exited ${c}`))));
  }));
  const procSamples = [];
  const sampler = opt('sample', '0') === '1' && setInterval(() => {
    procSamples.push({ t: r1((epoch() - readyAt) / 1000), procs: sampleTree(srv.pid, port) });
  }, 1000);
  // Memory 5 s into the load, and at the end.
  let pssEarly = null;
  setTimeout(() => (pssEarly = treePss(srv.pid)), 5000);
  const results = await Promise.all(gens);
  if (sampler) clearInterval(sampler);
  const pssEnd = treePss(srv.pid);
  const upstream = await getJSON('/stats');
  const stopAtMs = r1(epoch() - t0);
  srv.kill('SIGTERM');
  await new Promise((r) => srv.on('exit', r));
  // Lines printed just before the exit may still be in the pipe.
  await new Promise((r) => (srv.stdout.readableEnded ? r() : srv.stdout.once('end', r)));

  const total = new Hist();
  const windows = [];
  for (const r of results) {
    total.merge(Hist.from(r.total));
    r.windows.forEach((w, i) => {
      if (!w) return;
      const W = (windows[i] ??= { ok: 0, errors: 0, invalid: 0, hist: new Hist() });
      W.ok += w.ok;
      for (const [pid, n] of Object.entries(w.pids ?? {})) (W.pids ??= {})[pid] = (W.pids[pid] || 0) + n;
      for (const [pid, x] of Object.entries(w.lat ?? {})) (W.lat ??= {})[pid] = (W.lat[pid] || 0) + x;
      W.errors += w.errors;
      W.invalid += w.invalid;
      W.hist.merge(Hist.from(w.hist));
    });
  }
  const perSecond = windows.map((w, i) => w && ({ s: i, rps: w.ok, errors: w.errors, invalid: w.invalid, pids: w.pids,
  meanMsByPid: w.lat && Object.fromEntries(Object.entries(w.lat).map(([p, x]) => [p, r1(x / w.pids[p])])), ...w.hist.summary() }));
  const steady = new Hist();
  windows.slice(20).forEach((w) => w && steady.merge(w.hist));
  const steadyOk = windows.slice(20).reduce((a, w) => a + (w?.ok ?? 0), 0);
  const res = {
    variant, workers, seconds, conc, loadgens,
    bootMs: r1(bootMs),
    timelines,
    marks,
    lifecycle,
    procSamples,
    handoffs: null,
    balanceEvents: events.filter((e) => e === 'm:balance').length,
    ready: readyEv,
    firstOkMs: r1(Math.min(...results.map((r) => r.firstOkMs ?? Infinity))),
    perSecond,
    first5s: (() => {
      const h = new Hist();
      windows.slice(0, 5).forEach((w) => w && h.merge(w.hist));
      return { ok: h.n, ...h.summary() };
    })(),
    steady: { rps: Math.round(steadyOk / Math.max(1, windows.length - 20)), ...steady.summary() },
    total: total.summary(),
    pssEarly,
    pssEnd,
    upstream,
    managerEvents: events.length,
    errorSamples: results.flatMap((r) => r.errorSamples).slice(0, 10),
    slow: results.map((r) => r.slow),
  };
  // Workers that died while serving, and how long their replacements took
  // to listen (from the fork).
  res.crashes = lifecycle.filter((e) => e.event.endsWith(':exit') && e.atMs < stopAtMs && e.code !== 0).length;
  const repl = lifecycle.filter((e) => e.event.endsWith(':worker-ready') && e.atMs > bootMs).map((e) => e.readyMs).sort((a, b) => a - b);
  res.replacementReadyMs = repl.length ? { n: repl.length, p50: repl[repl.length >> 1], max: repl[repl.length - 1] } : null;
  res.backoffs = lifecycle.filter((e) => e.event === 'm:backoff').length;
  res.taints = lifecycle.filter((e) => e.event === 'm:taint' && e.atMs < stopAtMs).length;
  res.handoffs = handoffs;
  res.errors = perSecond.reduce((x, w) => x + (w?.errors ?? 0), 0);
  res.invalid = perSecond.reduce((x, w) => x + (w?.invalid ?? 0), 0);
  if (out) fs.writeFileSync(out, JSON.stringify(res, null, 1));
  const fmt = (w) => `${w.rps}/${w.p50}/${w.p99}`;
  console.log(`${variant}: boot ${(bootMs / 1000).toFixed(1)} s; first 5 s p50/p99 ${res.first5s.p50}/${res.first5s.p99} ms; ` +
    `steady ${res.steady.rps} req/s p50/p99 ${res.steady.p50}/${res.steady.p99} ms; errors ${res.errors} invalid ${res.invalid}; ` +
    `PSS ${pssEnd.total} MB; upstream served ${upstream.served}; crashes ${res.crashes}, replacement ready p50 ` +
    `${res.replacementReadyMs?.p50 ?? '-'} ms max ${res.replacementReadyMs?.max ?? '-'} ms, backoffs ${res.backoffs}, taints ${res.taints}`);
  console.log(`  per second (req/p50/p99): ${perSecond.slice(0, 10).map((w) => (w ? fmt(w) : '-')).join('  ')}`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
