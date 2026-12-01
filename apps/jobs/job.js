'use strict';
// A3 job code, shared by every mode. Loaded with the 2,000-module app so
// the parent has realistic code preloaded and a cold spawn pays the boot.

const path = require('path');

let appLoaded = false;
function loadApp() {
  if (appLoaded) return;
  require(path.join(__dirname, '../../spike/app-big/index.js'));
  appLoaded = true;
}

// Fixed work: `rounds` xorshift32 steps seeded by the job id. The result
// is deterministic, so the runner can check every job.
function cpu(id, rounds) {
  let x = (id * 2654435761) >>> 0 || 1;
  for (let i = 0; i < rounds; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
  }
  return x;
}

// Rounds per millisecond on this machine (measured once by the runner and
// passed to every job, so all modes do the same work).
function calibrate() {
  cpu(1, 1e6);
  const t = performance.now();
  cpu(1, 2e7);
  return Math.round(2e7 / (performance.now() - t));
}

// Isolation-test jobs.
let leaked = null;
function misbehave(kind) {
  if (kind === 'hang') for (;;);
  if (kind === 'crash') process.abort();
  if (kind === 'throw') throw new Error('job failed');
  if (kind === 'leak') {
    leaked = [];
    for (let i = 0; i < 512; i++) leaked.push(Buffer.alloc(1 << 20, i));
  }
}

async function run(job, ctx = {}) {
  misbehave(job.kind);
  const t = performance.now();
  const out = { id: job.id, value: cpu(job.id, job.rounds) };
  out.jobMs = performance.now() - t;
  if (job.kind === 'db') {
    const { Client } = require('pg');
    const t = performance.now();
    const c = new Client(ctx.pg);
    await c.connect();
    out.connectMs = performance.now() - t;
    const r = await c.query('SELECT name FROM items WHERE id = $1', [1 + (job.id % 1000)]);
    out.row = r.rows[0].name;
    await c.end();
  }
  return out;
}

function expected(job) {
  const e = { id: job.id, value: cpu(job.id, job.rounds) };
  if (job.kind === 'db') e.row = `item-${1 + (job.id % 1000)}`;
  return e;
}

module.exports = { loadApp, calibrate, run, expected, cpu };
