'use strict';
// A3 job runner. Run with the patched Node and --experimental-fork:
//
//   node --experimental-fork runner.js --mode inproc|fork|forkN|spawn
//     [--jobs 200] [--ms 10] [--conc 1] [--n 10] [--gc false]
//     [--kind cpu|db] [--pg direct|bouncer] [--child-redis destroy|leave|quit]
//     [--out FILE]
//   node --experimental-fork runner.js --mode isolation [--out FILE]
//
// Preloads the 2,000-module app and the job code, fills a Redis list with
// jobs, drains it in the chosen mode and prints a JSON report.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const req = createRequire(__filename);
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? def : argv[i + 1];
};
const mode = opt('mode', 'fork');
const jobs = Number(opt('jobs', 200));
const ms = Number(opt('ms', 10));
const conc = Number(opt('conc', 1));
const perChild = Number(opt('n', 10));
const gc = opt('gc', 'false') === 'true';
const kind = opt('kind', 'cpu');
const childRedis = opt('child-redis', 'destroy');
const pgTarget = opt('pg', 'direct');
const out = opt('out');

const pgCtx = pgTarget === 'bouncer' ?
  { host: 'nf-a1-bouncer', port: 5432, user: 'nf', password: 'nf', database: 'nf' } :
  { host: 'nf-a1-pg', port: 5432, user: 'nf', password: 'nf', database: 'nf' };

const now = () => performance.now();
const r2 = (x) => Math.round(x * 1000) / 1000;
function stats(xs) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, mean: r2(s.reduce((a, b) => a + b, 0) / s.length), p50: r2(at(0.5)), p90: r2(at(0.9)), max: r2(s.at(-1)) };
}
const rssMB = () => Math.round(process.memoryUsage().rss / 2 ** 20);

// In a forked child, the runner's own async code must never resume.
let isChild = false;
const never = new Promise(() => {});
const guard = async (p) => {
  const v = await p;
  if (isChild) await never;
  return v;
};

const tBoot = now();
const job = require('./job');
job.loadApp();
const bootMs = now() - tBoot;
const Redis = req('ioredis');
const redis = new Redis({ host: 'nf-a1-redis', maxRetriesPerRequest: 1, commandTimeout: 5000 });
const redisEvents = { error: 0, reconnecting: 0, close: 0 };
redis.on('error', () => redisEvents.error++);
redis.on('reconnecting', () => redisEvents.reconnecting++);
redis.on('close', () => redisEvents.close++);

// The child's copy of the runner's Redis connection.
function dropInheritedRedis() {
  if (childRedis === 'destroy') {
    // Close this process's descriptor only; never write to the connection.
    redis.removeAllListeners();
    redis.on('error', () => {});
    redis.stream.removeAllListeners();
    redis.stream.on('error', () => {});
    redis.stream.destroy();
  } else if (childRedis === 'quit') {
    redis.quit().catch(() => {});
  }
  // 'leave': nothing. The inherited socket stays active in the child.
}

// ---- dispatch ----

const records = [];
const results = new Map();
const failures = [];

function forkBatch(batch) {
  const { fork } = require('node:fork');
  return new Promise((resolve) => {
    const t0 = now();
    const child = fork({ channel: true, gc });
    if (child === 0) {
      const tChild = now();
      isChild = true;
      dropInheritedRedis();
      const { parentChannel } = require('node:fork');
      (async () => {
        const res = [];
        for (const j of batch) res.push(await job.run(j, { pg: pgCtx }));
        parentChannel.end(JSON.stringify({ res, tChild }), () => process.exit(0));
      })().catch((e) => {
        parentChannel.end(JSON.stringify({ error: String(e.message) }), () => process.exit(1));
      });
      return;
    }
    const tForked = now();
    let body = '';
    let tResult = null;
    child.channel.setEncoding('utf8');
    child.channel.on('data', (d) => (body += d));
    child.channel.on('end', () => (tResult = now()));
    child.channel.on('error', () => {});
    let tExit = null;
    child.on('exit', () => (tExit = now()));
    // 'close': exited and the channel fully read.
    child.on('close', (code, signal) => {
      let msg = null;
      try { msg = JSON.parse(body); } catch {}
      if (code !== 0 || !msg || msg.error) {
        failures.push({ ids: batch.map((j) => j.id), code, signal, error: msg?.error });
      } else {
        for (const r of msg.res) results.set(r.id, r);
        records.push({
          jobs: batch.length,
          forkMs: tForked - t0,
          childStartMs: msg.tChild - t0,
          // Result received to reaped (negative when the exit was seen first).
          exitReapMs: tResult === null ? null : tExit - tResult,
          wallMs: tExit - t0,
          connectMs: msg.res[0].connectMs,
          jobMs: msg.res.reduce((a, r) => a + r.jobMs, 0),
        });
      }
      resolve();
    });
  });
}

function spawnJob(j) {
  return new Promise((resolve) => {
    const t0 = now();
    const t0Epoch = performance.timeOrigin + t0;
    const cp = spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'cold.js'),
      JSON.stringify(j), JSON.stringify({ pg: pgCtx })], { stdio: ['ignore', 'pipe', 'inherit'] });
    let body = '';
    cp.stdout.setEncoding('utf8');
    cp.stdout.on('data', (d) => (body += d));
    cp.on('close', (code) => {
      let r = null;
      try { r = JSON.parse(body); } catch {}
      if (code !== 0 || !r) {
        failures.push({ ids: [j.id], code });
      } else {
        results.set(r.id, r);
        records.push({
          jobs: 1,
          childStartMs: r.startedAt - t0Epoch,
          childBootMs: r.loadedAt - r.startedAt,
          wallMs: now() - t0,
          connectMs: r.connectMs,
          jobMs: r.jobMs,
        });
      }
      resolve();
    });
  });
}

