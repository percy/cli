import os from 'os';
import { createHmac, randomBytes } from 'crypto';
import command from '@percy/cli-command';
import logger from '@percy/logger';
import start from './start.js';
import stop from './stop.js';
import ping from './ping.js';
import replay from './replay.js';
import { waitForTimeout } from '@percy/client/utils';
import { yieldTo } from '@percy/cli-command/utils';
import { findBaselineProvider, maybeSeedBaseline } from './baseline.js';

// Where SDKs are sent when no server of this run can be used. No local process can answer it:
// `.invalid` is reserved never to resolve (RFC 6761), and the trailing dot stops a DNS search
// domain being appended. Any port on localhost can be taken by an unprivileged process on macOS,
// and port 0 is read as "no port" (port 80) by some HTTP clients. SDKs fail the lookup at once and
// take their "Percy is not running" path. An unset address would not do: SDKs default to
// localhost:5338, the port this guards.
const UNREACHABLE_ADDRESS = 'http://percy-server-unavailable.invalid.:5338';

// how long the check of a server already on the port may take in all
const EXISTING_SERVER_DEADLINE = 5000;

// the format `percy exec:start` accepts for PERCY_SERVER_TOKEN
const SERVER_TOKEN_PATTERN = /^[\x21-\x7e]{32,}$/;

// Asks the server already listening at `address` for its healthcheck. With a token, the server
// must prove it holds that token (an HMAC of a fresh nonce) to be used. Without one, a server
// that answers as a Percy server is used, as before this check existed, with a warning.
// Resolves to { verified } for a server to use, or null.
async function checkExistingServer(address, token, log) {
  let { default: http } = await import('http');
  let nonce = randomBytes(32).toString('hex');

  // settles once: on the full response, on any error or abort, or at the deadline. The deadline
  // covers the whole probe, since a socket timeout only measures inactivity and a listener that
  // keeps sending could hold the command back forever
  let res = await new Promise(resolve => {
    let req;
    let settle = value => {
      clearTimeout(deadline);
      req.destroy();
      resolve(value);
    };
    let fail = () => settle(null);
    let deadline = setTimeout(fail, EXISTING_SERVER_DEADLINE);

    req = http.get(new URL('/percy/healthcheck', address), {
      headers: { 'X-Percy-Nonce': nonce }
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => (body += chunk));
      res.on('end', () => settle({ status: res.statusCode, headers: res.headers, body }));
      res.on('aborted', fail).on('error', fail);
    });
    req.on('error', fail);
  });

  let percyServer = res?.status === 200 && !!res.headers['x-percy-core-version'] &&
    (() => { try { return JSON.parse(res.body).success === true; } catch { return false; } })();
  if (!percyServer) return null;

  if (token) {
    let proof = createHmac('sha256', token).update(nonce).digest('hex');
    if (res.headers['x-percy-proof'] === proof) {
      log.info(`Using the Percy server already running at ${address}`);
      return { verified: true };
    }

    log.warn(`The server at ${address} did not prove it holds PERCY_SERVER_TOKEN, so it is not used`);
    return null;
  }

  log.warn(`Using the Percy server already running at ${address}. It could not be verified: ` +
    'to verify it, set the same PERCY_SERVER_TOKEN for `percy exec:start` and this command');
  return { verified: false };
}

