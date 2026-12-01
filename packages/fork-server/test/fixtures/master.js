'use strict';
// Runs a fork-server master with the options in argv[2] (JSON) and the test
// app, printing every manager event as a JSON line on stdout.
const path = require('path');
const { Manager } = require('../..');

const opts = JSON.parse(process.argv[2] || '{}');
const m = new Manager({ ...opts, load: () => require(path.join(__dirname, 'app.js')).load() });
for (const ev of ['ready', 'fork', 'worker-ready', 'worker-error', 'exit', 'restart-start', 'restart-done',
  'recycle', 'hung', 'backoff', 'stop', 'warning', 'failure', 'master-stall', 'warm-start', 'warm-done', 'taint', 'balance']) {
  m.on(ev, (e) => process.stdout.write(`${JSON.stringify(e)}\n`));
}
m.start().catch((e) => {
  process.stdout.write(`${JSON.stringify({ event: 'fatal', error: String(e?.stack || e) })}\n`);
  process.exit(1);
});
