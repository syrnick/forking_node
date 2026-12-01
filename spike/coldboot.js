'use strict';
// Cold-boot baseline: a fresh process loads the app and serves on the
// listening socket it inherited as fd 3 (same socket the fork path uses).
const http = require('http');
const { loadApp } = require('./app.js');
const { handler } = loadApp(process.argv[2] || 'minimal');
http.createServer(handler).listen({ fd: 3 });
