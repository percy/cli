import { createRequire } from 'module';
import logger from '@percy/logger';

// snyk-nodejs-lockfile-parser is a CommonJS optional peer dependency: 2.10.4 requires
// Node ^20.19 / ^22.13 / >=24 (later 2.x releases need >=22) and pulls in
// deprecated lodash.* packages, so it is not installed with the CLI. Projects
// that want IntelliStory lockfile diffing install it themselves. We defer the require to call time so importing this module never
// throws when it is missing or the Node version is too old. Cached on
// first successful load so the require only resolves once per process.
// Bound to a non-`require` name on purpose: when this ESM file is transpiled to
// CommonJS for the packaged binary, naming it `require` collides with two Babel
// transforms at once — preset-env renames the local `require` to `_require`, and
// transform-import-meta expands `import.meta.url` into a `require('url')` call
// that gets renamed to `_require` too, producing `_require(...)` inside its own
// initializer (TypeError: _require is not a function). See PER intelliStory binary.
const cjsRequire = createRequire(import.meta.url);
let _snykModule;
/* istanbul ignore next: snyk-backed path — the parser requires Node >=20.19 while
   CI runs the suite on Node 14, so these lines can't execute there; they're
   exercised by the describeSnyk tests on Node >=18 */
function loadSnyk() {
  if (_snykModule) return _snykModule;
  try {
    _snykModule = cjsRequire('snyk-nodejs-lockfile-parser');
    return _snykModule;
  } catch (e) {
    const err = new Error(`snyk-nodejs-lockfile-parser is not available (install snyk-nodejs-lockfile-parser@2.10.4 (Node ^20.19, ^22.13 or >=24; later 2.x releases need Node >=22) to enable lockfile diffing): ${e.message}`);
    err.code = 'SNYK_LOCKFILE_PARSER_UNAVAILABLE';
    throw err;
  }
}

const TYPE_KEY_BY_FILENAME = {
  'package-lock.json': 'npm',
  'yarn.lock': 'yarn',
  'pnpm-lock.yaml': 'pnpm'
};

/* istanbul ignore next */
function flattenPkgTree(tree) {
  const out = new Map();
  const walk = node => {
    if (!node?.dependencies) return;
    for (const [name, child] of Object.entries(node.dependencies)) {
      if (!out.has(name)) out.set(name, child.version);
      walk(child);
    }
  };
  walk(tree);
  return out;
}

/* istanbul ignore next */
function topLevelDeps(packageJsonContents) {
  try {
    const pkg = JSON.parse(packageJsonContents);
    return {
      ...(pkg.dependencies || {}),
      ...(pkg.peerDependencies || {})
    };
  } catch {
    return {};
  }
}

export async function diffLockfileDeps({ packageJson, oldPackageJson, oldLockfile, newLockfile, lockfileType }) {
  const log = logger('storybook:intelliStory:lockfile');

  const typeKey = TYPE_KEY_BY_FILENAME[lockfileType];
  /* istanbul ignore else */
  if (!typeKey) {
    throw new Error(`Unsupported lockfile type: ${lockfileType}`);
  }

  /* istanbul ignore next */
  return resolveAffectedDeps({ packageJson, oldPackageJson, oldLockfile, newLockfile, typeKey, log });
}

/* istanbul ignore next */
async function resolveAffectedDeps({ packageJson, oldPackageJson, oldLockfile, newLockfile, typeKey, log }) {
  const { buildDepTree, LockfileType } = loadSnyk();
  const type = LockfileType[typeKey];

  let oldTree;
  try {
    log.debug('buildDepTree: parsing OLD lockfile...');
    oldTree = await buildDepTree(oldPackageJson, oldLockfile, true, type);
    log.debug('buildDepTree: OLD lockfile parsed successfully');
  } catch (e) {
    log.warn(`buildDepTree: OLD lockfile failed to parse: ${e.message}`);
    throw e;
  }

  let newTree;
  try {
    log.debug('buildDepTree: parsing NEW lockfile...');
    newTree = await buildDepTree(packageJson, newLockfile, true, type);
    log.debug('buildDepTree: NEW lockfile parsed successfully');
  } catch (e) {
    log.warn(`buildDepTree: NEW lockfile failed to parse: ${e.message}`);
    throw e;
  }

  const oldPkgs = flattenPkgTree(oldTree);
  const newPkgs = flattenPkgTree(newTree);

  const oldTopLevel = topLevelDeps(oldPackageJson);
  const newTopLevel = topLevelDeps(packageJson);
  const topLevelNames = new Set([...Object.keys(oldTopLevel), ...Object.keys(newTopLevel)]);

  const affected = new Set();
  for (const [name, version] of newPkgs) {
    if (!topLevelNames.has(name)) continue;
    if (!oldPkgs.has(name) || oldPkgs.get(name) !== version) affected.add(name);
  }
  for (const [name] of oldPkgs) {
    if (!topLevelNames.has(name)) continue;
    if (!newPkgs.has(name)) affected.add(name);
  }

  for (const name of topLevelNames) {
    if (oldTopLevel[name] !== newTopLevel[name]) affected.add(name);
  }

  return [...affected];
}
