import fs from 'fs';
import { createHmac } from 'crypto';
import path from 'path';
import { logger, api, setupTest, createTestServer } from '@percy/cli-command/test/helpers';
import exec from '@percy/cli-exec';
describe('percy exec', () => {
  beforeEach(async () => {
    process.env.PERCY_TOKEN = '<<PERCY_TOKEN>>';
    // due to lot of start calls, it slows spec to finish
    // therefore disabling it
    process.env.PERCY_DISABLE_SYSTEM_MONITORING = 'true';
    process.env.PERCY_FORCE_PKG_VALUE = JSON.stringify({ name: '@percy/client', version: '1.0.0' });
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 25000;
    await setupTest();

    let { default: which } = await import('which');
    spyOn(which, 'sync').and.callFake(c => c);
    spyOn(process, 'exit').and.callFake(c => c);
    process.env.PERCY_CLIENT_ERROR_LOGS = false;

    // Ensure global.__MOCK_IMPORTS__ is defined
    global.__MOCK_IMPORTS__ = global.__MOCK_IMPORTS__ || new Map();
  });

  afterEach(() => {
    delete process.env.PERCY_TOKEN;
    delete process.env.PERCY_FORCE_PKG_VALUE;
    delete process.env.PERCY_ENABLE;
    delete process.env.PERCY_BUILD_ID;
    delete process.env.PERCY_PARALLEL_TOTAL;
    delete process.env.PERCY_PARTIAL_BUILD;
    delete process.env.PERCY_CLIENT_ERROR_LOGS;
    delete process.env.PERCY_DISABLE_SYSTEM_MONITORING;
    // exec writes these into its own environment for the command
    delete process.env.PERCY_SERVER_ADDRESS;
    delete process.env.PERCY_CLI_API;
    delete process.env.PERCY_SERVER_TOKEN;
  });

  describe('projectType is app', () => {
    const type = exec.definition.percy.projectType;
    const logInfo = logger.loglevel();

    beforeEach(() => {
      exec.definition.percy.projectType = 'app';
      logger.loglevel('debug');
      process.env.PERCY_LOGLEVEL = 'debug';
    });

    afterEach(() => {
      exec.definition.percy.projectType = type;
      logger.loglevel(logInfo);
      logger.reset(true);
      delete process.env.PERCY_LOGLEVEL;
    });

    it('does not call override function', async () => {
      await exec(['--', 'node', '--eval', '']);
      expect(logger.stderr).toEqual(
        jasmine.arrayContaining([
          '[percy:cli] Skipping percy project attribute calculation'
        ])
      );
    });
  });

  describe('with a baseline provider installed', () => {
    // A real package in this package's node_modules, discovered by the provider walk.
    const providerRoot = path.join(process.cwd(), 'node_modules', '@percy', 'exec-test-baseline-provider');

    beforeEach(async () => {
      await fs.promises.mkdir(providerRoot, { recursive: true });
      await fs.promises.writeFile(path.join(providerRoot, 'package.json'), JSON.stringify({
        name: '@percy/exec-test-baseline-provider',
        '@percy/cli': { baselineProvider: 'provider.cjs' }
      }));
      await fs.promises.writeFile(path.join(providerRoot, 'provider.cjs'), [
        'module.exports = {',
        "  buildSource: 'playwright-dropin',",
        '  discoverBaselines: async () => ({ baselines: [] })',
        '};'
      ].join('\n'));
    });

    afterEach(async () => {
      await fs.promises.rm(providerRoot, { recursive: true, force: true });
      delete process.env.PERCY_BUILD_SOURCE;
    });

    it('tags the head build source and skips seeding when no baselines are found', async () => {
      await exec(['--', 'node', '--eval', '']);

      expect(process.env.PERCY_BUILD_SOURCE).toBe('playwright-dropin');
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Percy has started!'
      ]));
    });

    it('preserves a user-set PERCY_BUILD_SOURCE', async () => {
      process.env.PERCY_BUILD_SOURCE = 'playwright-dropin-baseline';

      await exec(['--', 'node', '--eval', '']);

      expect(process.env.PERCY_BUILD_SOURCE).toBe('playwright-dropin-baseline');
    });

    it('tags the head build source for an automate token but never seeds', async () => {
      process.env.PERCY_TOKEN = 'auto_PERCY_TOKEN'; // tokenType() -> automate
      let prevLevel = logger.loglevel();
      logger.loglevel('debug');
      process.env.PERCY_LOGLEVEL = 'debug';

      try {
        await exec(['--', 'node', '--eval', '']);
      } finally {
        logger.loglevel(prevLevel);
        delete process.env.PERCY_LOGLEVEL;
      }

      // Automate drop-in head builds still carry the source tag (API telemetry keys on it)...
      expect(process.env.PERCY_BUILD_SOURCE).toBe('playwright-dropin');
      // ...but nothing is seeded — remote captures can never pair with committed local files.
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/baseline seeding does not apply/)
      ]));
    });

    it('skips provider discovery entirely for unsupported token types', async () => {
      process.env.PERCY_TOKEN = 'ss_PERCY_TOKEN'; // tokenType() -> generic

      await exec(['--', 'node', '--eval', '']);

      expect(process.env.PERCY_BUILD_SOURCE).toBeUndefined();
    });
  });

  it('logs an error when no command is provided', async () => {
    await expectAsync(exec()).toBeRejected();

    expect(logger.stderr).toEqual([
      "[percy] You must supply a command to run after '--'"
    ]);
    expect(logger.stdout).toEqual([
      '[percy] Example:',
      '[percy]   $ percy exec -- npm test'
    ]);
  });

  it('logs an error when the command cannot be found', async () => {
    let { default: which } = await import('which');
    which.sync.and.returnValue(null);

    await expectAsync(exec(['--', 'foobar'])).toBeRejected();

    expect(logger.stdout).toEqual([]);
    expect(logger.stderr).toEqual([
      '[percy] Error: Command not found "foobar"'
    ]);
  });

  it('starts and stops the percy process around the command', async () => {
    await exec(['--', 'node', '--eval', '']);

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));

    expect(logger.stdout).toEqual([
      '[percy] Percy has started!',
      '[percy] Running "node --eval "',
      '[percy] Finalized build #1: https://percy.io/test/test/123',
      "[percy] Build's CLI logs sent successfully. Please share this log ID with Percy team in case of any issues - random_sha",
      '[percy] Command "node --eval " exited with status: 0'
    ]);
  });

  it('sets the parallel total when the --parallel flag is provided', async () => {
    expect(process.env.PERCY_PARALLEL_TOTAL).toBeUndefined();
    await exec(['--parallel', '--', 'node', '--eval', '']);
    expect(process.env.PERCY_PARALLEL_TOTAL).toBe('-1');
  });

  it('sets the partial env var when the --partial flag is provided', async () => {
    expect(process.env.PERCY_PARTIAL_BUILD).toBeUndefined();
    await exec(['--partial', '--', 'node', '--eval', '']);
    expect(process.env.PERCY_PARTIAL_BUILD).toBe('1');
  });

  it('runs the command even when percy is disabled', async () => {
    process.env.PERCY_ENABLE = '0';
    await exec(['--', 'node', '--eval', '']);

    expect(logger.stderr).toEqual([
      '[percy] Percy is disabled'
    ]);
    expect(logger.stdout).toEqual([
      '[percy] Running "node --eval "',
      '[percy] Command "node --eval " exited with status: 0'
    ]);
  });

  it('runs the command even when PERCY_TOKEN is missing', async () => {
    delete process.env.PERCY_TOKEN;
    await exec(['--', 'node', '--eval', '']);

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Skipping visual tests',
      '[percy] Error: Missing Percy token'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Running "node --eval "'
    ]));
  });

  it('forwards the command status', async () => {
    await expectAsync(
      exec(['--', 'node', '--eval', 'process.exit(3)'])
    ).toBeRejectedWithError('EEXIT: 3');

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      '[percy] Running "node --eval process.exit(3)"',
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));
  });

  it('tests process.stdout', async () => {
    let stdoutSpy = spyOn(process.stdout, 'write').and.resolveTo('some response');
    await exec(['--', 'echo', 'Hi!']);

    expect(stdoutSpy).toHaveBeenCalled();
    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      '[percy] Running "echo Hi!"',
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));
  });

  it('adds process.stderr logs in CI logs', async () => {
    process.env.PERCY_CLIENT_ERROR_LOGS = true;
    let stderrSpy = spyOn(process.stderr, 'write').and.resolveTo(jasmine.stringMatching(/Some error/));
    await expectAsync(
      exec(['--', 'node', './test/test-data/test_prog.js', 'error']) // Throws Error
    ).toBeRejectedWithError('EEXIT: 1');

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/',
      '[percy] Notice: Percy collects CI logs to improve service and enhance your experience. These logs help us debug issues and provide insights on your dashboards, making it easier to optimize the product experience. Logs are stored securely for 30 days. You can opt out anytime with export PERCY_CLIENT_ERROR_LOGS=false, but keeping this enabled helps us offer the best support and features.'
    ]));

    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      '[percy] Running "node ./test/test-data/test_prog.js error"',
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));

    expect(logger.instance.query(log => log.debug === 'ci')[0].message).toContain([
      'Some error with secret: [REDACTED]'
    ]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('does not adds process.stderr logs if percy is disabled', async () => {
    process.env.PERCY_ENABLE = '0';
    let stderrSpy = spyOn(process.stderr, 'write').and.resolveTo(jasmine.stringMatching(/Some error/));
    await expectAsync(
      exec(['--', 'node', './test/test-data/test_prog.js', 'error']) // Throws Error
    ).toBeRejectedWithError('EEXIT: 1');

    expect(logger.stderr).toEqual([
      '[percy] Percy is disabled'
    ]);
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Running "node ./test/test-data/test_prog.js error"'
    ]));

    expect(logger.instance.query(log => log.debug === 'ci')).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('does not run the command if canceled beforehand', async () => {
    // delay build creation to give time to cancel
    api.reply('/builds', () => new Promise(resolve => {
      setTimeout(resolve, 1000, [201, { data: { attributes: {} } }]);
    }));

    // run and wait for the above request to begin
    let test = exec(['--', 'node', '--eval', '']);
    await new Promise(r => setTimeout(r, 500));

    // signal events are handled while running
    process.emit('SIGTERM');
    // user termination is not considered an error
    await expectAsync(test).toBeResolved();

    // Signal handler announces drain on stderr.
    expect(logger.stderr).toEqual([
      jasmine.stringContaining('SIGTERM received, draining')
    ]);
    expect(logger.stdout).not.toContain(
      '[percy] Running "node --eval "');
  });

  it('throws when the command receives an error event and stops percy', async () => {
    let { default: EventEmitter } = await import('events');
    let [e, err] = [new EventEmitter(), new Error('spawn error')];
    let crossSpawn = () => (setImmediate(() => e.emit('error', err)), e);
    global.__MOCK_IMPORTS__.set('cross-spawn', { default: crossSpawn });

    let stdinSpy = spyOn(process.stdin, 'pipe').and.resolveTo('some response');

    await expectAsync(exec(['--', 'foobar'])).toBeRejected();

    expect(stdinSpy).toHaveBeenCalled();
    console.log(logger.stderr);
    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      '[percy] Running "foobar"',
      '[percy] Stopping percy...',
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));
  });

  it('handles terminating the child process when interrupted', async () => {
    // exits non-zero on completion
    let test = exec(['--', 'node', '--eval', (
      'setTimeout(() => process.exit(1), 5000)'
    )]);

    await new Promise(r => setTimeout(r, 1000));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      jasmine.stringContaining('[percy] Running "node --eval ')
    ]));

    // signal events are handled while running
    process.emit('SIGTERM');
    // user termination is not considered an error
    await expectAsync(test).toBeResolved();

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));

    // A single SIGTERM is now a graceful drain (no forced stop), so
    // the legacy "Stopping percy..." log — which fires only on
    // `Percy.stop(true)` — no longer appears here.
    // Verify instead that the drain announcement and a clean stop
    // both happened.
    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      jasmine.stringContaining('SIGTERM received, draining')
    ]));
  });

  it('forwards a shell-style status when the command is killed by a signal', async () => {
    // the child closes with a null code; this used to keep the wait loop running forever
    await expectAsync(
      exec(['--', 'node', '--eval', 'process.kill(process.pid, "SIGKILL")'])
    ).toBeRejectedWithError(process.platform === 'win32' ? /^EEXIT: \d+$/ : 'EEXIT: 137');
  });

  it('does not spin the event loop while waiting for the command', async () => {
    let immediates = spyOn(global, 'setImmediate').and.callThrough();
    await exec(['--', 'node', '--eval', 'setTimeout(() => {}, 1000)']);

    // the previous wait loop scheduled an immediate on every event loop turn, i.e. tens of
    // thousands over a one second command (percy/cli#2460). The spy also counts unrelated
    // callers such as percy startup, so the bound is deliberately loose.
    expect(immediates.calls.count()).toBeLessThan(1000);
  });

  it('provides the child process with a percy server address env var', async () => {
    let args = ['--no-warnings', '--input-type=module', '--loader=../../scripts/loader.js'];

    await exec(['--port=4567', '--', 'node', ...args, '--eval', [
      'import { request } from "../cli-command/src/utils.js";',
      'let url = new URL("/percy/healthcheck", process.env.PERCY_SERVER_ADDRESS);',
      'await request(url).catch(e => (console.error(e), process.exit(2)));'
    ].join('')]);

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));

    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      jasmine.stringMatching('\\[percy] Running "node '),
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));
  });

  it('provides the child process with a percy build id env var', async () => {
    await exec(['--', 'node', '--eval', (
      'process.env.PERCY_BUILD_ID === "123" || process.exit(2)'
    )]);

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      jasmine.stringMatching('\\[percy] Running "node '),
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));
  });

  it('provides the child process with a percy build url env var', async () => {
    await exec(['--', 'node', '--eval', (
      'process.env.PERCY_BUILD_URL === "https://percy.io/test/test/123" || process.exit(2)'
    )]);

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Detected error for percy build',
      '[percy] Failure: Snapshot command was not called',
      '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
      '[percy] Suggestion: Try using percy snapshot command to take snapshots',
      '[percy] Refer to the below Doc Links for the same',
      '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      jasmine.stringMatching('\\[percy] Running "node '),
      '[percy] Finalized build #1: https://percy.io/test/test/123'
    ]));
  });

  describe('server identity', () => {
    const UNREACHABLE = 'http://percy-server-unavailable.invalid.:5338';
    const noop = ['--', 'node', '--eval', ''];
    let holder;

    // answers like a CLI server would, to stand in for a process that took the port; with a
    // token it also proves it holds that token, as a CLI server started with it does
    function holdPort(port, { token, percyLike = true } = {}) {
      return createTestServer({
        default: req => {
          let headers = { 'Content-Type': 'application/json' };
          if (percyLike) headers['X-Percy-Core-Version'] = '1.0.0';
          let nonce = req.headers['x-percy-nonce'];
          if (token && nonce) headers['X-Percy-Proof'] = createHmac('sha256', token).update(nonce).digest('hex');
          return [200, headers, { success: percyLike }];
        }
      }, port);
    }

    // the requests the command made, leaving out the one exec makes to check the server
    const commandRequests = () => holder.requests.filter(([, headers]) => !headers['x-percy-nonce']);

    // a child that requests the healthcheck the way SDKs resolve its address
    function healthcheckScript(port) {
      return [
        'const http = require("http");',
        'const get = base => new Promise(done => {',
        '  http.get(new URL("/percy/healthcheck", base), res => res.resume().on("end", done))',
        '    .on("error", done);',
        '});',
        'get(process.env.PERCY_SERVER_ADDRESS)',
        `  .then(() => get(process.env.PERCY_CLI_API || "http://localhost:${port}"));`
      ].join('');
    }

    function expectUnreachable() {
      expect(process.env.PERCY_SERVER_ADDRESS).toEqual(UNREACHABLE);
      expect(process.env.PERCY_CLI_API).toEqual(UNREACHABLE);
      expect(process.env.PERCY_SERVER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    }

    beforeEach(() => {
      delete process.env.PERCY_CLI_API;
      delete process.env.PERCY_SERVER_TOKEN;
    });

    afterEach(async () => {
      await holder?.close();
      holder = null;
    });

    it('points the command at no server when a process that is not Percy holds the port (PER-8888)', async () => {
      holder = await holdPort(5338, { percyLike: false });

      await exec(['--', 'node', '--eval', healthcheckScript(5338)]);

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Skipping visual tests'
      ]));
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringContaining('exited with status: 0')
      ]));
      expect(commandRequests()).toEqual([]);
      expectUnreachable();
    });

    it('points the command at no server when the process holding the port sends a body that is not JSON', async () => {
      holder = await createTestServer({
        default: () => [200, { 'Content-Type': 'text/plain', 'X-Percy-Core-Version': '1.0.0' }, 'not json']
      }, 5338);

      await exec(noop);

      expect(commandRequests()).toEqual([]);
      expectUnreachable();
    });

    it('points the command at no server when the process holding the port never answers', async () => {
      holder = await createTestServer({ default: () => new Promise(() => {}) }, 5338);

      await exec(noop);

      expect(holder.requests.length).toEqual(1);
      expectUnreachable();
    }, 30000);

    // a bare server, to answer in ways the test server cannot
    async function holdPortRaw(handler) {
      let { default: http } = await import('http');
      let sockets = new Set();
      let server = http.createServer(handler);
      server.on('connection', socket => sockets.add(socket));
      await new Promise(resolve => server.listen(5338, resolve));
      return { close: () => new Promise(resolve => { sockets.forEach(s => s.destroy()); server.close(resolve); }) };
    }

    it('points the command at no server when the process holding the port keeps sending without ending', async () => {
      let timer;
      holder = await holdPortRaw((req, res) => {
        res.writeHead(200, { 'X-Percy-Core-Version': '1.0.0' });
        timer = setInterval(() => res.write(' '), 1000);
      });

      await exec(noop);
      clearInterval(timer);

      expectUnreachable();
    }, 30000);

    it('points the command at no server when the process holding the port drops the response', async () => {
      holder = await holdPortRaw((req, res) => {
        res.writeHead(200, { 'X-Percy-Core-Version': '1.0.0', 'Content-Length': '100' });
        res.write('{"success":', () => res.destroy());
      });

      await exec(noop);

      expectUnreachable();
    }, 30000);

    it('points the command at no server when the server holding the port cannot prove the token', async () => {
      let inherited = 'inherited-token-'.repeat(3);
      process.env.PERCY_SERVER_TOKEN = inherited;
      holder = await holdPort(5338, { token: 'another-token-'.repeat(3) });

      await exec(['--', 'node', '--eval', healthcheckScript(5338)]);

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] The server at http://localhost:5338 did not prove it holds PERCY_SERVER_TOKEN, so it is not used'
      ]));
      expect(commandRequests()).toEqual([]);
      expectUnreachable();
      expect(JSON.stringify(logger.instance.query(() => true))).not.toContain(inherited);
    });

    it('uses the server of an enclosing percy exec, verified by its token', async () => {
      let inherited = 'a'.repeat(64);
      process.env.PERCY_SERVER_TOKEN = inherited;
      holder = await holdPort(5338, { token: inherited });

      await exec(['--', 'node', '--eval', healthcheckScript(5338)]);

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Using the Percy server already running at http://localhost:5338'
      ]));
      expect(commandRequests().length).toEqual(2);
      expect(process.env.PERCY_SERVER_ADDRESS).toEqual('http://localhost:5338');
      expect(process.env.PERCY_CLI_API).toBeUndefined();
      expect(process.env.PERCY_SERVER_TOKEN).toEqual(inherited);
    });

    it('uses a Percy server started without a token, as before, with a warning', async () => {
      holder = await holdPort(4567);

      await exec(['--port=4567', '--', 'node', '--eval', healthcheckScript(4567)]);

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Using the Percy server already running at http:\/\/localhost:4567\. It could not be verified/)
      ]));
      expect(commandRequests().length).toEqual(2);
      expect(process.env.PERCY_SERVER_ADDRESS).toEqual('http://localhost:4567');
      expect(process.env.PERCY_SERVER_TOKEN).toBeUndefined();
    });

    it('points the command at no server when start fails after listening', async () => {
      let { default: Percy } = await import('@percy/core');
      spyOn(Percy.prototype, 'renderingTypeProject').and.throwError('failed after listening');

      await exec(noop);

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Skipping visual tests'
      ]));
      expectUnreachable();
    });

    it('points the command at no server when start fails before listening', async () => {
      delete process.env.PERCY_TOKEN;

      await exec(noop);

      expectUnreachable();
    });

    it('points the command at no server when percy is disabled', async () => {
      process.env.PERCY_ENABLE = '0';

      await exec(noop);

      expectUnreachable();
    });

    it('preserves a user-set PERCY_CLI_API when start fails', async () => {
      process.env.PERCY_CLI_API = 'http://localhost:9999';
      delete process.env.PERCY_TOKEN;

      await exec(noop);

      expect(process.env.PERCY_SERVER_ADDRESS).toEqual(UNREACHABLE);
      expect(process.env.PERCY_CLI_API).toEqual('http://localhost:9999');
    });

    it('does not keep the fallback PERCY_CLI_API of an earlier failed run', async () => {
      process.env.PERCY_ENABLE = '0';
      await exec(noop);
      expect(process.env.PERCY_CLI_API).toEqual(UNREACHABLE);

      delete process.env.PERCY_ENABLE;
      await exec(noop);

      expect(process.env.PERCY_SERVER_ADDRESS).toEqual('http://localhost:5338');
      expect(process.env.PERCY_CLI_API).toBeUndefined();
    });

    it('exports the server address and a new token for every run', async () => {
      let inherited = 'inherited-'.repeat(4);
      process.env.PERCY_SERVER_TOKEN = inherited;

      await exec(noop);

      let first = process.env.PERCY_SERVER_TOKEN;
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(process.env.PERCY_SERVER_ADDRESS).toEqual('http://localhost:5338');
      expect(process.env.PERCY_CLI_API).toBeUndefined();

      await exec(noop);

      expect(process.env.PERCY_SERVER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
      expect(process.env.PERCY_SERVER_TOKEN).not.toEqual(first);

      let logs = JSON.stringify(logger.instance.query(() => true));
      expect(logs).not.toContain(first);
      expect(logs).not.toContain(process.env.PERCY_SERVER_TOKEN);
      expect(logs).not.toContain(inherited);
    }, 60000);

    it('lets the command verify the server with the token', async () => {
      await exec(['--', 'node', '--eval', [
        'const http = require("http");',
        'const { createHmac, randomBytes } = require("crypto");',
        'const nonce = randomBytes(32).toString("hex");',
        'const url = new URL("/percy/healthcheck", process.env.PERCY_SERVER_ADDRESS);',
        'process.exitCode = 3;',
        'http.get(url, { headers: { "x-percy-nonce": nonce } }, res => {',
        '  const proof = createHmac("sha256", process.env.PERCY_SERVER_TOKEN)',
        '    .update(nonce).digest("hex");',
        '  process.exitCode = res.headers["x-percy-proof"] === proof ? 0 : 2;',
        '  res.resume();',
        '});'
      ].join('')]);

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringContaining('exited with status: 0')
      ]));
    });
  });
});
