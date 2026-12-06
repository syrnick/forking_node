'use strict';
// Summarises one scenario's raw traces (hook.js output) for the animation:
//
//   node summarize.js <rawDir> --scenario NAME [--out file.json] [--blocks 28]
//
// Output: the processes (role, parent, start, fork times, listening, exit),
// each with its module loads grouped into at most --blocks blocks, labelled
// by the block's largest module ("next/dist/server/next-server.js + 30
// others, 1.2 MB"). Times are milliseconds from the first process's start.
//
// Roles: 'primary' (cluster primary), 'master' (the process that forks with
// node:fork), 'worker' (a cluster worker, or a fork child that listens),
// 'helper' (a fork child that never listens, such as a data-fetching child).

const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i < 0 ? d : argv[i + 1];
};
const rawDir = argv[0];
const scenario = opt('scenario', path.basename(path.dirname(rawDir)));
const maxBlocks = Number(opt('blocks', 28));
const out = opt('out', null);

// ---- read ----
const procs = [];
for (const f of fs.readdirSync(rawDir).filter((f) => f.endsWith('.jsonl'))) {
  const lines = fs.readFileSync(path.join(rawDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const head = lines.find((l) => l.type === 'proc');
  if (!head) continue;
  procs.push({
    head,
    loads: lines.filter((l) => l.type === 'load').sort((a, b) => a.at - b.at),
    marks: lines.filter((l) => l.type === 'mark'),
  });
}
if (!procs.length) throw new Error(`no traces in ${rawDir}`);

const roots = procs.filter((p) => !p.head.forkedFrom && !p.head.clusterWorker);
const t0 = Math.min(...roots.map((p) => p.head.started));
const rel = (t) => (t === undefined || t === null ? null : Math.round((t - t0) * 10) / 10);
const markAt = (p, name) => p.marks.find((m) => m.name === name)?.at;
const mode = procs.some((p) => p.head.forkedFrom) ? 'fork' : 'cluster';

// ---- labels ----
function moduleKey(file) {
  const i = file.lastIndexOf('/node_modules/');
  if (i >= 0) {
    const rest = file.slice(i + 14).split('/');
    const pkg = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    return { pkg, short: rest.join('/') };
  }
  // App code: relative to the app's directory (apps/<name>/...).
  const m = /\/apps\/[^/]+\/(.*)$/.exec(file);
  const short = m ? m[1] : path.basename(file);
  return { pkg: short.startsWith('.next/') ? '.next' : 'app', short };
}

const clip = (s, n) => (s.length <= n ? s : `…${s.slice(s.length - n + 1)}`);

// ---- grouping ----
// Blocks of about equal loading time (total self time / maxBlocks): a block
// closes when it reaches that budget, or earlier at a package boundary once
// it has a third of it. Then the adjacent pair with the least time is merged
// until there are at most maxBlocks.
const readable = (l) => !l.short.includes('/chunks/');
function group(loads) {
  const items = loads.map((l) => ({ ...l, ...moduleKey(l.file) }));
  const total = items.reduce((a, l) => a + l.selfMs, 0);
  const budget = Math.max(total / maxBlocks, 0.001);
  let groups = [];
  let cur = null;
  for (const l of items) {
    const close = cur && (cur.ms + l.selfMs > budget && cur.ms >= budget / 2 ||
      (l.pkg !== cur.pkg && cur.ms >= budget / 3));
    if (!cur || close) {
      cur = { pkg: l.pkg, items: [], ms: 0 };
      groups.push(cur);
    }
    cur.items.push(l);
    cur.ms += l.selfMs;
  }
  while (groups.length > maxBlocks) {
    let best = 0;
    for (let i = 1; i < groups.length - 1; i++) {
      if (groups[i].ms + groups[i + 1].ms < groups[best].ms + groups[best + 1].ms) best = i;
    }
    const [a, b] = groups.slice(best, best + 2);
    groups.splice(best, 2, { pkg: a.ms >= b.ms ? a.pkg : b.pkg, items: [...a.items, ...b.items], ms: a.ms + b.ms });
  }
  return groups.map((g) => {
    // Name the block after its largest readable module (a page over a
    // hashed build chunk).
    const named = g.items.filter(readable);
    const top = (named.length ? named : g.items).reduce((a, l) => (l.bytes > a.bytes ? l : a));
    return {
      t: rel(g.items[0].at),
      end: rel(Math.max(...g.items.map((l) => l.at + l.selfMs))),
      selfMs: Math.round(g.ms * 10) / 10,
      n: g.items.length,
      bytes: g.items.reduce((a, l) => a + l.bytes, 0),
      pkg: g.pkg,
      label: clip(top.short.replace(/^\.next\/server\//, ''), 48),
    };
  });
}

// ---- processes ----
const result = procs.map((p) => {
  const h = p.head;
  const listening = markAt(p, 'listening');
  let role;
  if (h.clusterWorker) role = 'worker';
  else if (h.forkedFrom) role = listening ? 'worker' : 'helper';
  else role = p.marks.some((m) => m.name === 'fork') ? 'master' : (mode === 'cluster' ? 'primary' : 'master');
  return {
    pid: h.pid,
    role,
    parent: h.forkedFrom ?? (h.clusterWorker ? h.ppid : null),
    // A forked child starts at the fork; any other process at its own start.
    start: rel(h.forkedFrom ? h.at : h.started),
    firstLoad: rel(p.loads[0]?.at),
    forks: p.marks.filter((m) => m.name === 'fork').map((m) => rel(m.at)),
    listening: rel(listening),
    exit: rel(markAt(p, 'exit')),
    modules: p.loads.length,
    bytes: p.loads.reduce((a, l) => a + l.bytes, 0),
    selfMs: Math.round(p.loads.reduce((a, l) => a + l.selfMs, 0) * 10) / 10,
    blocks: group(p.loads),
  };
}).sort((a, b) => a.start - b.start);

const doc = {
  scenario,
  mode,
  collected: new Date(t0).toISOString(),
  node: process.version,
  processes: result,
};
const json = JSON.stringify(doc);
if (out) fs.writeFileSync(out, json);
else process.stdout.write(json);
const by = (r) => result.filter((p) => p.role === r);
const fmt = (p) => `${p.modules} modules ${(p.bytes / 2 ** 20).toFixed(1)} MB ${p.selfMs.toFixed(0)} ms` +
  (p.listening !== null ? `, listening at ${p.listening.toFixed(0)} ms` : '');
console.error(`${scenario} (${mode}): ${['primary', 'master', 'worker', 'helper'].map((r) => by(r).length ? `${by(r).length} ${r}` : '').filter(Boolean).join(', ')}`);
for (const p of result) console.error(`  ${p.role} ${p.pid}: ${fmt(p)}`);
