'use strict';
// A1: NestJS 12 on the Express platform, pg Pool. Plain JavaScript: the
// decorators are applied as functions, and the controller reaches the pool
// through a module-level holder instead of constructor injection.

const { createRequire } = require('module');
const common = require('../common/a1');

const req = createRequire(__filename);

function decorateMethod(cls, name, ...decorators) {
  const proto = cls.prototype;
  for (const d of decorators) {
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    const out = d(proto, name, desc);
    if (out) Object.defineProperty(proto, name, out);
  }
}

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes: common.routes };
  req('reflect-metadata');
  const { Controller, Get, Header, Module, Param } = req('@nestjs/common');
  const { NestFactory } = req('@nestjs/core');
  const { ExpressAdapter } = req('@nestjs/platform-express');
  const { Pool } = req('pg');
  const gens = common.ids(req);
  const timer = common.startTimer();
  const db = { pool: null };

  class AppController {
    root() { return String(process.pid); }
    async item(id) {
      const r = await db.pool.query('SELECT id, name FROM items WHERE id = $1', [Number(id)]);
      return r.rows[0] ?? null;
    }
    id(kind) { return gens[kind](); }
    timers() { return String(timer.count); }
  }
  Controller()(AppController);
  decorateMethod(AppController, 'root', Get('/'), Header('content-type', 'text/plain'));
  Param('id')(AppController.prototype, 'item', 0);
  decorateMethod(AppController, 'item', Get('db/:id'));
  Param('kind')(AppController.prototype, 'id', 0);
  decorateMethod(AppController, 'id', Get('id/:kind'), Header('content-type', 'text/plain'));
  decorateMethod(AppController, 'timers', Get('timers'), Header('content-type', 'text/plain'));

  class AppModule {}
  Module({ controllers: [AppController] })(AppModule);

  const app = await NestFactory.create(AppModule, new ExpressAdapter(), { logger: false });
  await app.init();
  const server = app.getHttpServer();

  const open = async () => {
    db.pool = new Pool(common.pgConfig);
    await db.pool.query('SELECT 1');
  };
  return {
    server,
    routes: common.routes,
    connect: open,
    beforeFork: async () => {
      await db.pool.end();
      db.pool = null;
    },
    afterFork: async () => {
      common.resetIdPools(gens, req);
      await open();
    },
    sampleIds: () => common.sampleIds(gens),
    timerCount: () => timer.count,
  };
};
