'use strict';
// A3 spawn mode: a fresh process loads the same code and runs one job.
// argv[2]: job JSON, argv[3]: context JSON. Prints the result as JSON.
const startedAt = performance.timeOrigin + performance.now();
const job = require('./job');
job.loadApp();
const loadedAt = performance.timeOrigin + performance.now();
job.run(JSON.parse(process.argv[2]), JSON.parse(process.argv[3])).then((r) => {
  process.stdout.write(JSON.stringify({ ...r, startedAt, loadedAt }));
});
