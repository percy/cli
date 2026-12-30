import fs from 'fs';
import os from 'os';
import url from 'url';
import path from 'path';
import Module from 'module';

// Reset various global @percy/config internals for testing
export async function resetPercyConfig(all) {
  // aliased to src during tests
  let { clearMigrations } = await import('../dist/migrate.js');
  let { resetSchema } = await import('../dist/validate.js');
  let { cache } = await import('../dist/load.js');
  if (all) clearMigrations();
  if (all) resetSchema();
  cache.clear();
}

// When mocking fs, these classes should not be spied on
const FS_CLASSES = [
  'Stats', 'Dirent',
  'StatWatcher', 'FSWatcher',
  'ReadStream', 'WriteStream'
];

// Used to bypass mocking internal package files
const INTERNAL_FILE_REG = new RegExp(
  '(/|\\\\)(packages)\\1((?:(?!\\1).)+?)\\1' +
    '(src|dist|test|package\\.json)(\\1|$)'
);

// Used to mock javascript modules
const JS_FILE_REG = /\.(c|m)?js$/;

// Mock and spy on fs methods using an in-memory filesystem
export async function mockfs({
  // set `true` to allow mocking files within `node_modules` (may cause dynamic import issues)
  $modules = false,
  // list of filepaths or function matchers to allow direct access to the real filesystem
  $bypass = [],
  // initial flat map of files and/or directories to create
  ...initial
} = {}) {
  let memfs = await import('memfs');
  let vol = new memfs.Volume();

  // automatically cleanup mock imports
  global.__MOCK_IMPORTS__?.clear();

  // when .js files are created, also mock the module for importing
  spyOn(vol, 'writeFileSync').and.callFake((...args) => {
    if (JS_FILE_REG.test(args[0])) mockFileModule(...args);
    return vol.writeFileSync.and.originalFn.apply(vol, args);
  });

  // initial volume contents include the cwd and tmpdir
  vol.fromJSON({
    [process.cwd()]: null,
    [os.tmpdir()]: null,
    ...initial
  });

  let bypass = [
    // The harness scratch dir (mock manifest + materialised mock modules) must
    // reach the real filesystem: it is the only channel the off-thread ESM
    // hooks worker can read on Node >=18.19/20. Same rationale as the ~/.percy
    // bypass in @percy/core's helpers — infrastructure, not fixture data.
    p => {
      let dir = global.__MOCK_IMPORTS__?.__dir__;
      return !!dir && typeof p === 'string' && p.startsWith(dir);
    },
    // bypass babel config for runtime registration
    path.resolve(url.fileURLToPath(import.meta.url), '../../../../babel.config.cjs'),
    // bypass descriptors that don't exist in the current volume
    p => typeof p === 'number' && !vol.fds[p],
    // bypass node_modules by default to avoid dynamic import issues
    p => !$modules && p.includes?.('node_modules'),
    // bypass internal package files to avoid dynamic import issues
    p => p.match?.(INTERNAL_FILE_REG) && !vol.existsSync(p),
    // additional bypass matches
    ...$bypass
  ];

  // spies on fs methods and calls in-memory methods unless bypassed
  let installFakes = (og, fake) => {
    for (let k in og) {
      if (k in fake && typeof og[k] === 'function' && !FS_CLASSES.includes(k)) {
        spyOn(og, k).and.callFake((...args) => {
          // Node reads some modules with a file URL, while bypasses only match paths
          let [file, ...rest] = args;
          if (file instanceof URL) file = url.fileURLToPath(file);

          return bypass.some(p => (
            typeof p === 'function' ? p(file, ...rest) : (p === file)
          )) ? og[k].and.originalFn(...args) : fake[k](...args);
        });
      }
    }
  };

  // mock and install fs methods using the in-memory filesystem
  let mock = memfs.createFsFromVolume(vol);
  installFakes(fs.promises, mock.promises);
  installFakes(fs, mock);

  // allow tests access to the in-memory filesystem
  fs.$bypass = bypass;
  fs.$vol = vol;
  return vol;
}

// Mock module loading to avoid node using internal C++ fs bindings
function mockFileModule(filepath, content = '') {
  // Node >=18.19/20 runs ESM module hooks on a dedicated worker thread, which
  // cannot read this in-memory volume. Hand the module to the harness so it can
  // keep a real on-disk copy for the hooks to resolve. No-op when the harness
  // is absent (e.g. an SDK importing these helpers without our loader).
  global.__MOCK_IMPORTS__?.__materialize__?.(path.resolve(filepath), content);

  // match on the requested file only; Node adds arguments to these internals between versions
  if (!jasmine.isSpy(Module._load)) {
    let mocks = new Map();
    let find = request => typeof request === 'string' && [...mocks.values()].reverse()
      .find(({ filename: fp }) => path.resolve(request) === fp ||
        fp.endsWith(path.join('node_modules', request)));

    spyOn(Module, '_load').and.callFake((request, ...args) => {
      let mock = find(request);
      return mock ? mock.load() : Module._load.and.originalFn.call(Module, request, ...args);
    });

    spyOn(Module, '_resolveFilename').and.callFake((request, ...args) => (
      find(request)?.filename ??
        Module._resolveFilename.and.originalFn.call(Module, request, ...args)
    ));

    Module._load.mocks = mocks;
  }

  let mod = new Module();
  let filename = mod.filename = path.resolve(filepath);

  // delete first so that the latest mock is always the last entry
  Module._load.mocks.delete(filename);
  Module._load.mocks.set(filename, {
    filename,
    load: () => {
      mod.loaded = mod.loaded || (mod._compile(content, filename), true);
      return mod.exports;
    }
  });
}

// export fs for convenience
export { fs };
