'use strict';
// Validating HTTP load generator. Runs on stock Node.
//
// run({ port, routes, concurrency, durationMs, onTick? }) resolves to a
// report: requests/s, latency percentiles, errors, invalid responses (with
// samples), requests per x-worker-pid, and duplicate values on routes
// marked { collect: true }. keepAlive: false opens a new connection per
// request. keepLatencies / keepCollected add the raw latencies and collected
// values, so reports from several load processes can be merged.

const http = require('http');

// Latency histogram: 10 µs buckets up to 1 s, exact values above. Constant
// memory, so a run can last hours; mergeable across load processes.
const BUCKET_MS = 0.01;
const NBUCKETS = 100000;
class Hist {
  constructor() {
    this.b = new Uint32Array(NBUCKETS);
    this.over = [];
    this.n = 0;
  }
  add(ms) {
    this.n++;
    const i = Math.floor(ms / BUCKET_MS);
    if (i < NBUCKETS) this.b[i]++;
    else this.over.push(ms);
  }
  // Sparse form for JSON: [[bucket, count], ...] and the values over 1 s.
  toJSON() {
    const sparse = [];
    for (let i = 0; i < NBUCKETS; i++) if (this.b[i]) sparse.push([i, this.b[i]]);
    return { sparse, over: this.over, n: this.n };
  }
  static from(j) {
    const h = new Hist();
    for (const [i, c] of j.sparse) h.b[i] += c;
    h.over.push(...j.over);
    h.n = j.n;
    return h;
  }
  merge(o) {
    for (let i = 0; i < NBUCKETS; i++) this.b[i] += o.b[i];
    for (const v of o.over) this.over.push(v);
    this.n += o.n;
  }
  // Upper edge of the bucket holding the p-th percentile.
  pct(p) {
    if (this.n === 0) return null;
    const rank = Math.min(this.n - 1, Math.floor((p / 100) * this.n));
    let seen = 0;
    for (let i = 0; i < NBUCKETS; i++) {
      seen += this.b[i];
      if (seen > rank) return (i + 1) * BUCKET_MS;
    }
    const over = [...this.over].sort((a, b) => a - b);
    return over[rank - seen] ?? over.at(-1);
  }
  max() {
    if (this.over.length) return Math.max(...this.over);
    for (let i = NBUCKETS - 1; i >= 0; i--) if (this.b[i]) return (i + 1) * BUCKET_MS;
    return null;
  }
  summary() {
    const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
    return { p50: r2(this.pct(50)), p90: r2(this.pct(90)), p99: r2(this.pct(99)), p999: r2(this.pct(99.9)), max: r2(this.max()) };
  }
}

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function request(agent, port, path) {
  return new Promise((resolve, reject) => {
    // Without keep-alive: no agent and Connection: close, so every request
    // is a new connection (an agent reuses sockets for queued requests).
    const opts = agent ? { host: '127.0.0.1', port, path, agent } :
      { host: '127.0.0.1', port, path, agent: false, headers: { connection: 'close' } };
    const req = http.get(opts, (res) => {
      // res.socket is cleared once the response ends.
      const socket = res.socket;
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, socket }));
      res.on('error', reject);
    });
    req.setTimeout(10000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
  });
}

async function run({ port, routes, concurrency = 32, durationMs = 30000, onTick,
  keepAlive = true, keepLatencies = false, keepCollected = false, collect = true }) {
  const agent = keepAlive ? new http.Agent({ keepAlive: true, maxSockets: concurrency }) : null;
  const hist = new Hist();
  const perWorker = {};
  // Connections each worker accepted (each socket counted once).
  const connsPerWorker = {};
  const seenSockets = new WeakSet();
  const invalid = [];
  const errors = [];
  const collected = new Map();  // path -> Set
  const duplicates = {};
  let ok = 0;
  let invalidCount = 0;
  const t0 = performance.now();
  const cpu0 = process.cpuUsage();
  const end = t0 + durationMs;
  // Each loop starts at a different route, so several load processes don't
  // move through the list in step.
  let seq = Math.floor(Math.random() * routes.length);
  let lastTick = 0;

  async function loop() {
    while (performance.now() < end) {
      const route = routes[seq++ % routes.length];
      const ts = performance.now();
      let r;
      try {
        r = await request(agent, port, route.path);
      } catch (e) {
        errors.push({ atMs: Math.round(ts - t0), path: route.path, error: e.code || e.message });
        continue;
      }
      hist.add(performance.now() - ts);
      const pid = r.headers['x-worker-pid'] || 'none';
      perWorker[pid] = (perWorker[pid] || 0) + 1;
      if (r.socket && !seenSockets.has(r.socket)) {
        seenSockets.add(r.socket);
        connsPerWorker[pid] = (connsPerWorker[pid] || 0) + 1;
      }
      let valid = r.status === 200;
      try {
        valid = valid && route.validate(r.body, r.headers);
      } catch {
        valid = false;
      }
      if (!valid) {
        if (invalid.length < 20) invalid.push({ path: route.path, status: r.status, pid, body: r.body.slice(0, 200) });
        invalidCount++;
        continue;
      }
      ok++;
      if (collect && route.collect) {
        if (!collected.has(route.path)) collected.set(route.path, new Set());
        const set = collected.get(route.path);
        if (set.has(r.body)) duplicates[route.path] = (duplicates[route.path] || 0) + 1;
        else set.add(r.body);
      }
      const now = performance.now();
      if (onTick && now - lastTick > 100) {
        lastTick = now;
        onTick(now - t0);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, loop));
  agent?.destroy();
  const seconds = (performance.now() - t0) / 1000;
  const cpu = process.cpuUsage(cpu0);
  // Load-generator CPU use in cores: near 1 means this process is the limit.
  const clientCores = Math.round(((cpu.user + cpu.system) / 1e6 / seconds) * 100) / 100;
  const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
  return {
    concurrency,
    seconds: r2(seconds),
    requests: ok + invalidCount,
    ok,
    rps: Math.round(ok / seconds),
    latencyMs: hist.summary(),
    errors: errors.length,
    errorSamples: errors.slice(0, 20),
    invalid: invalidCount,
    invalidSamples: invalid,
    perWorker,
    connsPerWorker,
    clientCores,
    collected: Object.fromEntries([...collected].map(([p, s]) => [p, s.size])),
    duplicates,
    ...(keepLatencies ? { latencyHist: hist.toJSON() } : {}),
    ...(keepCollected ? { collectedValues: Object.fromEntries([...collected].map(([p, s]) => [p, [...s]])) } : {}),
  };
}

module.exports = { run, request, Hist };
