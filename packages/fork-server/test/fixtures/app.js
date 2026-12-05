'use strict';
// Test app: every response carries x-worker-pid.
//   /           the worker's pid
//   /slow?ms=N  answers after N ms
//   /spin?ms=N  keeps the event loop busy for N ms, then answers
//   /hang       blocks the event loop forever
//   /alloc?mb=N keeps N MB alive (for memory recycling)
//   /throw      answers, then throws an uncaught exception
//   /taint      answers and calls taint() (/taint?pid=N: only in worker N)
// FIXTURE_CRASH=1 makes afterFork throw (crash-loop test).
// FIXTURE_WARM_MS=N returns a warm() that takes N ms; responses carry
// x-warm: 1 from workers forked after it (FIXTURE_WARM_FAIL=1: it throws).

const http = require('http');

exports.load = async () => {
  const kept = [];
  let warm = false;
  const server = http.createServer((req, res) => {
    res.setHeader('x-worker-pid', String(process.pid));
    res.setHeader('x-warm', warm ? '1' : '0');
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/slow') {
      setTimeout(() => res.end(String(process.pid)), Number(url.searchParams.get('ms')));
    } else if (url.pathname === '/spin') {
      const end = performance.now() + Number(url.searchParams.get('ms'));
      while (performance.now() < end);
      res.end(String(process.pid));
    } else if (url.pathname === '/hang') {
      for (;;);
    } else if (url.pathname === '/throw') {
      res.end(String(process.pid));
      setImmediate(() => {
        throw new Error('fixture uncaught');
      });
    } else if (url.pathname === '/taint') {
      res.end(String(process.pid));
      // ?pid=N: only that worker taints itself.
      const only = url.searchParams.get('pid');
      if (!only || Number(only) === process.pid) require('../..').taint('fixture taint');
    } else if (url.pathname === '/alloc') {
      const b = Buffer.alloc(Number(url.searchParams.get('mb')) * 2 ** 20, 1);
      kept.push(b);
      res.end(String(process.pid));
    } else {
      res.end(String(process.pid));
    }
  });
  const warmMs = process.env.FIXTURE_WARM_MS;
  return {
    server,
    warm: warmMs && (async () => {
      await new Promise((r) => setTimeout(r, Number(warmMs)));
      if (process.env.FIXTURE_WARM_FAIL === '1') throw new Error('warm failed');
      warm = true;
    }),
    afterFork: async () => {
      if (process.env.FIXTURE_CRASH === '1') throw new Error('crash in afterFork');
    },
  };
};
