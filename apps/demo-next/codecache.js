'use strict';
// Option #3 (doc/warmup-optimizations.md): a V8 code cache created after the
// warm-up, so it also holds the functions compiled lazily while serving.
// Node's own compile cache (NODE_COMPILE_CACHE, option #1) saves each module
// right after compiling it, before it runs, so those functions aren't in it.
//
//   node -r ./codecache.js ...   with DEMO_CODE_CACHE=<dir>
//
// Every CommonJS file under DEMO_CODE_CACHE_ROOT (default: this app, which
// includes .next/server and node_modules/next) is compiled with vm.Script and
// the cached data in <dir>, if there is any. globalThis.__codeCache.save()
// writes createCachedData() of every such script: the app calls it after its
// warm-up when DEMO_CODE_CACHE_SAVE=1.

const crypto = require('crypto');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const vm = require('vm');

const dir = process.env.DEMO_CODE_CACHE;
if (dir) {
  fs.mkdirSync(dir, { recursive: true });
  const root = path.resolve(process.env.DEMO_CODE_CACHE_ROOT || __dirname) + path.sep;
  const orig = Module.prototype._compile;
  const scripts = new Map(); // cache file -> vm.Script
  const stats = { files: 0, hits: 0, misses: 0, rejected: 0, compileMs: 0 };

  Module.prototype._compile = function (content, filename, format) {
    if (!filename.startsWith(root) || !filename.endsWith('.js') || content.startsWith('#!') ||
        (format && format !== 'commonjs')) {
      return orig.call(this, content, filename, format);
    }
    const key = crypto.createHash('sha1').update(filename).update('\0').update(content).digest('hex');
    const file = path.join(dir, `${key}.bin`);
    let cachedData;
    try {
      cachedData = fs.readFileSync(file);
    } catch { /* no entry */ }
    const t = performance.now();
    const script = new vm.Script(Module.wrap(content), {
      filename,
      cachedData,
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    stats.compileMs += performance.now() - t;
    stats.files++;
    if (!cachedData) stats.misses++;
    else if (script.cachedDataRejected) stats.rejected++;
    else stats.hits++;
    scripts.set(file, script);
    const fn = script.runInThisContext({ displayErrors: true });
    // The require Node would pass, bound to this module.
    const mod = this;
    const require = (id) => mod.require(id);
    require.resolve = (request, options) => Module._resolveFilename(request, mod, false, options);
    require.resolve.paths = (request) => Module._resolveLookupPaths(request, mod);
    require.main = process.mainModule;
    require.extensions = Module._extensions;
    require.cache = Module._cache;
    return fn.call(mod.exports, mod.exports, require, mod, filename, path.dirname(filename));
  };

  globalThis.__codeCache = {
    stats,
    // Writes the cache of every script compiled so far, lazily compiled
    // functions included. Returns { files, mb, ms }.
    save() {
      const t = performance.now();
      let bytes = 0;
      for (const [file, script] of scripts) {
        const data = script.createCachedData();
        bytes += data.length;
        fs.writeFileSync(file, data);
      }
      return { files: scripts.size, mb: Math.round(bytes / 2 ** 20 * 10) / 10, ms: Math.round(performance.now() - t) };
    },
  };
}
