/* eslint-disable import/no-extraneous-dependencies */
import fs from 'fs';
import url from 'url';
import path from 'path';
import cp from 'child_process';
import parse from 'yargs-parser';
import colors from 'colors/safe.js';

const cwd = process.cwd();
const filename = url.fileURLToPath(import.meta.url);

process.env.NODE_ENV = 'test';

// borrow yargs-parser to process command arguments
const argv = parse(process.argv.slice(2), {
  configuration: { 'strip-aliased': true },
  alias: { node: 'n', browsers: 'b', coverage: 'c', reporter: 'r', watch: 'w' },
  boolean: ['node', 'browsers', 'coverage', 'watch'],
  array: ['karma.browsers', 'karma.reporters'],
  string: ['reporter']
});

// promisified child_process util
function child(type, cmd, args, options) {
  if (type === 'exec') {
    // convert exec args to spawn args for better stdio handling
    [type, cmd, args, options] = cmd.split(' ').reduce((args, word) => (
      args[1] ? args[2].push(word) : (args[1] = word)
    ) && args, ['spawn', '', [], args]);
  }

  options = { stdio: 'inherit', ...options };
  args = args.filter(Boolean);

  return new Promise((resolve, reject) => {
    cp[type](cmd, args, options)
      .on('exit', exitCode => exitCode
        ? reject(Object.assign(new Error(`EEXIT ${exitCode}`), { exitCode }))
        : resolve())
      .on('error', reject);
  });
}

// util to turn a flags object into an array of flag strings and possible values
function flagify(flags, prefix = '', args = []) {
  return Object.entries(flags).reduce((args, [key, val]) => {
    let push = (f, ...v) => args.includes(f) ? args : args.push(f, ...v);
    key = key.replace(/([a-z])([A-Z])/g, (_, l, u) => `${l}-${u.toLowerCase()}`);

    for (let v of [].concat(val)) {
      if (typeof v === 'object') {
        flagify(v, `${prefix}${key}.`, args);
      } else if (typeof v === 'boolean') {
        push(`--${v ? '' : 'no-'}${prefix}${key}`);
      } else if (v) {
        push(`--${prefix}${key}`, v);
      }
    }

    return args;
  }, args);
}

