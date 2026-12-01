'use strict';
// A1: Next.js 16 custom server (pages router: one SSR page, API routes).
// Run `npm run build` first. The pool, ID generators and timer live on
// globalThis.__nf, shared with the routes in Next's server bundles.

const http = require('http');
const { createRequire } = require('module');
const common = require('../common/a1');

const req = createRequire(__filename);

const nextRoutes = [
  {
    path: '/ssr',
    validate: (b, h) => b.includes(`<span id="pid">${h['x-worker-pid']}</span>`) && b.includes('<span id="row">item-21</span>'),
  },
  ...common.routes.filter((r) => r.path !== '/').map((r) => ({ ...r, path: `/api${r.path}` })),
];

exports.load = async ({ routesOnly = false } = {}) => {
  if (routesOnly) return { routes: nextRoutes };
  const next = req('next');
  const { Pool } = req('pg');
  const nf = globalThis.__nf = { pool: null, gens: common.ids(req), timer: common.startTimer() };
  const nextApp = next({ dev: false, dir: __dirname, quiet: true });
  await nextApp.prepare();
  const handle = nextApp.getRequestHandler();

  const open = async () => {
    nf.pool = new Pool(common.pgConfig);
    await nf.pool.query('SELECT 1');
  };
  return {
    server: http.createServer((q, s) => handle(q, s)),
    routes: nextRoutes,
    connect: open,
    beforeFork: async () => {
      await nf.pool.end();
      nf.pool = null;
    },
    afterFork: async () => {
      common.resetIdPools(nf.gens, req);
      await open();
    },
    sampleIds: () => common.sampleIds(nf.gens),
    timerCount: () => nf.timer.count,
  };
};
