'use strict';
// Application-track server runner.
//
//   cluster:     node run.js <appDir> --mode cluster --workers N --port P
//   fork modes:  node --experimental-fork run.js <appDir> --mode fork-naive|fork-hooks
//                  [--accept shared|reuseport] ...
//
// --accept shared (default): the master binds one socket with listen() from
// node:fork and every worker accepts on it. --accept reuseport: the master
// binds nothing; each worker binds its own socket on the port with
// SO_REUSEPORT after the fork and the kernel spreads connections.
//
// Prints JSON lines on stdout: {"event":"ready",...} once every worker
// listens, then {"event":"exit",...} when it stops (SIGTERM). Every
// response carries x-worker-pid.
//
// The app module (<appDir>/app.js) exports load(), which returns
//   { server, routes, connect?, beforeFork?, afterFork? }
// where server is a non-listening http.Server.

const path = require('path');

const argv = process.argv.slice(2);
const appDir = path.resolve(argv[0]);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? def : argv[i + 1];
};
const mode = opt('mode', 'fork-hooks');
const workers = Number(opt('workers', 4));
const port = Number(opt('port', 0));
const accept = opt('accept', 'shared');
if (accept !== 'shared' && accept !== 'reuseport') throw new Error(`bad --accept ${accept}`);
if (accept === 'reuseport' && port === 0) throw new Error('--accept reuseport needs --port');
const t0 = performance.now();
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const ms = (t) => Math.round((performance.now() - t) * 100) / 100;

// IDs each worker generated right after start, by library: duplicates
// across workers are reported in the exit event.
const samples = [];
function idDuplicates() {
  const out = {};
  const seen = new Map();
  for (const s of samples) {
    for (const [kind, list] of Object.entries(s)) {
      if (!seen.has(kind)) seen.set(kind, new Set());
      for (const id of list) {
        if (seen.get(kind).has(id)) out[kind] = (out[kind] || 0) + 1;
        else seen.get(kind).add(id);
      }
    }
  }
  return out;
}

function tagResponses(server) {
  server.prependListener('request', (req, res) => res.setHeader('x-worker-pid', String(process.pid)));
}

// ---- cluster (stock Node) ----

async function runCluster() {
  const cluster = require('cluster');
  if (cluster.isPrimary) {
    const info = new Map();
    let ready = 0;
    let stopping = false;
    // A worker that exits unexpectedly is replaced at once, as a process
    // manager (PM2 cluster mode, or a primary with an 'exit' handler) would.
    // The replacement runs the app's whole load() again.
    const spawn = (respawn) => {
      const tf = performance.now();
      const w = cluster.fork();
      info.set(w.id, { pid: w.process.pid, forkToListeningMs: null });
      if (respawn) emit({ event: 'c:fork', pid: w.process.pid, reason: 'respawn' });
      w.on('listening', (address) => {
        // Only the app's port: an app may listen elsewhere first (the demo's
        // warm-up replay listens on a private port in each worker).
        if (port && address.port !== port) return;
        info.get(w.id).forkToListeningMs = ms(tf);
        if (respawn) emit({ event: 'c:worker-ready', pid: w.process.pid, readyMs: ms(tf) });
        else if (++ready === workers) {
          emit({ event: 'ready', mode, port, bootMs: ms(t0), workers: [...info.values()] });
        }
      });
      w.on('exit', (code, signal) => {
        Object.assign(info.get(w.id), { exitCode: code, signal });
        if (stopping) return;
        emit({ event: 'c:exit', pid: w.process.pid, code, signal });
        spawn(true);
      });
      w.on('message', (m) => { if (m && m.ids) samples.push(m.ids); });
    };
    for (let i = 0; i < workers; i++) spawn(false);
    process.on('SIGTERM', () => {
      stopping = true;
      for (const w of Object.values(cluster.workers)) w.process.kill('SIGTERM');
      const done = () => {
        if (Object.keys(cluster.workers).length === 0) {
          emit({ event: 'exit', mode, workers: [...info.values()], idSamples: samples.length, idDuplicates: idDuplicates() });
        }
        else setTimeout(done, 20);
      };
      done();
    });
    return;
  }
  const app = await require(path.join(appDir, 'app.js')).load();
  if (app.timeline) emit({ event: 'app-timeline', pid: process.pid, ...app.timeline });
  if (app.connect) await app.connect();
  if (app.sampleIds) process.send({ ids: app.sampleIds() });
  tagResponses(app.server);
  app.server.listen(port);
  process.on('SIGTERM', () => app.server.close(() => process.exit(0)));
}

