'use strict';
// The demo's routes and their validators, without loading Next (for the
// load generator).
const fs = require('fs');
const path = require('path');

const KEYS_PER_PAGE = Number(process.env.DEMO_KEYS_PER_PAGE || 10);
const PAGES = fs.readdirSync(path.join(__dirname, 'pages', 'r')).filter((f) => f.endsWith('.js')).length;
const routePath = (p) => `/r/${String(p).padStart(3, '0')}`;
const routes = Array.from({ length: PAGES }, (_, p) => ({
  path: routePath(p),
  validate: (b, h) => b.includes(`<span id="keys">${KEYS_PER_PAGE}</span>`) &&
    b.includes(`<span id="pid">${h['x-worker-pid']}</span>`),
}));

module.exports = { routes, routePath, PAGES, KEYS_PER_PAGE };
