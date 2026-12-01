'use strict';
// Runs an application-track app under the fork-server manager (M3).
//
//   node --experimental-fork serve.js <appDir> --workers N --port P
//     [--accept shared|reuseport] [--recycle-requests N] [--drain-grace MS]
//
// Prints JSON lines like run.js: {"event":"ready",...} with each worker's
// pid and forkToListeningMs, every manager event as it happens, and
// {"event":"exit",...} after SIGTERM once every worker has drained.

const path = require('path');
const { Manager } = require('../../packages/fork-server');

const argv = process.argv.slice(2);
const appDir = path.resolve(argv[0]);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? def : argv[i + 1];
};
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

const m = new Manager({
  // The A1 apps connect at boot as they normally would (run.js fork-hooks
  // does the same); their beforeFork closes it again in the master.
  load: async () => {
    const app = await require(path.join(appDir, 'app.js')).load();
    if (app.timeline) emit({ event: 'app-timeline', pid: process.pid, ...app.timeline });
    // A warm() (serve cold, then roll) adds to the timeline: print it again.
    if (app.warm && app.timeline) {
      const warm = app.warm;
      app.warm = async () => {
        await warm();
        emit({ event: 'app-timeline', pid: process.pid, ...app.timeline });
      };
    }
    if (app.connect && app.masterConnect !== false) await app.connect();
    else if (app.masterConnect === false) delete app.beforeFork;
    // The load generator checks x-worker-pid (as with run.js).
    app.server.prependListener('request', (req, res) => res.setHeader('x-worker-pid', String(process.pid)));
    return app;
  },
  workers: Number(opt('workers', 4)),
  port: Number(opt('port', 0)),
  accept: opt('accept', 'shared'),
  drainGraceMs: Number(opt('drain-grace', 5000)),
  recycle: { requests: Number(opt('recycle-requests', 0)) },
  // Connection handoff and balancing (fork-server README).
  handoff: argv.includes('--handoff'),
  balance: {
    intervalMs: Number(opt('balance-ms', 0)),
    mode: opt('balance-mode', 'move'),
    slack: Number(opt('balance-slack', 1)),
  },
  // The manager owns SIGTERM/SIGINT (stop) and SIGUSR2 (phased restart) and
  // removes its handlers in every worker; handlers added here would be
  // inherited by the workers.
  signals: true,
});

const counts = {};
for (const ev of ['fork', 'worker-ready', 'worker-error', 'exit', 'restart-start', 'restart-done',
  'recycle', 'hung', 'backoff', 'warning', 'failure', 'slow-heartbeat', 'master-stall', 'warm-start', 'warm-done', 'taint', 'balance']) {
  m.on(ev, (e) => {
    counts[ev] = (counts[ev] || 0) + 1;
    emit({ ...e, event: `m:${ev}` });
  });
}
m.on('ready', (e) => emit({
  ...e, event: 'ready', mode: 'manager',
  workers: e.workers.map((w) => ({ pid: w.pid, slot: w.slot, forkCallMs: w.forkMs, forkToListeningMs: w.readyMs })),
}));

// Emitted once every worker has drained, just before the master exits.
m.on('stop', (e) => emit({ event: 'exit', mode: 'manager', counts, handoffs: e.handoffs }));

m.start().catch((e) => {
  emit({ event: 'error', mode: 'manager', error: String(e?.stack || e) });
  process.exit(1);
});
