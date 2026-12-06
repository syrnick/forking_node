'use strict';
// Builds the animation page from the scenario summaries:
//
//   node tools/modtrace/build-page.js [resultsDir] [out.html]
//
// Defaults: build/results-modtrace and build/results-modtrace/modtrace.html.
// The page (page.html) gets every <scenario>.json inlined, so it is one file.

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const dir = path.resolve(process.argv[2] || path.join(root, 'build/results-modtrace'));
const out = path.resolve(process.argv[3] || path.join(dir, 'modtrace.html'));
const data = {};
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  if (d.scenario && d.processes) data[d.scenario] = d;
}
const page = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');
// </script> can't appear inside the inline data.
const json = JSON.stringify(data).replace(/</g, '\\u003c');
fs.writeFileSync(out, page.replace(/\/\*DATA\*\/null\/\*END\*\//, () => `/*DATA*/${json}/*END*/`));
console.log(`${out}: ${Object.keys(data).length} scenarios, ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
