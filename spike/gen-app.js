'use strict';
// Generates a synthetic "large dependency tree" app so that module loading
// dominates boot. This is a stand-in until the reference application (an
// open question in PLAN.md) is chosen.
//
// Usage: node gen-app.js <outDir> [modules=2000]
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2] || 'app-big');
const N = Number(process.argv[3] || 2000);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

function modSource(i) {
  const deps = [];
  for (const d of [i * 2 + 1, i * 2 + 2]) if (d < N) deps.push(d);
  const lines = [];
  lines.push("'use strict';");
  deps.forEach((d) => lines.push(`const dep${d} = require('./m${d}.js');`));
  lines.push(`const TABLE_${i} = Object.freeze([`);
  for (let k = 0; k < 40; k++) lines.push(`  { id: ${k}, name: 'item_${i}_${k}', weight: ${(k * 7919 + i) % 1000}, tags: ['t${k % 5}', 'm${i % 17}'] },`);
  lines.push(']);');
  lines.push(`class Service${i} {`);
  lines.push('  constructor(opts = {}) { this.opts = opts; this.cache = new Map(); this.count = 0; }');
  for (let m = 0; m < 12; m++) {
    lines.push(`  method${m}(input) {`);
    lines.push(`    const key = String(input) + ':${m}';`);
    lines.push('    if (this.cache.has(key)) return this.cache.get(key);');
    lines.push(`    let acc = ${m};`);
    lines.push(`    for (const row of TABLE_${i}) { if (row.weight % ${m + 2} === 0) acc += row.id * ${m + 1}; else acc ^= row.weight; }`);
    lines.push('    const result = { key, acc, at: this.count++ };');
    lines.push('    this.cache.set(key, result);');
    lines.push('    return result;');
    lines.push('  }');
  }
  lines.push('  describe() { return `Service' + i + '(${this.count})`; }');
  lines.push('}');
  lines.push(`function validate${i}(obj) {`);
  lines.push("  if (typeof obj !== 'object' || obj === null) throw new TypeError('bad');");
  lines.push(`  return Object.keys(obj).every((k) => k.length < ${20 + (i % 30)});`);
  lines.push('}');
  lines.push(`module.exports = { Service${i}, validate${i}, TABLE_${i}, deps: [${deps.map((d) => `dep${d}`).join(', ')}] };`);
  return lines.join('\n') + '\n';
}

for (let i = 0; i < N; i++) fs.writeFileSync(path.join(out, `m${i}.js`), modSource(i));
fs.writeFileSync(path.join(out, 'index.js'), `'use strict';
// Loads the whole tree (m0 requires m1, m2; m1 requires m3, m4; ...).
const root = require('./m0.js');
let count = 0;
(function walk(m) { count++; for (const d of m.deps) walk(d); })(root);
module.exports = { root, moduleCount: count, service: new root.Service0() };
`);
console.log(`wrote ${N} modules to ${out}`);
