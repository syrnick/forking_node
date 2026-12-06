'use strict';
// modtrace: records every CommonJS module a process loads, with its size and
// how long it took, plus process milestones (start, fork, listening, exit).
// Off unless MODTRACE_DIR is set, so it can stay in NODE_OPTIONS:
//
//   MODTRACE_DIR=/tmp/trace NODE_OPTIONS=--require=/path/to/hook.js node app.js
//
// MODTRACE_MATCH (a regular expression, optional): trace only processes whose
// main script matches it, so drivers and load generators started with the
// same NODE_OPTIONS stay untraced. Forked children (node:fork) and cluster
// workers are traced like any other process.
//
// Each process writes <MODTRACE_DIR>/<pid>.jsonl: a 'proc' line, then 'load'
// and 'mark' lines. Times are epoch milliseconds (performance.timeOrigin +
// performance.now(); a node:fork child keeps its parent's timeOrigin, so its
// times stay on the same clock).
//
// Fork-safe: no timers, threads or open files. Lines are buffered in memory
// and written synchronously at exit and before every node:fork fork; a
// forked child drops the buffer it inherited and starts its own file.
//
// What a 'load' line measures: Module.prototype.load for a new module (read,
// compile and run it, including the modules it requires). selfMs subtracts
// the time spent in those nested loads. Built-in modules (in Node's snapshot
// or compiled in) and ES modules are not recorded.

const dir = process.env.MODTRACE_DIR;
const match = process.env.MODTRACE_MATCH;
if (dir && (!match || new RegExp(match).test(process.argv[1] || ''))) setup();

function setup() {
  const fs = require('fs');
  const path = require('path');
  const Module = require('module');

  fs.mkdirSync(dir, { recursive: true });
  const now = () => performance.timeOrigin + performance.now();
  const round = (x) => Math.round(x * 1000) / 1000;
  let buf = [];
  const push = (o) => buf.push(JSON.stringify(o));
  const flush = () => {
    if (!buf.length) return;
    try {
      fs.appendFileSync(path.join(dir, `${process.pid}.jsonl`), `${buf.join('\n')}\n`);
    } catch { /* tracing must never break the app */ }
    buf = [];
  };

  let cluster = null;
  try { cluster = require('cluster'); } catch {}
  const proc = (extra = {}) => push({
    type: 'proc', pid: process.pid, ppid: process.ppid, at: round(now()),
    started: round(performance.timeOrigin), script: process.argv[1] || null,
    clusterWorker: !!cluster?.isWorker, ...extra,
  });
  proc();
  const mark = (name, extra = {}) => push({ type: 'mark', name, at: round(now()), ...extra });

  // Module loads, with a stack to split inclusive time into self time.
  const stack = [];
  const origLoad = Module.prototype.load;
  Module.prototype.load = function (filename) {
    const frame = { child: 0 };
    stack.push(frame);
    const t0 = now();
    try {
      return origLoad.apply(this, arguments);
    } finally {
      const t1 = now();
      stack.pop();
      const total = t1 - t0;
      if (stack.length) stack[stack.length - 1].child += total;
      let bytes = 0;
      try { bytes = fs.statSync(filename).size; } catch {}
      push({ type: 'load', file: filename, bytes, at: round(t0), ms: round(total), selfMs: round(total - frame.child) });
    }
  };

  // When a server starts listening (fork-server workers, cluster workers).
  const net = require('net');
  const origListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function () {
    this.once('listening', () => mark('listening'));
    return origListen.apply(this, arguments);
  };

  // node:fork (only with --experimental-fork): write what the parent has
  // before the fork, and give the child its own file.
  try {
    const nf = require('node:fork');
    const parent = process.pid;
    nf.beforeFork(() => {
      mark('fork');
      flush();
    });
    nf.afterFork(() => {
      buf = [];
      stack.length = 0;
      proc({ forkedFrom: parent });
    });
  } catch { /* no node:fork in this process */ }

  process.on('exit', () => {
    mark('exit');
    flush();
  });

  globalThis.__modtrace = { mark };
}
