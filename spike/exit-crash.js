'use strict';
// Repro for the child SIGSEGV on process.exit(): fork with the platform threads
// warmed up, then exit immediately in the child.
const addon = require('./addon/build/forkspike.node');
const selftest = require('./selftest.js');
(async () => {
  await selftest.runAll({ gcs: 50 }); // warm V8 workers + libuv pool, as in the suite
  for (let i = 0; i < Number(process.argv[2] || 10); i++) {
    const pid = addon.fork();
    if (pid === 0) { process.exit(0); }
    const t0 = Date.now(); let r;
    while (!(r = addon.waitpid(pid, true))[0]) { if (Date.now() - t0 > 5000) { process.kill(pid, 'SIGKILL'); r = addon.waitpid(pid, false); r.push('hang'); break; } await new Promise((s) => setTimeout(s, 5)); }
    console.log(`child ${pid}: exit=${r[1]} sig=${r[2]} ${r[3] || ''}`);
  }
})();