async function inprocJob(j) {
  const t0 = now();
  const r = await job.run(j, { pg: pgCtx });
  results.set(r.id, r);
  records.push({ jobs: 1, wallMs: now() - t0, connectMs: r.connectMs, jobMs: r.jobMs });
}

async function dequeue(n) {
  const raw = await guard(redis.rpop('jobs', n));
  return (raw || []).map((s) => JSON.parse(s));
}

async function drain() {
  const running = new Set();
  const take = mode === 'forkN' ? perChild : 1;
  const width = mode === 'inproc' ? 1 : conc;
  for (;;) {
    while (running.size < width) {
      const batch = await dequeue(take);
      if (batch.length === 0) break;
      let p;
      if (mode === 'inproc') p = inprocJob(batch[0]);
      else if (mode === 'spawn') p = spawnJob(batch[0]);
      else p = forkBatch(batch);
      if (isChild) await never;
      const tracked = p.then(() => running.delete(tracked));
      running.add(tracked);
    }
    if (running.size === 0) return;
    await guard(Promise.race(running));
  }
}

// ---- isolation ----

async function isolation() {
  const { fork } = require('node:fork');
  const out = [];
  const baseRss = rssMB();
  const runOne = (j, timeoutMs) => new Promise((resolve) => {
    const child = fork({ channel: true, gc });
    if (child === 0) {
      isChild = true;
      dropInheritedRedis();
      const { parentChannel } = require('node:fork');
      job.run(j, { pg: pgCtx }).then((r) => {
        parentChannel.end(JSON.stringify(r), () => process.exit(0));
      }, (e) => {
        parentChannel.end(JSON.stringify({ error: e.message }), () => process.exit(1));
      });
      return;
    }
    let body = '';
    child.channel.setEncoding('utf8');
    child.channel.on('data', (d) => (body += d));
    child.channel.on('error', () => {});
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let r = null;
      try { r = JSON.parse(body); } catch {}
      resolve({ kind: j.kind, code, signal, timedOut, result: r });
    });
  });
  const rounds = Math.round(job.calibrate() * 5);
  const normal = (id) => ({ id, kind: 'cpu', rounds });
  for (const k of ['hang', 'crash', 'throw', 'leak']) {
    const bad = await guard(runOne({ id: 1, kind: k, rounds }, 3000));
    // A normal job right after each one must be unaffected.
    const ok = await guard(runOne(normal(1000 + out.length), 10000));
    const expectedOk = job.expected(normal(1000 + out.length));
    out.push({
      bad: { kind: k, code: bad.code, signal: bad.signal, timedOut: bad.timedOut, error: bad.result?.error ?? null },
      nextJobOk: ok.code === 0 && ok.result?.value === expectedOk.value,
      runnerRssMB: rssMB(),
    });
  }
  return { baseRssMB: baseRss, endRssMB: rssMB(), cases: out };
}

// ---- main ----

(async () => {
  await guard(redis.ping());
  const report = { mode, node: process.version, bootMs: r2(bootMs), runnerRssMB: rssMB() };
  if (mode === 'isolation') {
    Object.assign(report, await isolation());
  } else {
    const rpm = job.calibrate();
    const rounds = Math.round(rpm * ms);
    await redis.del('jobs');
    const all = Array.from({ length: jobs }, (_, i) => ({ id: i + 1, kind, rounds }));
    for (let i = 0; i < all.length; i += 500) {
      await redis.lpush('jobs', ...all.slice(i, i + 500).map((j) => JSON.stringify(j)));
    }
    const t0 = now();
    await drain();
    const elapsed = (now() - t0) / 1000;
    // Check every result against its expected value (after the timed part).
    let wrong = 0;
    for (const j of all) {
      const r = results.get(j.id);
      const e = job.expected(j);
      if (!r || r.value !== e.value || (e.row && r.row !== e.row)) wrong++;
    }
    const left = await redis.llen('jobs').catch((e) => `error: ${e.message}`);
    Object.assign(report, {
      jobs, ms, conc: mode === 'inproc' ? 1 : conc, perChild: mode === 'forkN' ? perChild : 1, gc, kind, pg: pgTarget, childRedis,
      roundsPerMs: rpm, seconds: r2(elapsed), jobsPerSecond: r2(jobs / elapsed),
      done: results.size, wrong, failures: failures.length, failureSamples: failures.slice(0, 5), queueLeft: left,
      wallMs: stats(records.map((x) => x.wallMs / x.jobs)),
      // The job's own work, timed inside job.run(), and what each mode adds.
      jobMs: stats(records.map((x) => x.jobMs / x.jobs)),
      overheadMs: stats(records.map((x) => (x.wallMs - x.jobMs) / x.jobs)),
      forkMs: stats(records.filter((x) => x.forkMs !== undefined).map((x) => x.forkMs)),
      childStartMs: stats(records.filter((x) => x.childStartMs !== undefined).map((x) => x.childStartMs)),
      childBootMs: stats(records.filter((x) => x.childBootMs !== undefined).map((x) => x.childBootMs)),
      exitReapMs: stats(records.filter((x) => x.exitReapMs != null).map((x) => x.exitReapMs)),
      connectMs: stats(records.filter((x) => x.connectMs !== undefined).map((x) => x.connectMs)),
    });
  }
  report.redisAfter = await redis.ping().catch((e) => `error: ${e.message}`);
  report.redisEvents = redisEvents;
  report.runnerRssEndMB = rssMB();
  const json = JSON.stringify(report, null, 2);
  if (out) fs.writeFileSync(out, json);
  console.log(json);
  redis.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
