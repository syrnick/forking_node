'use strict';
// The worker side of fork-server. Runs in a forked child: re-initialises the
// app (afterFork), listens, reports over the parent channel, and drains on
// request.

const net = require('net');
const { readFileSync } = require('fs');

// Set in a worker once it serves; taint() outside a worker does nothing.
let taintHook = null;

// Marks this worker as no longer trusted: it asks the master to replace it,
// keeps serving until the replacement listens, then drains and exits. The
// master replaces tainted workers one at a time, so a fault that taints every
// worker at once never takes them all down. Returns false outside a worker.
function taint(reason = 'taint()') {
  if (!taintHook) return false;
  taintHook(reason);
  return true;
}

function send(ch, msg) {
  if (!ch.destroyed) ch.write(`${JSON.stringify(msg)}\n`);
}

// ---- connection handoff (fork({ ipc: true })) ----
//
// An idle keep-alive connection can move to another worker: this worker
// stops reading it, sends its raw handle to the master over the IPC channel
// (the master forwards it), and closes its own descriptor, which doesn't end
// the connection. Idle means no response in progress or unflushed, and no
// bytes read since the last response finished: nothing of a next request has
// been taken out of the kernel's buffer, so it all moves with the socket.

const kIdleAt = Symbol('kIdleAt'); // socket.bytesRead when it last went idle
const kShed = Symbol('kShed'); // close after the next response
const kMove = Symbol('kMove'); // move after the next response

function isIdle(s) {
  return s[kIdleAt] !== undefined && s[kIdleAt] === s.bytesRead && !s._httpMessage &&
    s.writableLength === 0 && !s.destroyed && s._handle && typeof s._handle.readStop === 'function';
}

