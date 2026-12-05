'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

// Masters still running when the test process exits are killed with their
// workers, so a failed test can't leave the run hanging.
const masters = new Set();
function killAll() {
  for (const p of masters) {
    try { process.kill(p.pid, 'SIGKILL'); } catch {}
  }
}
process.on('exit', killAll);

// Starts the fixture master; resolves once its 'ready' event arrives.
function startMaster(opts = {}, env = {}) {
  const p = spawn(process.execPath, ['--experimental-fork', '--no-warnings',
    path.join(__dirname, 'fixtures', 'master.js'), JSON.stringify(opts)],
  { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
  const events = [];
  const waiters = [];
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { events.push(JSON.parse(line)); } catch { continue; }
      for (const w of waiters.slice()) w();
    }
  });
  masters.add(p);
  const exited = new Promise((r) => p.on('exit', (code, signal) => {
    masters.delete(p);
    r({ code, signal });
  }));
  // Resolves with the first event matching pred that arrives after index `from`.
  function waitFor(pred, timeoutMs = 20000, from = 0) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out waiting; events: ${JSON.stringify(events.slice(-10))}`)), timeoutMs);
      const check = () => {
        const ev = events.slice(from).find(pred);
        if (ev) {
          clearTimeout(t);
          waiters.splice(waiters.indexOf(check), 1);
          resolve(ev);
        }
      };
      waiters.push(check);
      check();
    });
  }
  const ready = waitFor((e) => e.event === 'ready' || e.event === 'fatal');
  return { p, events, waitFor, ready, exited };
}

function get(port, p = '/', agent = false, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, agent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body, pid: res.headers['x-worker-pid'], headers: res.headers }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Keep-alive load until stop(); counts ok, failures (with samples) and pids.
// pauseMs: wait between a client's requests (light load).
function load(port, concurrency = 16, path = '/', pauseMs = 0) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const stats = { ok: 0, failed: 0, samples: [], pids: new Map(), warm: 0 };
  let running = true;
  const loops = Array.from({ length: concurrency }, async () => {
    while (running) {
      try {
        const r = await get(port, path, agent);
        if (r.status === 200 && r.body === r.pid) {
          stats.ok++;
          if (r.headers['x-warm'] === '1') stats.warm++;
          stats.pids.set(r.pid, (stats.pids.get(r.pid) || 0) + 1);
        } else {
          stats.failed++;
          if (stats.samples.length < 10) stats.samples.push(`status ${r.status} body ${r.body}`);
        }
      } catch (e) {
        stats.failed++;
        if (stats.samples.length < 10) stats.samples.push(e.code || e.message);
      }
      if (pauseMs) await sleep(pauseMs);
    }
  });
  return {
    stats,
    async stop() {
      running = false;
      await Promise.all(loops);
      agent.destroy();
      return stats;
    },
  };
}

const alive = (pid) => fs.existsSync(`/proc/${pid}`) &&
  !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => 20000 + Math.floor(Math.random() * 12000);
const migrateOn = () => {
  try { return fs.readFileSync('/proc/sys/net/ipv4/tcp_migrate_req', 'utf8').trim() === '1'; } catch { return false; }
};

module.exports = { killAll, startMaster, get, load, alive, sleep, freePort, migrateOn };
