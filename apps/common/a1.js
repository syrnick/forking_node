'use strict';
// Shared A1 fixtures: routes with exact expected bodies, ID generators from
// each library, and a timer created at load time. Apps pass their own
// require (createRequire(__filename)) so libraries resolve from the app.

// Routes for the load generator. /db ids are spread over the table so many
// rows are read; every body is checked exactly.
const dbIds = Array.from({ length: 50 }, (_, i) => 1 + i * 20);
const idKinds = ['uuid', 'uuidv4', 'uuidv7', 'nanoid'];
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const routes = [
  { path: '/', validate: (b, h) => b === h['x-worker-pid'] },
  ...dbIds.map((id) => ({
    path: `/db/${id}`,
    validate(b) {
      const r = JSON.parse(b);
      return r.id === id && r.name === `item-${id}`;
    },
  })),
  ...idKinds.map((k) => ({
    path: `/id/${k}`,
    collect: true,
    validate: (b) => (k === 'nanoid' ? /^[A-Za-z0-9_-]{21}$/.test(b) : uuidRe.test(b)),
  })),
  { path: '/timers', validate: (b) => /^\d+$/.test(b) },
];

// ID generators. A few of each are generated at load time, as an app would
// (startup request ids, seeds), so library pools are already in use when
// the master forks. nanoid 6 sizes its first pool to one ID and the next
// to 16 IDs, so after three IDs the master holds a partly used pool.
function ids(req) {
  const crypto = require('crypto');
  const uuid = req('uuid');
  const { nanoid } = req('nanoid');
  const gens = {
    uuid: () => crypto.randomUUID(),
    uuidv4: () => uuid.v4(),
    uuidv7: () => uuid.v7(),
    nanoid: () => nanoid(),
  };
  for (const g of Object.values(gens)) for (let i = 0; i < 3; i++) g();
  return gens;
}

// fork-hooks fix for pooled ID libraries, run in afterFork. nanoid's pool
// is private to its closure; a request longer than any pool it keeps
// (at most 32,768 characters) always makes it refill from fresh random
// bytes, and that pool is used up by the same call.
function resetIdPools(gens, req) {
  req('nanoid').nanoid(65537);
}

// IDs a worker generates right after the fork, before serving: compared
// across siblings by the master.
function sampleIds(gens, n = 5) {
  return Object.fromEntries(Object.entries(gens).map(([k, g]) => [k, Array.from({ length: n }, g)]));
}

// A 100 ms interval created at load time, standing in for a scheduled job.
function startTimer() {
  const t = { count: 0 };
  setInterval(() => t.count++, 100);
  return t;
}

const pgConfig = {
  host: process.env.PGHOST || 'nf-a1-pg',
  user: 'nf',
  password: 'nf',
  database: 'nf',
  max: 10,
};

module.exports = { routes, ids, resetIdPools, sampleIds, startTimer, pgConfig, dbIds };
