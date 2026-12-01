'use strict';
// Boot-time breakdown for the compile-cache experiment. Prints JSON:
//   node boot-time.js big    -> time to require the 2,000-module app
//   node boot-time.js next   -> Next.js load() + prepare, then first request per route
// Run with NODE_COMPILE_CACHE=<dir> to use (and fill) Node's compile cache.
const path = require('path');
const http = require('http');
const t0 = performance.now();
const cpu0 = process.cpuUsage();
const ms = (t) => Math.round((performance.now() - t) * 10) / 10;
const cpuMs = () => { const c = process.cpuUsage(cpu0); return Math.round((c.user + c.system) / 100) / 10; };
const out = { what: process.argv[2], cache: !!process.env.NODE_COMPILE_CACHE };
(async () => {
  if (process.argv[2] === 'big') {
    require(path.join(__dirname, '../../spike/app-big/index.js'));
    out.loadMs = ms(t0);
    out.loadCpuMs = cpuMs();
  } else {
    const app = await require(path.join(__dirname, '../next/app.js')).load();
    out.loadMs = ms(t0);
    out.modulesAfterLoad = Object.keys(require.cache).length;
    if (app.connect) await app.connect();
    await new Promise((r) => app.server.listen(0, r));
    const port = app.server.address().port;
    out.firstRequestMs = {};
    for (const p of ['/ssr', '/api/db/1', '/api/id/uuid']) {
      const t = performance.now();
      await new Promise((res, rej) => http.get({ port, path: p }, (r) => { r.resume(); r.on('end', res); }).on('error', rej));
      out.firstRequestMs[p] = ms(t);
    }
    out.modulesAfterRequests = Object.keys(require.cache).length;
    out.totalMs = ms(t0);
    out.totalCpuMs = cpuMs();
  }
  if (require('module').flushCompileCache) require('module').flushCompileCache();
  console.log(JSON.stringify(out));
  process.exit(0);
})();
