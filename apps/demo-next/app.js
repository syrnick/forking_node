'use strict';
// Demo: a synthetic Next.js 16 custom server with a known warm-up (see
// DEMO_SCOPE.md). Run `npm run build` first (generates the pages, then
// `next build`).
//
// DEMO_WARMUP selects what load() does before the server is handed over:
//   lazy      prepare(), then every data key fetched serially from upstream.
//             Route bundles load, and the JIT warms, on live traffic.
//   preload   lazy + every route bundle required + a replay of every route
//             through the handler on a private port (option #5).
//   parallel  option #4 + #6: forks DEMO_DATA_CHILDREN children first, each
//             fetching a slice of the keys and sending the items back over
//             its channel, while this process does prepare(), the bundle
//             preload and the replay.
//   roll      option #7 with #4: forks the data children, does prepare()
//             and returns at once, so cold workers serve (loading routes and
//             fetching data on demand). load() also returns warm(), which the
//             manager runs in the master after the workers listen: the bundle
//             preload, the children's data and the replay. The manager then
//             rolls the workers onto forks of the warm master.
// The data lands in globalThis.__demo.cache, which forked workers inherit.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { createRequire } = require('module');
const { makeClient } = require('./lib/client');

const req = createRequire(__filename);
const env = (k, d) => process.env[k] ?? d;
const { routes, routePath, PAGES, KEYS_PER_PAGE } = require('./app-routes');
const REPLAY_ROUNDS = Number(env('DEMO_REPLAY_ROUNDS', 25));
// Crash injection: once armed in a serving worker, each request crashes the
// worker mid-request with probability 1/DEMO_CRASH_EVERY. 0 (default) never
// crashes. The master's warm-up replay never crashes: only workers arm it.
// The crash is process.abort() (a native crash: a heap OOM abort, an addon
// segfault): Next logs and swallows uncaught JS exceptions
// (node-environment-extensions/process-error-handlers.js), so a throw
// wouldn't end the process.
// DEMO_CRASH_KIND=throw raises an uncaught exception instead: Next logs it
// and the process goes on; under the fork-server manager it also taints the
// worker (replaced, then drained).
const CRASH_EVERY = Number(env('DEMO_CRASH_EVERY', 0));
const CRASH_KIND = env('DEMO_CRASH_KIND', 'abort');
let crashArmed = false;
// Upstream requests in flight per worker for keys the warm-up didn't fetch.
const ONDEMAND_CONC = Number(env('DEMO_ONDEMAND_CONC', 16));
const ms = (t) => Math.round((performance.now() - t) * 10) / 10;

const keysFor = (p) => Array.from({ length: KEYS_PER_PAGE }, (_, i) => `k${p * KEYS_PER_PAGE + i}`);
const allKeys = () => Array.from({ length: PAGES }, (_, p) => keysFor(p)).flat();

// ---- data children (parallel) ----

function forkWithRetry(fork, opts) {
  for (let i = 0; ; i++) {
    try {
      return fork(opts);
    } catch (e) {
      if (!['EBUSY', 'ETIMEDOUT'].includes(e.code) || i > 200) throw e;
    }
  }
}

// Forks n children that fetch keys[i::n] each, before anything heavy is
// loaded here. Returns a promise of { items, ms } in this process; the
// children never return.
function forkDataChildren(n, keys) {
  const { fork } = require('node:fork');
  const t0 = performance.now();
  const kids = [];
  for (let i = 0; i < n; i++) {
    const c = forkWithRetry(fork, { channel: true, gc: false });
    if (c === 0) {
      const client = makeClient();
      let out = '';
      client.fetchAll(keys.filter((_, j) => j % n === i), (it) => (out += `${JSON.stringify(it)}\n`))
        .then(() => {
          client.close();
          // parentChannel is set in the child only, so read it after the fork.
          require('node:fork').parentChannel.end(out, () => process.exit(0));
        }, (e) => {
          process.stderr.write(`data child ${i}: ${e.stack}\n`);
          process.exit(1);
        });
      return { child: true };
    }
    kids.push(c);
  }
  const done = Promise.all(kids.map((c) => new Promise((resolve, reject) => {
    const items = [];
    let buf = '';
    c.channel.setEncoding('utf8');
    c.channel.on('data', (d) => {
      buf += d;
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        items.push(JSON.parse(buf.slice(0, k)));
        buf = buf.slice(k + 1);
      }
    });
    c.on('exit', (code) => (code === 0 ? resolve(items) : reject(new Error(`data child ${c.pid} exited ${code}`))));
  }))).then((lists) => ({ items: lists.flat(), ms: ms(t0) }));
  return { done };
}

// ---- warm-up steps ----

async function fetchSerial(cache) {
  const client = makeClient();
  await client.fetchAll(allKeys(), (it) => cache.set(it.k, it));
  client.close();
}

// Next's own entry preload (what preloadEntriesOnStart runs in the
// background), awaited: every page's bundle is loaded and evaluated.
async function preloadBundles(nextApp) {
  const server = await nextApp.server.getServer();
  await server.unstable_preloadEntries();
}

