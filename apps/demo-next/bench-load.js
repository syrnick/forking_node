'use strict';
// One load process for bench.js: keep-alive requests over every demo route
// for a fixed time, with latency histograms per 1 s window. Windows are
// counted from the epoch time t0 given by the driver (the moment the server
// reported ready), so several load processes line up.
//
//   node bench-load.js <port> <seconds> <concurrency> <t0EpochMs>

const http = require('http');
const { Hist } = require('../harness/loadgen');
const { routes } = require('./app-routes');

const [port, seconds, conc, t0] = process.argv.slice(2).map(Number);
const now = () => performance.timeOrigin + performance.now();
const end = t0 + seconds * 1000;
const agent = new http.Agent({ keepAlive: true, maxSockets: conc });
const windows = [];
const win = (t) => (windows[Math.floor((t - t0) / 1000)] ??= { ok: 0, errors: 0, invalid: 0, hist: new Hist() });
const total = new Hist();
const errorSamples = [];
let firstOkMs = null;
// Requests over 60 ms after the first 10 s, by route and by worker.
const slow = { byPath: {}, byPid: {}, all: {} };

const get = (p) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, agent }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (body += c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.setTimeout(30000, () => req.destroy(new Error('timeout')));
  req.on('error', reject);
});

async function loop(i) {
  let seq = Math.floor(Math.random() * routes.length) + i * 7;
  while (now() < end) {
    const r = routes[seq++ % routes.length];
    const ts = now();
    let res;
    try {
      res = await get(r.path);
    } catch (e) {
      win(ts).errors++;
      if (errorSamples.length < 10) errorSamples.push({ atMs: Math.round(ts - t0), error: e.code || e.message });
      // As a client would before retrying: a refused connection (every
      // worker down) must not spin this loop.
      await new Promise((r) => setTimeout(r, 50));
      continue;
    }
    const te = now();
    if (res.status !== 200 || !r.validate(res.body, res.headers)) {
      win(ts).invalid++;
      if (errorSamples.length < 10) errorSamples.push({ atMs: Math.round(ts - t0), status: res.status, body: res.body.slice(0, 120) });
      continue;
    }
    firstOkMs ??= te - t0;
    const w = win(ts);
    w.ok++;
    const wp = res.headers['x-worker-pid'];
    (w.pids ??= {})[wp] = (w.pids[wp] || 0) + 1;
    (w.lat ??= {})[wp] = (w.lat[wp] || 0) + (te - ts);
    w.hist.add(te - ts);
    total.add(te - ts);
    if (ts - t0 > 10000) {
      const pid = res.headers['x-worker-pid'];
      slow.all[pid] = (slow.all[pid] || 0) + 1;
      if (te - ts > 60) {
        slow.byPath[r.path] = (slow.byPath[r.path] || 0) + 1;
        slow.byPid[pid] = (slow.byPid[pid] || 0) + 1;
      }
    }
  }
}

Promise.all(Array.from({ length: conc }, (_, i) => loop(i))).then(() => {
  agent.destroy();
  process.stdout.write(JSON.stringify({
    firstOkMs,
    total: total.toJSON(),
    windows: windows.map((w) => w && { ok: w.ok, errors: w.errors, invalid: w.invalid, pids: w.pids, lat: w.lat, hist: w.hist.toJSON() }),
    errorSamples,
    slow,
  }));
});
