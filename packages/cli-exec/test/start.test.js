import { createHmac } from 'crypto';
import { request } from '@percy/cli-command/utils';
import { logger, setupTest, api } from '@percy/cli-command/test/helpers';
import { start, ping } from '@percy/cli-exec';

describe('percy exec:start', () => {
  let started;

  function stop() {
    if (started) process.emit('SIGINT');
    let promise = started;
    started = null;
    return promise;
  }

  // `start(...)` resolves on process exit, not on listen, so poll the
  // healthcheck endpoint until the server is reachable. A fixed sleep proved
  // flaky on slow Windows CI runners where startup can exceed a second and
  // `request` only retries ECONNREFUSED 5 times at 50ms intervals.
  async function waitForHealthcheck(port = 5338, deadline = Date.now() + 15000) {
    while (true) {
      try {
        return await request(`http://localhost:${port}/percy/healthcheck`, { retries: 0, noProxy: true });
      } catch (err) {
        if (Date.now() >= deadline) throw err;
        await new Promise(r => setTimeout(r, 100));
      }
    }
  }

  beforeEach(async () => {
    process.env.PERCY_TOKEN = '<<PERCY_TOKEN>>';

    // disabling as it increases spec time and logs system info
    process.env.PERCY_DISABLE_SYSTEM_MONITORING = 'true';
    process.env.PERCY_FORCE_PKG_VALUE = JSON.stringify({ name: '@percy/client', version: '1.0.0' });
    await setupTest();

    started = start(['--quiet']);
    started.then(() => (started = null));
    // wait until the server is reachable
    await waitForHealthcheck();
    await ping();
  });

  afterEach(async () => {
    delete process.env.PERCY_TOKEN;
    delete process.env.PERCY_ENABLE;
    delete process.env.PERCY_PARALLEL_TOTAL;
    delete process.env.PERCY_PARTIAL_BUILD;
    delete process.env.PERCY_DISABLE_SYSTEM_MONITORING;

    // it's important that percy is still running or we terminate the test process
    if (started) process.emit('SIGTERM');
    await started;
  });

  describe('projectType is app', () => {
    const type = start.definition.percy.projectType;
    const logInfo = logger.loglevel();
    beforeAll(() => {
      start.definition.percy.projectType = 'app';
      logger.loglevel('debug');
      process.env.PERCY_LOGLEVEL = 'debug';
    });

    afterAll(() => {
      start.definition.percy.projectType = type;
      logger.loglevel(logInfo);
      logger.reset(true);
      delete process.env.PERCY_LOGLEVEL;
    });

    it('does not call override function', () => {
      expect(logger.stderr).toEqual(
        jasmine.arrayContaining([
          '[percy:cli] Skipping percy project attribute calculation'
        ])
      );
    });
  });

  it('starts a long-running percy process', async () => {
    let response = await request('http://localhost:5338/percy/healthcheck');
    expect(response).toHaveProperty('success', true);
  });

  it('can start on an alternate port', async () => {
    start(['--quiet', '--port=4567']);
    await waitForHealthcheck(4567);
    await ping(['--port=4567']);
    let response = await request('http://localhost:4567/percy/healthcheck');
    expect(response).toHaveProperty('success', true);
  });

  it('stops the process when terminated', async () => {
    await expectAsync(
      request('http://localhost:5338/percy/healthcheck')
    ).toBeResolved();

    process.emit('SIGTERM');

    // check a few times rather than wait on a timeout to be deterministic
    await expectAsync(function check(i = 0) {
      return request('http://localhost:5338/percy/healthcheck', { timeout: 10 })
        .then(r => i >= 10 ? r : new Promise((res, rej) => {
          setTimeout(() => check(i++).then(res, rej), 100);
        }));
    }()).toBeRejectedWithError();
  });

  it('logs an error when percy is already running', async () => {
    logger.reset();

    await expectAsync(start()).toBeRejected();

    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      "[percy] Build's CLI and CI logs sent successfully. Please share this log ID with Percy team in case of any issues - random_sha"
    ]));

    let lastReq = api.requests['/suggestions/from_logs'].length - 1;

    expect(api.requests['/suggestions/from_logs'][lastReq].body).toEqual({
      data: {
        logs: [
          { message: 'Percy is already running or the port 5338 is in use' }
        ]
      }
    });

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Notice: Percy collects CI logs to improve service and enhance your experience. These logs help us debug issues and provide insights on your dashboards, making it easier to optimize the product experience. Logs are stored securely for 30 days. You can opt out anytime with export PERCY_CLIENT_ERROR_LOGS=false, but keeping this enabled helps us offer the best support and features.',
      '[percy] Error: Percy is already running or the port 5338 is in use',
      '[percy] Error: Percy is already running or the port 5338 is in use'
    ]));
  });

  describe('with PERCY_SERVER_TOKEN', () => {
    const nonce = '0123456789abcdef'.repeat(4);

    async function restartWithToken(token) {
      await stop();
      logger.reset();

      process.env.PERCY_SERVER_TOKEN = token;
      started = start([]);
      started.then(() => (started = null));
      await waitForHealthcheck();
    }

    async function healthcheckProof() {
      let url = 'http://localhost:5338/percy/healthcheck';
      let options = { headers: { 'x-percy-nonce': nonce }, noProxy: true };
      // `request` resolves with the body when the callback returns nothing, so
      // return all of the headers and read the proof from them
      let headers = await request(url, options, (_, res) => res.headers);
      return headers['x-percy-proof'];
    }

    afterEach(() => {
      delete process.env.PERCY_SERVER_TOKEN;
    });

    it('proves the server identity with the supplied token', async () => {
      let token = 'supplied-server-token-'.repeat(2);
      await restartWithToken(token);

      expect(await healthcheckProof())
        .toEqual(createHmac('sha256', token).update(nonce).digest('hex'));
      expect(JSON.stringify(logger.instance.query(() => true))).not.toContain(token);
    });

    for (let [label, token] of [
      ['a short token', 'too-short-token'],
      ['a token with spaces', 'token with spaces '.repeat(3)]
    ]) {
      it(`warns and ignores ${label}`, async () => {
        await restartWithToken(token);

        expect(await healthcheckProof()).toBeUndefined();
        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy] Ignoring PERCY_SERVER_TOKEN: it must be at least 32 printable characters without spaces'
        ]));
        expect(JSON.stringify(logger.instance.query(() => true))).not.toContain(token);
      });
    }
  });

  it('logs when percy has been disabled', async () => {
    await stop();
    logger.reset();

    process.env.PERCY_ENABLE = '0';
    process.env.PERCY_FORCE_PKG_VALUE = JSON.stringify({ name: '@percy/client', version: '1.0.0' });
    await start();

    expect(logger.stdout).toEqual([]);
    expect(logger.stderr).toEqual([
      '[percy] Percy is disabled'
    ]);
  });
});