// ---- fork modes (patched Node, --experimental-fork) ----

async function runFork() {
  const { fork, listen } = require('node:fork');
  const tl = performance.now();
  const app = await require(path.join(appDir, 'app.js')).load();
  const loadMs = ms(tl);
  // Both modes connect at boot as the app normally would. fork-hooks then
  // closes what must not be shared; fork-naive carries it into the workers.
  // An app can opt out of connecting in the master in fork-hooks
  // (masterConnect: false) when connecting starts threads that disconnecting
  // doesn't stop.
  const masterConnects = mode === 'fork-naive' || app.masterConnect !== false;
  if (app.connect && masterConnects) await app.connect();
  if (mode === 'fork-hooks' && app.beforeFork && masterConnects) await app.beforeFork();
  tagResponses(app.server);
  const sock = accept === 'shared' ? listen({ port }) : { fd: null, port };

  const kids = [];
  for (let i = 0; i < workers; i++) {
    const tf = performance.now();
    let child;
    for (let attempt = 0; ; attempt++) {
      try {
        child = fork({ channel: true });
        break;
      } catch (e) {
        // Pending thread pool work or a background task: let the loop run.
        if ((e.code !== 'EBUSY' && e.code !== 'ETIMEDOUT') || attempt > 100) throw e;
        await new Promise((r) => setImmediate(r));
      }
    }
    if (child === 0) return worker(app, sock.fd);
    const rec = { pid: child.pid, forkCallMs: ms(tf), forkToListeningMs: null };
    kids.push({ child, rec, tf });
  }

  let ready = 0;
  for (const { child, rec, tf } of kids) {
    child.channel.setEncoding('utf8');
    let buf = '';
    child.channel.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.ids) samples.push(msg.ids);
        if (msg.listening && rec.forkToListeningMs === null) {
          rec.forkToListeningMs = ms(tf);
          if (++ready === workers) {
            emit({ event: 'ready', mode, accept, port: sock.port, bootMs: ms(t0), loadMs, workers: kids.map((k) => k.rec) });
          }
        }
      }
    });
    child.channel.on('error', () => {});
    child.on('exit', (code, signal) => Object.assign(rec, { exitCode: code, signal }));
  }
  process.on('SIGTERM', async () => {
    const exits = kids.filter((k) => k.rec.exitCode === undefined)
      .map((k) => new Promise((r) => k.child.once('exit', r)));
    for (const k of kids) k.child.kill('SIGTERM');
    await Promise.all(exits);
    emit({
      event: 'exit', mode, workers: kids.map((k) => k.rec),
      idSamples: samples.length, idDuplicates: idDuplicates(),
      // A load-time interval keeps firing in the master too.
      masterTimerFirings: app.timerCount ? app.timerCount() : null,
    });
    process.exit(0);
  });
}

async function worker(app, fd) {
  const { parentChannel } = require('node:fork');
  // The IDs the worker would hand out first: right after the fork in
  // fork-naive, after the app's afterFork fixes in fork-hooks.
  const sample = () => app.sampleIds && parentChannel.write(`${JSON.stringify({ ids: app.sampleIds() })}\n`);
  if (mode === 'fork-hooks' && app.afterFork) await app.afterFork();
  sample();
  const where = fd === null ? { port, host: '0.0.0.0', reusePort: true } : { fd };
  app.server.listen(where, () => parentChannel.write(`${JSON.stringify({ listening: true })}\n`));
  process.on('SIGTERM', () => app.server.close(() => process.exit(0)));
  // The channel must not keep a draining worker alive.
  parentChannel.unref();
}

(mode === 'cluster' ? runCluster() : runFork()).catch((e) => {
  emit({ event: 'error', mode, error: String(e?.stack || e) });
  process.exit(1);
});
