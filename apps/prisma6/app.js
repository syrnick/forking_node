'use strict';
// A1: Express 5 + Prisma 6 with the Rust query engine (Node-API library).
// Expected-hostile: the engine runs its own threads once connected.

const http = require('http');
const { createRequire } = require('module');
const common = require('../common/a1');

const req = createRequire(__filename);
process.env.DATABASE_URL ??= `postgresql://nf:nf@${common.pgConfig.host}:5432/nf?connection_limit=10`;

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes: common.routes };
  const express = req('express');
  const { PrismaClient } = req('@prisma/client');
  const gens = common.ids(req);
  const timer = common.startTimer();
  let prisma = null;

  const app = express();
  app.get('/', (q, s) => s.send(String(process.pid)));
  app.get('/db/:id', async (q, s, next) => {
    try {
      s.json(await prisma.items.findUnique({ where: { id: Number(q.params.id) } }));
    } catch (e) {
      next(e);
    }
  });
  app.get('/id/:kind', (q, s) => s.send(gens[q.params.kind]()));
  app.get('/timers', (q, s) => s.send(String(timer.count)));

  const open = async () => {
    prisma = new PrismaClient();
    await prisma.$queryRaw`SELECT 1`;
  };
  return {
    server: http.createServer(app),
    routes: common.routes,
    connect: open,
    beforeFork: async () => {
      await prisma.$disconnect();
      prisma = null;
    },
    afterFork: async () => {
      common.resetIdPools(gens, req);
      await open();
    },
    // Connecting starts the engine's tokio runtime (15 threads plus a
    // timer thread) and $disconnect() doesn't stop it, so the master loads
    // the client code but never connects.
    masterConnect: false,
    sampleIds: () => common.sampleIds(gens),
    timerCount: () => timer.count,
  };
};
