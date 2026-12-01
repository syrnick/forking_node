'use strict';
// One load-generator process, started by drive.js when --loadgens > 1.
//
//   node loadproc.js <json options> <out file>
//
// Options: { app, port, concurrency, durationMs, keepAlive, collect }. Writes the
// loadgen report, with raw latencies and collected values, to <out file>.

const fs = require('fs');
const path = require('path');
const loadgen = require('./loadgen');

(async () => {
  const o = JSON.parse(process.argv[2]);
  const { routes } = await require(path.join(o.app, 'app.js')).load({ routesOnly: true });
  const r = await loadgen.run({
    port: o.port, routes, concurrency: o.concurrency, durationMs: o.durationMs,
    keepAlive: o.keepAlive, keepLatencies: true, keepCollected: o.collect !== false, collect: o.collect !== false,
  });
  fs.writeFileSync(process.argv[3], JSON.stringify(r));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