// main program
async function main({
  node,
  browsers,
  coverage,
  reporter,
  karma: karmaArgs
} = argv) {
  // determine arg defaults based on package.json values
  let pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json')));
  let testNode = node != null ? node : (!browsers && pkg.main !== pkg.browser);
  let testBrowsers = browsers != null ? browsers : (!node && pkg.browser);

  if (coverage) {
    // $ rm -rf <cwd>/.nyc_output <cwd>/coverage &&
    //   nyc --silent --no-clean node <root>/test.js ... &&
    //   nyc report --reporter <reporter>
    let flags = flagify({ node, browsers });
    let nycbin = path.resolve(filename, '../../node_modules/.bin/nyc');

    for (let dir of ['.nyc_output', 'coverage']) {
      await fs.promises.rm(path.join(cwd, dir), { recursive: true, force: true });
    }

    await child('spawn', nycbin, ['--silent', '--no-clean', 'node', filename, ...flags]);

    // an empty report passes every threshold, so a test loader that stopped instrumenting the
    // source would go unnoticed
    let output = path.join(cwd, '.nyc_output');
    let covered = fs.readdirSync(output, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .some(entry => Object.keys(JSON.parse(fs.readFileSync(`${output}/${entry.name}`))).length);
    if (!covered) throw new Error('No coverage was collected; the source files were not instrumented');

    await child('spawn', nycbin, ['report', '--check-coverage', ...flagify({ reporter })]);
  } else if (!process.send) {
    // test runners assume they have control over the entire process, so give them each forks
    let flags = flagify({ coverage, karma: karmaArgs });
    let hooks = url.pathToFileURL(path.resolve(filename, '../register-hooks.mjs')).href;
    let opts = { execArgv: ['--import', hooks, ...process.execArgv] };

    if (testNode) {
      await child('fork', filename, ['--node', ...flags], opts);
      process.stdout.write('\n');
    }

    if (testBrowsers) {
      await child('fork', filename, ['--browsers', ...flags], opts);
      process.stdout.write('\n');
    }
  } else if (testNode) {
    // $ jasmine <cwd>/test/**/*.test.js --config <config>
    let { default: Jasmine } = await import('jasmine');
    let { SpecReporter } = await import('jasmine-spec-reporter');
    let jasmine = new Jasmine();

    jasmine.loadConfig({
      spec_dir: 'test',
      // CLI_TEST_SPEC_FILES (comma-separated globs under test/) narrows a run to
      // a subset, e.g. a CI leg that only exercises one optional-dependency path.
      spec_files: process.env.CLI_TEST_SPEC_FILES
        ? process.env.CLI_TEST_SPEC_FILES.split(',')
        : ['**/*.test.js'],
      requires: [path.resolve(filename, '../babel-register.cjs')],
      helpers: [path.resolve(filename, '../test-helpers.js')],
      random: false
    });

    jasmine.clearReporters();
    jasmine.addReporter(new SpecReporter({
      spec: {
        displayPending: true
      },
      summary: {
        displayPending: false,
        displayStacktrace: 'pretty'
      }
    }));

    // Spec-level retry support for flaky environments (notably Windows CI,
    // where ~1 spec out of 1000+ flakes per run on browser/server timing).
    // When CLI_TEST_FAILURES_FILE is set we record every failed spec name;
    // a follow-up run with CLI_TEST_ONLY_FAILED=1 re-runs only those specs,
    // turning a ~60-min full-suite retry into a few seconds. See PER-9011.
    // NB: these env vars are intentionally NOT prefixed with PERCY_ so they do
    // not leak into env-audit / Percy-env detection tests (cli-doctor).
    let failuresFile = process.env.CLI_TEST_FAILURES_FILE;
    let onlyFailed = process.env.CLI_TEST_ONLY_FAILED === '1';
    let priorFailures = [];

    if (onlyFailed && failuresFile && fs.existsSync(failuresFile)) {
      try { priorFailures = JSON.parse(fs.readFileSync(failuresFile, 'utf8')); } catch { /* treated as no recorded failures below */ }
    }

    // A retry was requested but the previous run recorded no failed specs. That
    // means the failure was not a flaky spec (e.g. a coverage-threshold failure
    // or a crash) -- re-running a subset would mask it, so preserve the failure.
    if (onlyFailed && !priorFailures.length) {
      console.log(colors.yellow('No recorded spec failures to retry — preserving the previous failure.'));
      process.exit(1);
    }

    if (onlyFailed) {
      let retrySet = new Set(priorFailures);
      jasmine.env.configure({ specFilter: spec => retrySet.has(spec.getFullName()) });
      console.log(colors.yellow(`Re-running ${priorFailures.length} previously-failed spec(s)...\n`));
    }

    let failures = [];
    jasmine.addReporter({
      specDone: result => result.status === 'failed' && failures.push(result.fullName)
    });

    console.log(colors.magenta('Running node tests...\n'));

    // manage the exit code ourselves so failures can be persisted first
    jasmine.exitOnCompletion = false;
    let result;

    try {
      result = await jasmine.execute();
    } finally {
      if (failuresFile) {
        try { fs.writeFileSync(failuresFile, JSON.stringify(failures)); } catch { /* best-effort */ }
      }
    }

    // When re-running only previously-failed specs, jasmine reports the run as
    // "incomplete" (the rest are intentionally skipped) — so success here means
    // the targeted specs passed, i.e. no new failures. A normal full run keeps
    // jasmine's strict status (incomplete/failed both count as failure).
    let passed = onlyFailed
      ? failures.length === 0
      : (result ? result.overallStatus === 'passed' : failures.length === 0);

    process.exit(passed ? 0 : 1);
  } else if (testBrowsers) {
    // $ karma start --config <root>/karma.config.js
    let { default: Karma } = await import('karma');
    let { Server: KarmaServer, config: { parseConfig } } = Karma;

    let configFile = path.resolve(filename, '../../karma.config.cjs');
    let karma = new KarmaServer(await parseConfig(configFile, karmaArgs, {
      promiseConfig: true,
      throwErrors: true
    }));

    // attach any karma hooks
    if (pkg.karma) {
      for (let [event, exec] of Object.entries(pkg.karma)) {
        karma.on(event, () => child('exec', exec));
      }
    }

    // collect coverage for nyc here rather than use a karma plugin
    let { default: istcov } = await import('istanbul-lib-coverage');
    let cov = istcov.createCoverageMap();

    karma.on('browser_complete', (b, r) => r && cov.merge(r.coverage));
    karma.on('run_complete', () => (global.__coverage__ = cov.toJSON()));

    console.log(colors.magenta('Running browser tests...'));
    await karma.start();
  }
}

// handle errors
function handleError(err) {
  if (!err.exitCode) console.error(err);
  if (!argv.watch) process.exit(err.exitCode || 1);
}

// run everything and maybe watch for changes
main().catch(handleError).then(() => argv.watch && (
  import('./watch').then(w => w.watch(() => main().catch(handleError)))
));
