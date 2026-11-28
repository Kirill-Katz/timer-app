const { readFileSync, existsSync } = require('node:fs');
const { resolve, dirname } = require('node:path');
const { createRequire } = require('node:module');
const ts = require('typescript');

// Compile the actual service modules in-memory. Each test gets isolated module
// state while using real Dexie transactions against fake-indexeddb.
module.exports = function createLoader(mocks = {}, globals = {}) {
  const cache = new Map();
  return function load(path) {
    const filename = resolve(__dirname, '../..', path);
    if (Object.hasOwn(mocks, filename)) return mocks[filename];
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} };
    cache.set(filename, module);
    const source = readFileSync(filename, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
      }
    });
    const nativeRequire = createRequire(filename);
    const requireModule = (name) => {
      if (name.startsWith('.')) {
        const relative = resolve(dirname(filename), name);
        if (existsSync(`${relative}.ts`)) return load(`${relative}.ts`);
      }
      return nativeRequire(name);
    };
    new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(
      requireModule, module, module.exports, ...Object.values(globals)
    );
    return module.exports;
  };
};
