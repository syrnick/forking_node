'use strict';
// A0 baseline app: a plain http.Server, no dependencies.

const http = require('http');
const crypto = require('crypto');

function sumPrimesBelow(n) {
  const sieve = new Uint8Array(n);
  let sum = 0;
  for (let i = 2; i < n; i++) {
    if (sieve[i]) continue;
    sum += i;
    for (let j = i * i; j < n; j += i) sieve[j] = 1;
  }
  return sum;
}

const routes = [
  { path: '/', validate: (body, headers) => body === headers['x-worker-pid'] },
  { path: '/id', collect: true, validate: (body) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body) },
  { path: '/work', validate: (body) => body === '5736396' },
];

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes };
  const server = http.createServer((req, res) => {
    if (req.url === '/') res.end(String(process.pid));
    else if (req.url === '/id') res.end(crypto.randomUUID());
    else if (req.url === '/work') res.end(String(sumPrimesBelow(10000)));
    else {
      res.statusCode = 404;
      res.end();
    }
  });
  return { server, routes };
};
