'use strict';
// Mock upstream service for the demo's data warm-up.
//
//   node upstream.js [port]   env: UPSTREAM_LATENCY_MS (40), UPSTREAM_CAP (64),
//                                  UPSTREAM_BYTES (2048)
//
// GET /item/<k> answers after the fixed latency with a deterministic JSON
// item. At most UPSTREAM_CAP requests are served at once; the rest wait in
// line, like a backend with a fixed pool. GET /stats returns counters,
// POST /reset clears them.

const http = require('http');
const LAT = Number(process.env.UPSTREAM_LATENCY_MS || 40);
const CAP = Number(process.env.UPSTREAM_CAP || 64);
const BYTES = Number(process.env.UPSTREAM_BYTES || 2048);

const item = (k) => {
  let h = 2166136261;
  for (const c of k) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return { k, v: h % 1000003, s: `${k}:${'x'.repeat(Math.max(0, BYTES - 64))}` };
};

let active = 0;
let maxActive = 0;
let maxQueued = 0;
let served = 0;
const queue = [];
const stats = () => ({ served, active, queued: queue.length, maxActive, maxQueued, latencyMs: LAT, cap: CAP });

function start(fn) {
  active++;
  maxActive = Math.max(maxActive, active);
  setTimeout(() => {
    fn();
    served++;
    active--;
    if (queue.length) start(queue.shift());
  }, LAT);
}

http.createServer((req, res) => {
  if (req.url === '/stats') return res.end(JSON.stringify(stats()));
  if (req.url === '/reset') {
    served = maxActive = maxQueued = 0;
    return res.end('{}');
  }
  const m = /^\/item\/(.+)$/.exec(req.url);
  if (!m) {
    res.statusCode = 404;
    return res.end();
  }
  const body = JSON.stringify(item(decodeURIComponent(m[1])));
  const send = () => {
    res.setHeader('content-type', 'application/json');
    res.end(body);
  };
  if (active < CAP) start(send);
  else {
    queue.push(send);
    maxQueued = Math.max(maxQueued, queue.length);
  }
}).listen(Number(process.argv[2] || 7070), '0.0.0.0', function () {
  process.stdout.write(`${JSON.stringify({ event: 'upstream-ready', port: this.address().port, latencyMs: LAT, cap: CAP })}\n`);
});
