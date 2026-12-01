'use strict';
// A1: Express 5 + Prisma 7 with the pg driver adapter. The client is
// generated TypeScript (prisma generate -> ./generated), loaded through
// Node's type stripping. The connection pool lives in pg, inside the
// adapter.

const http = require('http');
const { createRequire } = require('module');
const common = require('../common/a1');

const req = createRequire(__filename);

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes: common.routes };
  const express = req('express');
  const { PrismaClient } = req('./generated/client.ts');
  const { PrismaPg } = req('@prisma/adapter-pg');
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
    prisma = new PrismaClient({ adapter: new PrismaPg(common.pgConfig) });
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
    sampleIds: () => common.sampleIds(gens),
    timerCount: () => timer.count,
  };
};
