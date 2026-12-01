'use strict';
// Upstream client used by the warm-up and by on-demand fetches. Each process
// keeps at most DEMO_DATA_CONC requests in flight (its connection pool), the
// usual limit an app puts on one backend.

const http = require('http');

const HOST = process.env.UPSTREAM_HOST || '127.0.0.1';
const PORT = Number(process.env.UPSTREAM_PORT || 7070);
const CONC = Number(process.env.DEMO_DATA_CONC || 4);

function makeClient(conc = CONC) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: conc });
  const get = (k) => new Promise((resolve, reject) => {
    http.get({ host: HOST, port: PORT, path: `/item/${encodeURIComponent(k)}`, agent }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => (res.statusCode === 200 ? resolve(JSON.parse(b)) : reject(new Error(`upstream ${res.statusCode}`))));
    }).on('error', reject);
  });
  // Fetches every key with CONC requests in flight; onItem gets each result.
  async function fetchAll(keys, onItem) {
    let i = 0;
    await Promise.all(Array.from({ length: conc }, async () => {
      while (i < keys.length) {
        const k = keys[i++];
        onItem(await get(k));
      }
    }));
  }
  // Closes every pooled connection: nothing may be left open at a fork.
  const close = () => agent.destroy();
  return { get, fetchAll, close };
}

module.exports = { makeClient };
