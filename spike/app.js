'use strict';
// The application under test. kind = 'minimal' | 'big'.
function loadApp(kind) {
  let app = null;
  if (kind === 'big') app = require('./app-big/index.js');
  else if (kind !== 'minimal') throw new Error(`unknown app kind ${kind}`);
  let n = 0;
  function handler(req, res) {
    n++;
    const body = JSON.stringify({
      pid: process.pid,
      n,
      modules: app ? app.moduleCount : 0,
      v: app ? app.service.method3(n % 10).acc : 0,
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }
  return { app, handler };
}
module.exports = { loadApp };