export const exec = command('exec', {
  description: 'Start and stop Percy around a supplied command',
  usage: '[options] [--] <command>',
  commands: [start, stop, ping, replay],

  flags: [{
    name: 'parallel',
    description: 'Marks the build as one of many parallel builds',
    parse: () => !!(process.env.PERCY_PARALLEL_TOTAL ||= '-1')
  }, {
    name: 'partial',
    description: 'Marks the build as a partial build',
    parse: () => !!(process.env.PERCY_PARTIAL_BUILD ||= '1')
  }, {
    name: 'archive-dir',
    description: 'Save snapshot data to an archive directory for deferred upload',
    percyrc: 'percy.archiveDir',
    type: 'string',
    group: 'Percy'
  }, {
    name: 'testing',
    percyrc: 'testing',
    hidden: true
  }],

  examples: [
    '$0 -- echo "percy is running around this echo command"',
    '$0 -- yarn test'
  ],

  loose: [
    'Warning: Missing command separator (--),',
    'some command options may not work as expected'
  ].join(' '),

  percy: {
    server: true,
    projectType: 'web'
  }
}, async function*({ flags, argv, env, percy, log, exit, shutdown }) {
  let [command, ...args] = argv;

  // command is required
  if (!command) {
    log.error("You must supply a command to run after '--'");
    log.info('Example:');
    log.info('  $ percy exec -- npm test');
    exit(1, '', false);
  }

  // verify the provided command exists
  let { default: which } = await import('which');

  if (!which.sync(command, { nothrow: true })) {
    exit(127, `Command not found "${command}"`, false);
  }

  // a token from an enclosing `percy exec` or one given to `percy exec:start`, held by any server
  // already running for this run
  let inheritedToken = SERVER_TOKEN_PATTERN.test(env.PERCY_SERVER_TOKEN ?? '') ? env.PERCY_SERVER_TOKEN : null;
  // a secret for this run only, which lets SDKs verify that the server they reach is ours
  let serverToken = randomBytes(32).toString('hex');

  // attempt to start percy if enabled
  if (!percy) {
    log.warn('Percy is disabled');
  } else {
    try {
      // Skip this for app because they are triggered as app:exec
      // Remove this once they move to exec command as well
      if (percy.projectType !== 'app') {
        percy.projectType = percy.client.tokenType();
        percy.skipDiscovery = percy.shouldSkipAssetDiscovery(percy.projectType);
      } else {
        log.debug('Skipping percy project attribute calculation');
      }

      // Drop-in baseline seeding: when an installed SDK declares a baseline provider and the
      // Percy project is empty, committed baseline screenshots are uploaded as an auto-approved
      // build #1 before the head build starts. Never throws. Automate projects get the head-build
      // source tag only — their captures happen on the remote BrowserStack browser, so committed
      // local screenshots can never pair with them and the baseline comes from the first run.
      if (['web', 'app', 'automate'].includes(percy.projectType)) {
        let provider = await findBaselineProvider({ log });

        if (provider) {
          // Tag the head build so the API can key drop-in behavior on its source.
          if (provider.buildSource && !process.env.PERCY_BUILD_SOURCE) {
            process.env.PERCY_BUILD_SOURCE = provider.buildSource;
          }
          // yieldTo keeps the runner tick-responsive — a bare yield would make the up-to-10min
          // seed wait the one place Ctrl-C can't unwind until the promise settles.
          yield* yieldTo(maybeSeedBaseline(percy, provider, { log }));
        }
      }

      // the server listens during start, so it needs the token beforehand
      percy.serverToken = serverToken;
      yield* percy.yield.start();
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      log.warn('Skipping visual tests');
      log.error(error);
    }
  }

  // provide SDKs with useful env vars
  let existing = percy && percy.readyState !== 1 &&
    await checkExistingServer(percy.address(), inheritedToken, log);

  // a fallback an earlier failed run in this process left behind is not the user's own setting
  if (env.PERCY_CLI_API === UNREACHABLE_ADDRESS) delete env.PERCY_CLI_API;

  if (percy?.readyState === 1) {
    env.PERCY_SERVER_ADDRESS = percy.address();
    env.PERCY_SERVER_TOKEN = serverToken;
  } else if (existing) {
    // another Percy server for this run already holds the port, such as one from `percy exec:start`
    // or an enclosing `percy exec`: send SDKs to it, as before, with the token it holds, if any
    env.PERCY_SERVER_ADDRESS = percy.address();
    if (existing.verified) env.PERCY_SERVER_TOKEN = inheritedToken;
    else delete env.PERCY_SERVER_TOKEN;
  } else {
    // no server of ours holds the port, so never send SDKs to it (some only read PERCY_CLI_API)
    env.PERCY_SERVER_ADDRESS = UNREACHABLE_ADDRESS;
    env.PERCY_CLI_API ||= UNREACHABLE_ADDRESS;
    env.PERCY_SERVER_TOKEN = serverToken;
  }

  env.PERCY_BUILD_ID = percy?.build?.id;
  env.PERCY_BUILD_URL = percy?.build?.url;
  env.PERCY_LOGLEVEL = log.loglevel();

  // run the provided command
  log.info(`Running "${[command, ...args].join(' ')}"`);
  let [status, error] = yield* spawn(command, args, percy);

  // stop percy if running. When the spawn child was signaled
  // (error.signal truthy from cross-spawn), respect the
  // graceful drain budget exposed via ctx.shutdown; otherwise, the
  // legacy "force-stop on any error" rule still applies.
  let force = error?.signal ? !!shutdown?.forced : !!error;
  await percy?.stop(force);

  log.info(`Command "${[command, ...args].join(' ')}" exited with status: ${status}`);
  // forward any returned status code
  if (status) exit(status, error, false);

  // force exit post timeout
  await waitForTimeout(10000);
  process.exit(status);
});

// Spawn a command with cross-spawn and return an array containing the resulting status code along
// with any error encountered while running. Uses a generator pattern to handle interrupt signals.
async function* spawn(cmd, args, percy) {
  let { default: crossSpawn } = await import('cross-spawn');
  let proc, closed, error;
  const cilog = logger('ci');

  try {
    proc = crossSpawn(cmd, args, { stdio: 'pipe' });
    // Writing stdout of proc to process
    if (proc.stdout) {
      proc.stdout.on('data', (data) => {
        process.stdout.write(`${data}`);
      });
    }
    // Piping proc sdtin to process
    process.stdin.pipe(proc.stdin);

    if (proc.stderr) {
      proc.stderr.on('data', (data) => {
        const message = data.toString();
        let entry = { message, timestamp: Date.now(), type: 'ci' };
        // only collect logs if percy was enabled
        if (percy) cilog.error(entry);
        process.stderr.write(`${data}`);
      });
    }

    // wake the current wait as soon as the child errors or closes. A child killed by a signal
    // closes with a null code, so report it the way shells do (128 + signal number); `| 0`
    // keeps an unmapped signal at a non-zero 128 rather than NaN
    let done = false;
    let wake;

    proc.on('error', err => {
      done = true;
      error = err;
      wake();
    });

    proc.on('close', (code, signal) => {
      done = true;
      closed = code ?? 128 + (os.constants.signals[signal] | 0);
      wake();
    });

    // run until an event is triggered. Waiting on the exit event rather than spinning on
    // setImmediate keeps an idle child from costing a CPU core (percy/cli#2460), and the
    // periodic wake lets an abort signal interrupt the generator promptly. Each tick waits on
    // a fresh promise: racing one long-lived exit promise would retain a reaction per tick.
    /* eslint-disable-next-line no-unmodified-loop-condition */
    while (!done) {
      let timer;

      try {
        yield new Promise(resolve => {
          wake = resolve;
          timer = setTimeout(resolve, 100);
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (error) throw error;
    return [closed];
  } catch (err) {
    if (!err.signal) return [1, err];
    proc.kill(err.signal);
    return [0, err];
  }
}

export default exec;