// Every route, REPLAY_ROUNDS times, through the real handler on a private
// port that is closed again (with every connection) before load() returns.
async function replay(server) {
  // exclusive: under cluster, a plain listen(0) in each worker would share one
  // port through the primary and spread the replay across workers.
  await new Promise((r) => server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, r));
  const { port } = server.address();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  let bad = 0;
  const one = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, agent }, (res) => {
      res.resume();
      res.on('end', () => {
        if (res.statusCode !== 200) bad++;
        resolve();
      });
    }).on('error', reject);
  });
  for (let r = 0; r < REPLAY_ROUNDS; r++) {
    let i = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (i < PAGES) await one(routePath(i++));
    }));
  }
  agent.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  if (bad) throw new Error(`replay: ${bad} non-200 responses`);
}

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes };
  const mode = env('DEMO_WARMUP', 'lazy');
  if (!['lazy', 'preload', 'parallel', 'roll'].includes(mode)) throw new Error(`bad DEMO_WARMUP ${mode}`);
  const t0 = performance.now();
  const tl = { mode, pages: PAGES, keys: PAGES * KEYS_PER_PAGE, nextPreloadOnStart: process.env.DEMO_NEXT_PRELOAD === '1' };
  const cache = new Map();
  let onDemand = null;
  globalThis.__demo = {
    cache,
    keysFor,
    // Only used for keys the warm-up didn't fetch.
    // Concurrent requests for the same key share one upstream request.
    fetchKey: (k) => {
      let p = inflight.get(k);
      if (!p) {
        onDemand ??= makeClient(ONDEMAND_CONC);
        p = onDemand.get(k).then((it) => {
          cache.set(k, it);
          inflight.delete(k);
          return it;
        }, (e) => {
          inflight.delete(k);
          throw e;
        });
        inflight.set(k, p);
      }
      return p;
    },
  };
  const inflight = new Map();

  let data = null;
  if (mode === 'parallel' || mode === 'roll') {
    const n = Number(env('DEMO_DATA_CHILDREN', 8));
    data = forkDataChildren(n, allKeys());
    if (data.child) return new Promise(() => {}); // a data child: never returns
    tl.dataChildren = n;
  }

  let t = performance.now();
  const next = req('next');
  const nextApp = next({ dev: false, dir: __dirname, quiet: true });
  await nextApp.prepare();
  const handle = nextApp.getRequestHandler();
  const server = http.createServer((q, s) => {
    if (crashArmed && Math.random() * CRASH_EVERY < 1) {
      // While this request (and the worker's other in-flight requests) are
      // being served.
      setImmediate(() => {
        if (CRASH_KIND === 'throw') throw new Error(`injected uncaught exception in ${process.pid}`);
        process.stderr.write(`injected crash in ${process.pid}\n`);
        process.abort();
      });
    }
    handle(q, s);
  });
  // DEMO_MAX_REQ_PER_SOCKET=N closes each keep-alive connection after N
  // requests, so clients reconnect and connections rebalance across workers
  // (after a crash, a replacement otherwise gets no connections).
  if (env('DEMO_MAX_REQ_PER_SOCKET')) server.maxRequestsPerSocket = Number(env('DEMO_MAX_REQ_PER_SOCKET'));
  tl.prepareMs = ms(t);

  const warm = async () => {
    const tw = performance.now();
    t = performance.now();
    await preloadBundles(nextApp);
    tl.preloadMs = ms(t);
    // The replay needs the data: in parallel mode, wait for it first.
    if (data) {
      t = performance.now();
      const { items, ms: childMs } = await data.done;
      for (const it of items) cache.set(it.k, it);
      tl.dataWaitMs = ms(t);
      tl.dataMs = childMs;
    }
    t = performance.now();
    await replay(server);
    tl.replayMs = ms(t);
    if (cache.size !== tl.keys) throw new Error(`warm-up fetched ${cache.size} of ${tl.keys} keys`);
    // Option #3 (codecache.js): what the code cache did, and saving it.
    const cc = globalThis.__codeCache;
    if (cc) {
      tl.codeCache = { ...cc.stats, compileMs: Math.round(cc.stats.compileMs) };
      if (process.env.DEMO_CODE_CACHE_SAVE === '1') tl.codeCacheSaved = cc.save();
    }
    if (mode === 'roll') tl.warmMs = ms(tw);
    // Nothing the replay opened may reach the warm workers.
    onDemand?.close();
    onDemand = null;
  };
  const afterFork = async () => {
    onDemand = null;
    crashArmed = CRASH_EVERY > 0;
  };
  if (mode === 'roll') {
    tl.totalMs = ms(t0);
    return { server, routes, timeline: tl, afterFork, warm };
  }

  if (mode !== 'parallel') {
    t = performance.now();
    await fetchSerial(cache);
    tl.dataMs = ms(t);
  }
  if (mode !== 'lazy') await warm();
  if (cache.size !== tl.keys) throw new Error(`warm-up fetched ${cache.size} of ${tl.keys} keys`);
  tl.totalMs = ms(t0);
  tl.crashEvery = CRASH_EVERY;
  // Under cluster each worker runs load() itself and has no afterFork.
  if (require('cluster').isWorker) crashArmed = CRASH_EVERY > 0;
  // Nothing is open after load(): the upstream pools and the replay
  // connections are closed. Workers fetch on demand only for missing keys.
  return { server, routes, timeline: tl, afterFork };
};