// opts: { slot, generation, accept, fd, port, host, heartbeatMs,
//         drainGraceMs, shutdownTimeoutMs, onUncaught, handoff }
async function runWorker(app, opts) {
  const { parentChannel: ch, parentIpc: ipc } = require('node:fork');
  const server = app.server;
  let requests = 0;
  let draining = false;
  let handingOff = false;
  let moved = 0; // connections handed to the master
  let received = 0; // connections taken over from other workers
  const sockets = new Set();

  const trackSocket = (s) => {
    sockets.add(s);
    s[kIdleAt] = s.bytesRead;
    s.once('close', () => sockets.delete(s));
  };
  server.on('connection', trackSocket);

  // Every request that arrives after the drain starts gets a response with
  // Connection: close, so keep-alive clients move to another worker without
  // a reset. (A response already being produced keeps its connection; the
  // client's next request on it gets the close.) With handoff, the
  // connection moves to another worker after its response instead.
  server.prependListener('request', (req, res) => {
    requests++;
    const s = req.socket;
    s[kIdleAt] = undefined;
    if ((draining && !handingOff) || s[kShed]) res.shouldKeepAlive = false;
    res.once('finish', () => {
      // The response is queued; it is idle once the socket has flushed it.
      const settle = () => {
        if (s.destroyed) return;
        if (s.writableLength > 0) return void s.once('drain', settle);
        s[kIdleAt] = s.bytesRead;
        if (handingOff) moveSocket(s);
        else if (s[kMove] && !draining) {
          s[kMove] = false;
          moveSocket(s);
        }
      };
      setImmediate(settle);
    });
  });

  // Hands one idle connection to the master. Returns whether it went.
  function moveSocket(s) {
    if (!ipc || !ipc.connected || !isIdle(s)) return false;
    const handle = s._handle;
    handle.readStop();
    // readStop() is synchronous and reads nothing more: the check still holds.
    s[kIdleAt] = undefined;
    sockets.delete(s);
    moved++;
    ipc.send({ t: 'conn' }, handle, () => s.destroy());
    return true;
  }

  // Moves up to n connections: idle ones now, busy ones after their response.
  function moveConnections(n) {
    let left = n;
    for (const s of sockets) {
      if (left <= 0) break;
      if (moveSocket(s)) left--;
    }
    for (const s of sockets) {
      if (left <= 0) break;
      if (!s[kMove] && !isIdle(s)) {
        s[kMove] = true;
        left--;
      }
    }
  }

  // Without IPC: up to n connections close after their next response, and
  // their clients reconnect wherever the kernel sends them.
  function shedConnections(n) {
    let left = n;
    for (const s of sockets) {
      if (left-- <= 0) break;
      s[kShed] = true;
    }
  }

  // A connection another worker handed over: serve it as if accepted here.
  if (ipc) {
    ipc.on('message', (msg, handle) => {
      if (msg.t !== 'conn' || !handle) return;
      if (draining || !server.listening) {
        // Too late to take it: give it back to the master.
        ipc.send({ t: 'conn' }, handle, () => handle.close());
        return;
      }
      received++;
      const s = new net.Socket({ handle, readable: true, writable: true });
      // What net.Server does for a connection it accepts: count it (so close
      // waits for it) and let the HTTP server set it up.
      s.server = server;
      s._server = server;
      server._connections++;
      server.emit('connection', s);
    });
  }

  function drain(reason, { handoff = false } = {}) {
    if (draining) return;
    draining = true;
    handingOff = handoff && !!ipc && ipc.connected;
    send(ch, { t: 'draining', reason, handoff: handingOff });
    const exit = async (code) => {
      try {
        if (app.close) await app.close();
      } catch {
        code = code || 1;
      }
      process.exit(code);
    };
    // net.Server's close stops listening and calls back once every
    // connection has ended. http.Server.close() would also close idle
    // keep-alive connections at once, racing clients that are about to send
    // on them.
    if (server.listening) net.Server.prototype.close.call(server, () => exit(0));
    else exit(0);
    if (handingOff) {
      // Idle connections move now, busy ones after their response (see the
      // request listener). Whatever can't move is closed as usual below.
      for (const s of sockets) moveSocket(s);
    }
    // Connections idle since before the drain get no response to carry
    // Connection: close; close them after a grace period, and keep closing
    // any that go idle after a keep-alive response that was already on its way.
    setTimeout(() => {
      server.closeIdleConnections();
      setInterval(() => server.closeIdleConnections(), 500);
    }, opts.drainGraceMs);
    setTimeout(() => {
      server.closeAllConnections();
      exit(0);
    }, opts.shutdownTimeoutMs);
  }

  process.on('SIGTERM', () => drain('SIGTERM'));
  process.on('SIGINT', () => drain('SIGINT'));

  let buf = '';
  ch.setEncoding('utf8');
  ch.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.t === 'drain') drain(msg.reason, { handoff: msg.handoff });
      else if (msg.t === 'balance' && !draining) {
        if (msg.mode === 'move') moveConnections(msg.n);
        else shedConnections(msg.n);
      }
    }
  });
  // The master is gone: finish what's in flight and exit.
  ch.on('end', () => drain('master-gone'));
  ch.on('error', () => drain('master-gone'));
  ch.unref();

  try {
    if (app.afterFork) await app.afterFork();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      const where = opts.accept === 'shared' ?
        { fd: opts.fd } :
        { port: opts.port, host: opts.host ?? '0.0.0.0', reusePort: true };
      server.listen(where, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (e) {
    send(ch, { t: 'error', error: String(e?.stack || e) });
    // Give the message a chance to leave.
    setTimeout(() => process.exit(1), 50);
    return;
  }
  send(ch, { t: 'ready' });
  let tainted = false;
  taintHook = (reason) => {
    if (tainted || draining) return;
    tainted = true;
    send(ch, { t: 'taint', reason: String(reason).slice(0, 2000) });
  };
  // An uncaught exception (or an unhandled rejection, which Node raises as
  // one) taints the worker instead of ending it, so the requests in flight
  // finish. The app's own handlers still run (Next.js logs them).
  if (opts.onUncaught === 'taint') {
    process.on('uncaughtException', (err) => taintHook(err?.stack || err));
  }
  // Event-loop delay since the last heartbeat, so a late heartbeat can be
  // told apart from a stalled loop.
  const { monitorEventLoopDelay } = require('perf_hooks');
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  // Event-loop utilization since the last heartbeat: the master's scaling input.
  let eluPrev = performance.eventLoopUtilization();
  const hb = setInterval(() => {
    const eluNow = performance.eventLoopUtilization();
    const elu = performance.eventLoopUtilization(eluNow, eluPrev).utilization;
    eluPrev = eluNow;
    send(ch, {
      t: 'hb', requests, lagMaxMs: Math.round(lag.max / 1e6), sentAt: performance.now(),
      conns: sockets.size, moved, received, elu: Math.round(elu * 1000) / 1000,
    });
    lag.reset();
  }, opts.heartbeatMs);
  hb.unref();
}

// Private memory of a process in MB, from smaps_rollup (synchronous, so the
// master never uses the thread pool).
function privateMB(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    let kb = 0;
    for (const m of s.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+) kB/gm)) kb += Number(m[1]);
    return kb / 1024;
  } catch {
    return null;
  }
}

module.exports = { runWorker, privateMB, taint };
