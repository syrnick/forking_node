'use strict';
// A1: Express 5 + pg Pool.

const http = require('http');
const { createRequire } = require('module');
const common = require('../common/a1');

const req = createRequire(__filename);

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes: common.routes };
  const express = req('express');
  const { Pool } = req('pg');
  const gens = common.ids(req);
  const timer = common.startTimer();
  let pool = null;

  const app = express();
  app.get('/', (q, s) => s.send(String(process.pid)));
  app.get('/db/:id', async (q, s, next) => {
    try {
      const r = await pool.query('SELECT id, name FROM items WHERE id = $1', [Number(q.params.id)]);
      s.json(r.rows[0] ?? null);
    } catch (e) {
      next(e);
    }
  });
  app.get('/id/:kind', (q, s) => s.send(gens[q.params.kind]()));
  app.get('/timers', (q, s) => s.send(String(timer.count)));

  const open = async () => {
    pool = new Pool(common.pgConfig);
    await pool.query('SELECT 1');
  };
  return {
    server: http.createServer(app),
    routes: common.routes,
    connect: open,
    beforeFork: async () => {
      await pool.end();
      pool = null;
    },
    afterFork: async () => {
      common.resetIdPools(gens, req);
      await open();
    },
    sampleIds: () => common.sampleIds(gens),
    timerCount: () => timer.count,
  };
};
