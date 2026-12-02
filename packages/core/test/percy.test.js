import { logger, api, setupTest, createTestServer, fs } from './helpers/index.js';
import { generatePromise, AbortController, base64encode } from '../src/utils.js';
import Percy from '@percy/core';
import Pako from 'pako';
import DetectProxy from '@percy/client/detect-proxy';
import { validateSnapshotOptions } from '../src/snapshot.js';
import {
  Page,
  WAIT_FOR_CUSTOM_ELEMENTS_BODY,
  DEFAULT_WAIT_FOR_CUSTOM_ELEMENTS_TIMEOUT
} from '../src/page.js';

describe('Percy', () => {
  let percy, server;

  beforeEach(async () => {
    process.env.PERCY_FORCE_PKG_VALUE = JSON.stringify({ name: '@percy/client', version: '1.0.0' });
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 150000;
    await setupTest();

    server = await createTestServer({
      default: () => [200, 'text/html', '<p>Snapshot</p>']
    });

    percy = new Percy({
      token: 'PERCY_TOKEN',
      snapshot: { widths: [1000] },
      discovery: { concurrency: 1 },
      clientInfo: 'client-info',
      environmentInfo: 'env-info'
    });
    process.env.PERCY_CLIENT_ERROR_LOGS = false;
  });

  afterEach(async () => {
    await percy.stop();
    await server.close();
    delete process.env.PERCY_TOKEN;
    delete process.env.PERCY_FORCE_PKG_VALUE;
    delete process.env.PERCY_CLIENT_ERROR_LOGS;
    delete process.env.PERCY_IGNORE_TIMEOUT_ERROR;
  });

  const sharedExpectBlockForSuggestion = (expectedBody) => {
    let lastReq = api.requests['/suggestions/from_logs'].length - 1;
    expect(api.requests['/suggestions/from_logs'][lastReq].body)
      .toEqual(expectedBody);
  };

  it('loads config and intializes client with config', () => {
    expect(percy.client.config).toEqual(percy.config);
  });

  describe('with PERCY_VISUAL_CONFIG snapshot defaults', () => {
    afterEach(() => { delete process.env.PERCY_VISUAL_CONFIG; });

    const newPercy = snapshot => new Percy({ token: 'PERCY_TOKEN', snapshot });

    it('applies enableLayout and appends percyCssValue to configured Percy CSS', () => {
      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({
        enableLayout: true,
        percyCssValue: '.ad { display: none; }'
      });

      percy = newPercy({ widths: [1000], percyCSS: '.banner { opacity: 0; }' });

      expect(percy.config.snapshot.enableLayout).toBe(true);
      expect(percy.config.snapshot.percyCSS)
        .toEqual('.banner { opacity: 0; }\n.ad { display: none; }');
    });

    it('uses percyCssValue alone when no Percy CSS is configured', () => {
      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({ percyCssValue: '.ad { display: none; }' });

      percy = newPercy({ widths: [1000] });

      expect(percy.config.snapshot.percyCSS).toEqual('.ad { display: none; }');
    });

    it('does not duplicate Percy CSS already in the snapshot config', () => {
      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({ percyCssValue: '.ad { display: none; }' });

      percy = newPercy({ widths: [1000], percyCSS: '.ad { display: none; }' });

      expect(percy.config.snapshot.percyCSS).toEqual('.ad { display: none; }');
    });

    it('still appends Percy CSS that only appears inside a comment', () => {
      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({ percyCssValue: '.ad { display: none; }' });

      percy = newPercy({ widths: [1000], percyCSS: '/* .ad { display: none; } */' });

      expect(percy.config.snapshot.percyCSS)
        .toEqual('/* .ad { display: none; } */\n.ad { display: none; }');
    });

    it('lets enableLayout false override the snapshot config', () => {
      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({ enableLayout: false });

      percy = newPercy({ widths: [1000], enableLayout: true });

      expect(percy.config.snapshot.enableLayout).toBe(false);
    });

    it('makes browsers the snapshot default, overriding the snapshot config', () => {
      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({ browsers: ['chrome', 'safari_on_iphone'] });

      percy = newPercy({ widths: [1000], browsers: ['firefox'] });

      expect(percy.config.snapshot.browsers).toEqual(['chrome', 'safari_on_iphone']);
    });

    it('leaves the snapshot config alone for invalid or unrelated visual config', () => {
      process.env.PERCY_VISUAL_CONFIG = '{ invalid json }';
      percy = newPercy({ widths: [1000], enableLayout: false });
      expect(percy.config.snapshot.enableLayout).toBe(false);

      process.env.PERCY_VISUAL_CONFIG = JSON.stringify({ diffSensitivity: 2, enableLayout: 'yes' });
      percy = newPercy({ widths: [1000] });
      expect(percy.config.snapshot.enableLayout).toBeUndefined();
    });
  });

  it('logs when a snapshot is missing env info', async () => {
    percy = new Percy({
      token: 'PERCY_TOKEN',
      snapshot: { widths: [1000] },
      discovery: { concurrency: 1 }
    });

    await percy.start();
    await percy.snapshot({
      name: 'test snapshot',
      url: 'http://localhost:8000',
      domSnapshot: '<html></html>'
    });

    await expectAsync(percy.stop()).toBeResolved();
    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      '[percy] Warning: Missing `clientInfo` and/or `environmentInfo` properties'
    ]));
    expect(logger.stdout).toEqual(jasmine.arrayContaining([
      '[percy] Percy has started!',
      '[percy] Snapshot taken: test snapshot'
    ]));
  });

  it('scrubs invalid config options and loads defaults', () => {
    percy = new Percy({ snapshot: { foo: 'bar' } });

    expect(percy.config.snapshot).toEqual({
      widths: [375, 1280],
      minHeight: 1024,
      percyCSS: '',
      enableJavaScript: false,
      disableShadowDOM: false,
      cliEnableJavaScript: true,
      responsiveSnapshotCapture: false,
      ignoreCanvasSerializationErrors: false,
      ignoreStyleSheetSerializationErrors: false,
      forceShadowAsLightDOM: false,
      ignoreIframeSelectors: [],
      enablePseudoClassSerialization: false
    });
  });

  it('allows access to create browser pages for other SDKs', async () => {
    // add a request that fails for coverage when requests aren't intercepted
    let img = '<img src="http://localhost:9000/404.png">';
    server.reply('/', () => [200, 'text/html', `<p>Hello Percy!</p>${img}`]);

    // start the browser and get a page without using percy methods
    await percy.browser.launch();
    let page = await percy.browser.page();

    // navigate to a page and capture a snapshot outside of core
    await page.goto('http://localhost:8000');

    let evalSpy = spyOn(page, 'eval').and.callThrough();

    let snapshot = await page.snapshot({
      execute() {
        let p = document.querySelector('p');
        p.textContent = p.textContent.replace('Hello', 'Hello there,');
      },
      disableShadowDOM: true
    });

    // expect required arguments are passed to PercyDOM.serialize
    expect(evalSpy.calls.allArgs()[4]).toEqual(jasmine.arrayContaining([jasmine.anything(), { enableJavaScript: undefined, disableShadowDOM: true, domTransformation: undefined, reshuffleInvalidTags: undefined, ignoreCanvasSerializationErrors: undefined, ignoreStyleSheetSerializationErrors: undefined, ignoreIframeSelectors: undefined, forceShadowAsLightDOM: undefined, pseudoClassEnabledElements: undefined, enablePseudoClassSerialization: undefined }]));

    expect(snapshot.url).toEqual('http://localhost:8000/');
    expect(snapshot.domSnapshot).toEqual(jasmine.objectContaining({
      html: '<!DOCTYPE html><html><head></head><body>' + (
        `<p>Hello there, Percy!</p>${img}`
      ) + '</body></html>'
    }));
  });

  it('Page._logShadowDebug forwards messages to log.debug with page meta', () => {
    // Covers the callback Page passes to exposeClosedShadowRoots. Real
    // snapshot tests don't fire it (no closed shadows in their HTML, no
    // CDP error path), so exercise the method directly via Object.create
    // with a stubbed log/meta.
    let page = Object.create(Page.prototype);
    let calls = [];
    page.log = { debug: (msg, meta) => calls.push([msg, meta]) };
    page.meta = { snapshot: { name: 'parity' } };
    page._logShadowDebug('found 3 closed shadow root(s)');
    expect(calls).toEqual([['found 3 closed shadow root(s)', page.meta]]);
  });

  it('skips closed-shadow CDP discovery when snapshot.disableShadowDOM is set', async () => {
    // When the per-snapshot disableShadowDOM flag is true, page.snapshot()
    // skips the exposeClosedShadowRoots CDP call. Verify by inspecting
    // session.send call args — the DOM.getDocument send (driven only by
    // exposeClosedShadowRoots) must not appear during this snapshot.
    server.reply('/', () => [200, 'text/html', '<p>hi</p>']);
    await percy.browser.launch();
    let page = await percy.browser.page();
    let sendSpy = spyOn(page.session, 'send').and.callThrough();
    await page.goto('http://localhost:8000');
    sendSpy.calls.reset();
    await page.snapshot({ disableShadowDOM: true });
    let domGetDocSends = sendSpy.calls.allArgs().filter(a => a[0] === 'DOM.getDocument');
    expect(domGetDocSends.length).toBe(0);
  });

  it('skips pre-snapshot wait and closed-shadow capture when the session is already closed', async () => {
    // Regression for the closedReason gate: when the page session has
    // already terminated, page.snapshot() must skip the customElements
    // wait + exposeClosedShadowRoots so the proper close error surfaces
    // from the downstream insertPercyDom (which gates on the same
    // session) rather than leaking a confusing CDP error first.
    //
    // network.idle() ALSO checks closedReason and throws upstream of the
    // gate, so we stub it to resolve cleanly — the test must reach line
    // 261 with closedReason already set in order to exercise the false
    // branch of the if.
    server.reply('/', () => [200, 'text/html', '<p>hi</p>']);
    await percy.browser.launch();
    let page = await percy.browser.page();
    let sendSpy = spyOn(page.session, 'send').and.callThrough();
    let evalSpy = spyOn(page, 'eval').and.callThrough();
    await page.goto('http://localhost:8000');
    sendSpy.calls.reset();
    evalSpy.calls.reset();

    spyOn(page.network, 'idle').and.resolveTo(undefined);
    page.session.closedReason = 'session closed';

    await expectAsync(page.snapshot({})).toBeRejected();

    // Both pre-snapshot best-effort steps must have been skipped. Match the
    // wait body by identity against the exported constant so a future
    // rename of internals inside the body doesn't silently turn this
    // filter into a no-op.
    let waitEvals = evalSpy.calls.allArgs().filter(([body]) =>
      body === WAIT_FOR_CUSTOM_ELEMENTS_BODY);
    expect(waitEvals.length).toBe(0);
    let domGetDocSends = sendSpy.calls.allArgs().filter(a => a[0] === 'DOM.getDocument');
    expect(domGetDocSends.length).toBe(0);
  });

  it('continues the snapshot when the customElements wait throws', async () => {
    // The wait is best-effort — a flaky page that errors during the
    // customElements.whenDefined poll must not break the snapshot. Force
    // the wait eval to throw and assert that (a) the snapshot still
    // resolves and (b) the failure is captured in the debug log.
    server.reply('/', () => [200, 'text/html', '<p>hi</p>']);
    await percy.browser.launch();
    let page = await percy.browser.page();
    logger.loglevel('debug');
    await page.goto('http://localhost:8000');

    let originalEval = page.eval.bind(page);
    spyOn(page, 'eval').and.callFake((body, ...args) => {
      // Identity-match the exported constant rather than substring-matching
      // implementation details inside the body — a rename of any internal
      // local would otherwise silently turn this fake into a passthrough.
      if (body === WAIT_FOR_CUSTOM_ELEMENTS_BODY) {
        throw new Error('boom');
      }
      return originalEval(body, ...args);
    });

    await expectAsync(page.snapshot({ disableShadowDOM: true })).toBeResolved();

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      jasmine.stringMatching(/Custom elements wait failed: boom/)
    ]));
  });

  it('does not hang on a page holding a never-defined custom element', async () => {
    // PER-10405: an unregistered tag matches `:not(:defined)` forever and its
    // `customElements.whenDefined()` never resolves, so the wait must fall back
    // on its own ceiling.
    server.reply('/', () => [200, 'text/html', (
      '<p>hi</p><next-route-announcer></next-route-announcer>'
    )]);
    await percy.browser.launch();
    let page = await percy.browser.page();
    await page.goto('http://localhost:8000');

    let undefinedCount = await page.eval(
      () => document.querySelectorAll(':not(:defined)').length);
    expect(undefinedCount).toBe(1);

    let start = Date.now();
    await expectAsync(page.eval(
      WAIT_FOR_CUSTOM_ELEMENTS_BODY,
      DEFAULT_WAIT_FOR_CUSTOM_ELEMENTS_TIMEOUT
    )).toBeResolved();
    let elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(5000);
  });

  it('runs readiness check before serializing when readiness option is set', async () => {
    server.reply('/', () => [200, 'text/html', '<p>Hello Percy!</p>']);

    await percy.browser.launch();
    let page = await percy.browser.page();
    await page.goto('http://localhost:8000');

    percy.loglevel('debug');

    let snapshot = await page.snapshot({
      readiness: { preset: 'fast', timeoutMs: 1000 }
    });

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      jasmine.stringMatching(/Waiting for readiness/)
    ]));
    expect(snapshot.url).toEqual('http://localhost:8000/');
  });

  it('skips readiness check when readiness preset is disabled', async () => {
    server.reply('/', () => [200, 'text/html', '<p>Hello Percy!</p>']);

    await percy.browser.launch();
    let page = await percy.browser.page();
    await page.goto('http://localhost:8000');

    percy.loglevel('debug');

    let snapshot = await page.snapshot({
      readiness: { preset: 'disabled' }
    });

    expect(logger.stderr).not.toEqual(jasmine.arrayContaining([
      jasmine.stringMatching(/Waiting for readiness/)
    ]));
    expect(snapshot.url).toEqual('http://localhost:8000/');
  });

  it('logs when readiness times out and continues to capture', async () => {
    server.reply('/', () => [200, 'text/html', '<p>Hello Percy!</p>']);

    await percy.browser.launch();
    let page = await percy.browser.page();
    await page.goto('http://localhost:8000');

    percy.loglevel('debug');

    // Force the readiness eval to resolve with a timed_out diagnostics
    // payload while letting all other eval calls (PercyDOM injection,
    // serialize, etc.) pass through untouched. The readiness eval is the
    // only call whose first arg is a config object containing `preset`.
    let originalEval = page.eval.bind(page);
    spyOn(page, 'eval').and.callFake((fn, ...args) => {
      if (args[0] && typeof args[0] === 'object' && 'preset' in args[0]) {
        return Promise.resolve({ timed_out: true, total_duration_ms: 1234 });
      }
      return originalEval(fn, ...args);
    });

    let snapshot = await page.snapshot({
      readiness: { preset: 'balanced' }
    });

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      jasmine.stringMatching(/Waiting for readiness/),
      jasmine.stringMatching(/Readiness timed out, capturing anyway/)
    ]));
    expect(snapshot.url).toEqual('http://localhost:8000/');
    // diagnostics should be attached to the captured DOM snapshot so the
    // backend/UI can surface readiness metrics
    expect(snapshot.domSnapshot).toEqual(jasmine.objectContaining({
      readiness_diagnostics: { timed_out: true, total_duration_ms: 1234 }
    }));
  });

  it('debug logs when the readiness eval rejects and continues to capture', async () => {
    server.reply('/', () => [200, 'text/html', '<p>Hello Percy!</p>']);

    await percy.browser.launch();
    let page = await percy.browser.page();
    await page.goto('http://localhost:8000');

    percy.loglevel('debug');

    // Reject only the readiness eval (its first arg is the readiness config
    // object containing `preset`); all other evals pass through.
    let originalEval = page.eval.bind(page);
    spyOn(page, 'eval').and.callFake((fn, ...args) => {
      if (args[0] && typeof args[0] === 'object' && 'preset' in args[0]) {
        return Promise.reject(new Error('boom'));
      }
      return originalEval(fn, ...args);
    });

    let snapshot = await page.snapshot({
      readiness: { preset: 'fast' }
    });

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      jasmine.stringMatching(/Readiness check failed: Error: boom/)
    ]));
    // serialize still runs after a readiness failure
    expect(snapshot.url).toEqual('http://localhost:8000/');
  });

  it('falls back to the percy config readiness when none is set per snapshot', async () => {
    server.reply('/', () => [200, 'text/html', '<p>Hello Percy!</p>']);

    percy.config.snapshot.readiness = { preset: 'fast', timeoutMs: 1000 };

    await percy.browser.launch();
    let page = await percy.browser.page();
    await page.goto('http://localhost:8000');

    percy.loglevel('debug');

    let snapshot = await page.snapshot({});

    expect(logger.stderr).toEqual(jasmine.arrayContaining([
      jasmine.stringMatching(/Waiting for readiness/)
    ]));
    expect(snapshot.url).toEqual('http://localhost:8000/');
  });

  describe('.start()', () => {
    // rather than stub prototypes, extend and mock
    class TestPercy extends Percy {
      constructor(...args) {
        super(...args);
        this.test = { new: args };
        this.start = () => (this.test.started = true);
      }
    }

    it('creates a new instance with the provided options', async () => {
      percy = await TestPercy.start({
        token: 'PERCY_TOKEN',
        loglevel: 'error',
        foo: 'bar'
      });

      expect(percy.test.new).toEqual([{
        token: 'PERCY_TOKEN',
        loglevel: 'error',
        foo: 'bar'
      }]);
    });

    it('calls #start() on the new instance', async () => {
      percy = await TestPercy.start({ token: 'PERCY_TOKEN' });
      expect(percy.test.started).toEqual(true);
    });
  });

  describe('#loglevel()', () => {
    it('returns the default loglevel', () => {
      expect(percy.loglevel()).toBe('info');
    });

    it('returns the specified loglevel', () => {
      percy = new Percy({ loglevel: 'warn' });
      expect(percy.loglevel()).toBe('warn');
    });

    it('sets the loglevel', () => {
      expect(percy.loglevel()).toBe('info');
      percy.loglevel('debug');
      expect(percy.loglevel()).toBe('debug');
    });
  });

  describe('#address()', () => {
    it('returns the server API address', async () => {
      expect(percy.address()).toEqual('http://localhost:5338');
    });
  });

  describe('#set(config)', () => {
    it('adds client and environment information', () => {
      expect(percy.set({
        clientInfo: 'client/info',
        environmentInfo: 'env/info'
      })).toEqual(percy.config);

      expect(percy.client.clientInfo).toContain('client/info');
      expect(percy.client.environmentInfo).toContain('env/info');
    });

    it('merges existing and provided config options', () => {
      expect(percy.set({
        snapshot: { widths: [1000] }
      })).toEqual({
        ...percy.config,
        snapshot: {
          ...percy.config.snapshot,
          widths: [1000]
        }
      });
    });

    it('warns and ignores invalid config options', () => {
      expect(percy.set({
        snapshot: { widths: 1000 },
        foo: 'bar'
      })).toEqual(percy.config);

      expect(logger.stderr).toEqual([
        '[percy] Invalid config:',
        '[percy] - foo: unknown property',
        '[percy] - snapshot.widths: must be an array, received a number'
      ]);
    });
  });

  describe('#start()', () => {
    it('creates a new build', async () => {
      await expectAsync(percy.start()).toBeResolved();
      expect(api.requests['/builds']).toBeDefined();
    });

    it('launches a browser after creating a new build', async () => {
      spyOn(percy.client, 'createBuild').and.callThrough();
      spyOn(percy.browser, 'launch').and.callThrough();

      await expectAsync(percy.start()).toBeResolved();
      expect(percy.browser.isConnected()).toBe(true);

      expect(percy.client.createBuild)
        .toHaveBeenCalledBefore(percy.browser.launch);
    });

    it('starts a server after launching a browser', async () => {
      let { request } = await import('./helpers/request.js');
      spyOn(percy.browser, 'launch').and.callThrough();
      spyOn(percy.server, 'listen').and.callThrough();

      await expectAsync(percy.start()).toBeResolved();
      await expectAsync(request('http://localhost:5338', false)).toBeResolved();

      expect(percy.browser.launch)
        .toHaveBeenCalledBefore(percy.server.listen);
    });

    it('logs once started', async () => {
      process.env.PERCY_CLIENT_ERROR_LOGS = true;
      let mockPercyMonitoring = spyOn(percy.monitoring, 'startMonitoring').and.callThrough();

      await expectAsync(percy.start()).toBeResolved();
      expect(logger.stderr).toEqual([
        '[percy] Notice: Percy collects CI logs to improve service and enhance your experience. These logs help us debug issues and provide insights on your dashboards, making it easier to optimize the product experience. Logs are stored securely for 30 days. You can opt out anytime with export PERCY_CLIENT_ERROR_LOGS=false, but keeping this enabled helps us offer the best support and features.'
      ]);
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!'
      ]);
      expect(mockPercyMonitoring).toHaveBeenCalled();
    });

    it('should not startMonitoring when monitoring is disabled', async () => {
      process.env.PERCY_DISABLE_SYSTEM_MONITORING = 'true';
      let mockPercyMonitoring = spyOn(percy.monitoring, 'startMonitoring').and.callThrough();

      await expectAsync(percy.start()).toBeResolved();
      expect(mockPercyMonitoring).not.toHaveBeenCalled();
      delete process.env.PERCY_DISABLE_SYSTEM_MONITORING;
    });

    it('should not log CI log collection warning if PERCY_CLIENT_ERROR_LOGS is set false', async () => {
      await expectAsync(percy.start()).toBeResolved();

      expect(logger.stderr).toEqual([]);
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!'
      ]);
    });

    it('does not start multiple times', async () => {
      spyOn(percy.client, 'createBuild').and.callThrough();
      spyOn(percy.browser, 'launch').and.callThrough();
      spyOn(percy.server, 'listen').and.callThrough();

      await expectAsync(percy.start()).toBeResolved();
      await expectAsync(percy.start()).toBeResolved();

      expect(percy.client.createBuild).toHaveBeenCalledTimes(1);
      expect(percy.browser.launch).toHaveBeenCalledTimes(1);
      expect(percy.server.listen).toHaveBeenCalledTimes(1);

      expect(logger.stderr).toEqual([]);
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!'
      ]);
    });

    it('does not error when the browser has already launched', async () => {
      await expectAsync(percy.browser.launch()).toBeResolved();
      expect(percy.browser.isConnected()).toBe(true);
      expect(percy.readyState).toBeNull();

      await expectAsync(percy.start()).toBeResolved();
      expect(percy.browser.isConnected()).toBe(true);
      expect(percy.readyState).toEqual(1);
    });

    it('does not start when encountering an error', async () => {
      api.reply('/builds', () => [401, {
        errors: [{ detail: 'build error' }]
      }]);

      await expectAsync(percy.start()).toBeRejectedWithError('build error');

      expect(percy.readyState).toEqual(3);
      expect(percy.server.listening).toBe(false);
      expect(percy.browser.isConnected()).toBe(false);
    });

    it('throws when the port is in use', async () => {
      await expectAsync(percy.start()).toBeResolved();
      await expectAsync(Percy.start({ token: 'PERCY_TOKEN' }))
        .toBeRejectedWithError('Percy is already running or the port 5338 is in use');

      sharedExpectBlockForSuggestion({
        data: {
          logs: [
            {
              message: 'Percy is already running or the port 5338 is in use'
            }
          ]
        }
      });
    });

    it('queues build creation when uploads are deferred', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', deferUploads: true });
      await expectAsync(percy.start()).toBeResolved();
      expect(api.requests['/builds']).toBeUndefined();

      // process deferred uploads
      percy.snapshot('http://localhost:8000');
      await percy.flush();

      expect(api.requests['/builds']).toBeDefined();
    });

    it('validates labels is getting assigned to percy client', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', labels: 'dev,prod', percy: { labels: 'dev,prod,canary' } });
      expect(percy.client.labels).toEqual('dev,prod');
    });

    it('validates config-labels is getting assigned to percy client', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', percy: { labels: 'dev,prod,canary' } });
      expect(percy.client.labels).toEqual('dev,prod,canary');
    });

    it('cancels deferred build creation when interrupted', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', deferUploads: true });

      // abort when the browser is launched
      let ctrl = new AbortController();
      spyOn(percy.browser, 'launch').and.callFake(() => ctrl.abort());

      // #yield.start returns a generator that can be aborted
      await expectAsync(generatePromise(percy.yield.start(), ctrl.signal))
        .toBeRejectedWithError('This operation was aborted');
      expect(percy.readyState).toEqual(null);

      // processing deferred uploads should not result in a new build
      await percy.flush();
      expect(api.requests['/builds']).toBeUndefined();
      sharedExpectBlockForSuggestion({
        data: {
          logs: [
            { message: 'This operation was aborted' }
          ]
        }
      });
    });

    it('has projectType', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', projectType: 'web' });

      // abort when the browser is launched
      let ctrl = new AbortController();
      spyOn(percy.browser, 'launch');

      await generatePromise(percy.yield.start(), ctrl.signal);
      expect(percy.projectType).toEqual('web');
    });

    it('has cliStartTime', async () => {
      let time = '2024-08-20T13:38:18.570Z';
      percy = new Percy({ token: 'PERCY_TOKEN' });
      // abort when the browser is launched
      let ctrl = new AbortController();
      spyOn(Date.prototype, 'toISOString').and.returnValue(time);
      spyOn(percy.browser, 'launch');
      spyOn(Date, 'now').and.returnValue(time);
      spyOn(percy.client, 'createBuild').and.callThrough();

      await generatePromise(percy.yield.start(), ctrl.signal);
      expect(percy.cliStartTime).toEqual(time);
      expect(percy.client.createBuild).toHaveBeenCalledWith(jasmine.objectContaining({
        projectType: null,
        cliStartTime: time
      }));
    });

    it('syncQueue is created', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', projectType: 'web' });

      // abort when the browser is launched
      let ctrl = new AbortController();
      spyOn(percy.browser, 'launch');

      await generatePromise(percy.yield.start(), ctrl.signal);
      expect(percy.syncQueue).toBeDefined();
      expect(percy.syncQueue.type).toEqual('snapshot');
    });

    it('has snapshotType comparison in syncQueue', async () => {
      percy = new Percy({ token: 'auto_token' });

      // abort when the browser is launched
      let ctrl = new AbortController();
      spyOn(percy.browser, 'launch');

      await generatePromise(percy.yield.start(), ctrl.signal);
      expect(percy.syncQueue.type).toEqual('comparison');
    });

    it('has snapshotType comparison in syncQueue with app percy', async () => {
      percy = new Percy({ token: 'token', projectType: 'app' });

      // abort when the browser is launched
      let ctrl = new AbortController();
      spyOn(percy.browser, 'launch');

      await generatePromise(percy.yield.start(), ctrl.signal);
      expect(percy.syncQueue.type).toEqual('comparison');
    });

    it('does not create an empty build when uploads are deferred', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', deferUploads: true });
      await expectAsync(percy.start()).toBeResolved();
      expect(api.requests['/builds']).toBeUndefined();

      // flush queues without uploads
      await percy.flush();

      expect(api.requests['/builds']).toBeUndefined();

      // flush a snapshot to create a build
      percy.snapshot('http://localhost:8000');
      await percy.flush();

      expect(api.requests['/builds']).toBeDefined();
    });

    it('does not create a build when uploads are skipped', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', skipUploads: true });
      await expectAsync(percy.start()).toBeResolved();
      expect(api.requests['/builds']).toBeUndefined();

      // process deferred uploads
      await percy.flush();

      expect(api.requests['/builds']).toBeUndefined();

      // stopping should also skip uploads
      await percy.stop();

      expect(api.requests['/builds']).toBeUndefined();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Build not created'
      ]));
    });

    it('does not launch the browser and skips uploads when dry-running', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', dryRun: true });
      await expectAsync(percy.start()).toBeResolved();
      expect(percy.browser.isConnected()).toBe(false);
      expect(api.requests['/builds']).toBeUndefined();

      await percy.stop();

      expect(api.requests['/builds']).toBeUndefined();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Build not created'
      ]));
    });

    it('stops accepting snapshots when a queued build fails to be created', async () => {
      api.reply('/builds', () => [401, {
        errors: [{ detail: 'build error' }]
      }]);

      percy = new Percy({ token: 'PERCY_TOKEN', deferUploads: true });
      await expectAsync(percy.start()).toBeResolved();

      await expectAsync(percy.snapshot({
        name: 'Snapshot 1',
        url: 'http://localhost:8000'
      })).toBeResolved();

      expect(api.requests['/builds']).toBeUndefined();
      expect(api.requests['/builds/123/snapshots']).toBeUndefined();

      // process deferred uploads
      await percy.flush();

      expect(api.requests['/builds']).toBeDefined();
      expect(api.requests['/builds/123/snapshots']).toBeUndefined();

      // throws synchronously
      expect(() => percy.snapshot({
        name: 'Snapshot 2',
        url: 'http://localhost:8000'
      })).toThrowError('Failed to create build');

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Percy has started!'
      ]));
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Failed to create build',
        '[percy] Error: build error'
      ]));
    });

    it('stops accepting snapshots when an in-progress build fails', async () => {
      api.reply('/builds/123/snapshots', () => [422, {
        errors: [{
          detail: 'Build has failed',
          source: { pointer: '/data/attributes/build' }
        }]
      }]);

      // create a new instance with default concurrency
      percy = new Percy({ token: 'PERCY_TOKEN', snapshot: { widths: [1000] } });
      await percy.start();

      await Promise.all([
        // upload will eventually fail
        percy.snapshot({
          url: 'http://localhost:8000/snapshot-1'
        }),
        // should not upload — bumped from 100ms to 1000ms so snapshot-1's
        // upload reliably fails first even when CI runs the suite slowly
        percy.snapshot({
          url: 'http://localhost:8000/snapshot-2',
          waitForTimeout: 1000
        })
      ]);

      await percy.idle();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Encountered an error uploading snapshot: /snapshot-1',
        '[percy] Error: Build has failed'
      ]));

      expect(api.requests['/builds/123/snapshots'].length).toEqual(1);

      // stops accepting snapshots
      expect(() => percy.snapshot({
        name: 'Snapshot 2',
        url: 'http://localhost:8000'
      })).toThrowError('Build has failed');
    });

    it('skips system check if proxy already present', async () => {
      process.env.HTTP_PROXY = 'some-proxy';
      const mockDetectProxy = spyOn(DetectProxy.prototype, 'getSystemProxy').and.returnValue([{ type: 'HTTP', host: 'proxy.example.com', port: 8080 }]);
      await expectAsync(percy.start()).toBeResolved();

      expect(mockDetectProxy).not.toHaveBeenCalled();
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!'
      ]);
      delete process.env.HTTP_PROXY;
    });

    it('takes no action when no proxy is detected', async () => {
      spyOn(DetectProxy.prototype, 'getSystemProxy').and.returnValue([]);
      await expectAsync(percy.start()).toBeResolved();

      expect(logger.stdout).toEqual([
        '[percy] Percy has started!'
      ]);
    });

    it('checks for system level proxy and print warning', async () => {
      spyOn(DetectProxy.prototype, 'getSystemProxy').and.returnValue([{ type: 'HTTP', host: 'proxy.example.com', port: 8080 }]);
      await expectAsync(percy.start()).toBeResolved();

      expect(logger.stderr).toEqual([
        '[percy] We have detected a system level proxy in your system. use HTTP_PROXY or HTTPS_PROXY env vars or To auto apply proxy set useSystemProxy: true under percy in config file'
      ]);
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!'
      ]);
    });

    it('checks for system level proxy and auto apply', async () => {
      spyOn(DetectProxy.prototype, 'getSystemProxy').and.returnValue([
        { type: 'HTTP', host: 'proxy.example.com', port: 8080 },
        { type: 'HTTPS', host: 'secureproxy.example.com', port: 8443 },
        { type: 'SOCK', host: 'sockproxy.example.com', port: 8081 }
      ]);

      percy = new Percy({ token: 'PERCY_TOKEN', percy: { useSystemProxy: true } });
      await percy.start();

      expect(process.env.HTTPS_PROXY).toEqual('https://secureproxy.example.com:8443');
      expect(process.env.HTTP_PROXY).toEqual('http://proxy.example.com:8080');
      delete process.env.HTTPS_PROXY;
      delete process.env.HTTP_PROXY;
    });

    it('should not cause error when failed to detect system level proxy', async () => {
      spyOn(DetectProxy.prototype, 'getSystemProxy').and.rejectWith('some error');
      await expectAsync(percy.start()).toBeResolved();
    });
  });

  describe('#startBuild()', () => {
    it('returns the current build without creating one when percy has not started', async () => {
      // readyState is null before start()
      let result = await generatePromise(percy.yield.startBuild());
      expect(result).toBe(percy.build);
      expect(api.requests['/builds']).toBeUndefined();
    });

    it('returns the existing build without re-creating it when one already exists', async () => {
      spyOn(percy.browser, 'launch');
      await percy.start();
      expect(percy.build.id).toBeDefined();
      let buildCount = api.requests['/builds'].length;

      let result = await generatePromise(percy.yield.startBuild());

      expect(result).toBe(percy.build);
      // the memoized queue start means no additional build is created
      expect(api.requests['/builds'].length).toEqual(buildCount);
    });

    it('returns the build without re-creating it when a prior creation errored', async () => {
      percy.readyState = 1;
      percy.build = { error: 'build creation failed' };

      let result = await generatePromise(percy.yield.startBuild());

      expect(result).toEqual({ error: 'build creation failed' });
      expect(api.requests['/builds']).toBeUndefined();

      // neutralize afterEach stop() for this hand-set state
      percy.readyState = null;
    });

    it('creates the build up front when uploads are deferred', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', snapshot: { widths: [1000] }, deferUploads: true });
      spyOn(percy.browser, 'launch');
      await percy.start();
      // deferred: the build is not created during start()
      expect(percy.build?.id).toBeUndefined();

      let result = await generatePromise(percy.yield.startBuild());

      expect(percy.build.id).toBeDefined();
      expect(result).toBe(percy.build);
      expect(api.requests['/builds']).toBeDefined();
    });
  });

  describe('#stop()', () => {
    // stop the previously started instance and clear requests
    async function reset(options) {
      await percy.stop().then(() => logger.reset());
      Object.keys(api.requests).map(k => delete api.requests[k]);
      percy = await Percy.start({ token: 'PERCY_TOKEN', ...options });
    }

    beforeEach(async () => {
      await percy.start();
    });

    it('finalizes the build', async () => {
      await expectAsync(percy.stop()).toBeResolved();
      expect(api.requests['/builds/123/finalize']).toBeDefined();

      // This is the condition for no snapshot command was called
      expect(logger.stderr).toEqual([
        '[percy] Detected error for percy build',
        '[percy] Failure: Snapshot command was not called',
        '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
        '[percy] Suggestion: Try using percy snapshot command to take snapshots',
        '[percy] Refer to the below Doc Links for the same',
        '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
      ]);

      expect(logger.stdout).toContain(
        '[percy] Finalized build #1: https://percy.io/test/test/123'
      );
    });

    it('stops the server', async () => {
      let { request } = await import('./helpers/request.js');
      await expectAsync(request('http://localhost:5338', false)).toBeResolved();
      await expectAsync(percy.stop()).toBeResolved();
      expect(percy.server.listening).toBe(false);
    });

    it('closes the browser instance', async () => {
      expect(percy.browser.isConnected()).toBe(true);
      await expectAsync(percy.stop()).toBeResolved();
      expect(percy.browser.isConnected()).toBe(false);
    });

    it('clears the per-session device-inset cache', async () => {
      percy.maestroInsetCache.set('some-session', { statusBarHeight: 141, navBarHeight: 0 });
      await expectAsync(percy.stop()).toBeResolved();
      expect(percy.maestroInsetCache.size).toBe(0);
    });

    it('clears pending tasks and logs when force stopping', async () => {
      await reset({ deferUploads: true });
      await expectAsync(percy.stop(true)).toBeResolved();

      // no build should be created or finalized
      expect(api.requests['/builds']).toBeUndefined();
      expect(api.requests['/builds/123/finalize']).toBeUndefined();

      expect(logger.stdout).toContain(
        '[percy] Stopping percy...'
      );
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Build not created'
      ]));
    });

    it('logs when stopping with pending snapshots', async () => {
      // don't wait for the snapshot so we can see the right log
      percy.snapshot({
        name: 'test snapshot',
        url: 'http://localhost:8000',
        domSnapshot: '<html></html>'
      });

      await expectAsync(percy.stop()).toBeResolved();

      expect(logger.stderr).toEqual([]);
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Processing 1 snapshot...',
        '[percy] Snapshot taken: test snapshot',
        '[percy] Finalized build #1: https://percy.io/test/test/123'
      ]));
    });

    it('logs the total number of snapshots when dry-running', async () => {
      await reset({ dryRun: true });

      percy.snapshot('http://localhost:8000/one');
      percy.snapshot('http://localhost:8000/two');
      percy.snapshot('http://localhost:8000/three');

      await expectAsync(percy.stop()).toBeResolved();

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Snapshot found: /one',
        '[percy] Snapshot found: /two',
        '[percy] Snapshot found: /three',
        '[percy] Found 3 snapshots'
      ]));
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Build not created'
      ]));
    });

    it('cleans up the server and browser before finalizing', async () => {
      api.reply('/builds/123/finalize', () => [401, {
        errors: [{ detail: 'finalize error' }]
      }]);

      await expectAsync(percy.stop()).toBeRejectedWithError('finalize error');
      expect(percy.server.listening).toBe(false);
      expect(percy.browser.isConnected()).toBe(false);
    });

    it('does not clean up if canceled while waiting on pending tasks', async () => {
      let snapshots = [
        percy.snapshot('http://localhost:8000/one'),
        percy.snapshot('http://localhost:8000/two'),
        percy.snapshot('http://localhost:8000/three')
      ];

      let ctrl = new AbortController();
      // #yield.stop returns a generator that can be aborted
      let stopped = generatePromise(percy.yield.stop(), ctrl.signal);

      // wait until the first snapshot is done before canceling
      await snapshots[0];
      ctrl.abort();

      await expectAsync(stopped).toBeRejected();
      expect(percy.readyState).toEqual(1);
      expect(percy.server.listening).toBe(true);
      expect(percy.browser.isConnected()).toBe(true);
      expect(api.requests['/builds/123/finalize']).toBeUndefined();

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Percy has started!',
        '[percy] Processing 3 snapshots...',
        '[percy] Snapshot taken: /one'
      ]));

      // stop without canceling to verify it still works
      await percy.stop();

      expect(percy.readyState).toEqual(3);
      expect(percy.server.listening).toBe(false);
      expect(percy.browser.isConnected()).toBe(false);
      expect(api.requests['/builds/123/finalize']).toBeDefined();

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Snapshot taken: /two',
        '[percy] Snapshot taken: /three'
      ]));
    });

    it('does not error if the browser was never launched', async () => {
      await reset({ dryRun: true });

      percy.snapshot('http://localhost:8000');

      expect(percy.browser.isConnected()).toBe(false);
      await expectAsync(percy.stop()).toBeResolved();
      expect(percy.browser.isConnected()).toBe(false);

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Found 1 snapshot'
      ]));
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Build not created'
      ]));
    });

    it('logs when the build has failed upstream', async () => {
      api.reply('/builds/123/snapshots', () => [422, {
        errors: [
          { detail: 'Cannot create snapshot in failed builds' },
          { detail: 'Build has failed', source: { pointer: '/data/attributes/build' } }
        ]
      }]);

      // does not fail on upstream errors
      await percy.snapshot({
        name: 'test snapshot',
        url: 'http://localhost:8000',
        domSnapshot: '<html></html>'
      });

      await expectAsync(percy.stop()).toBeResolved();

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Snapshot taken: test snapshot'
      ]));
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Encountered an error uploading snapshot: test snapshot',
        '[percy] Error: Build has failed',
        '[percy] Build #1 failed: https://percy.io/test/test/123'
      ]));
    });
  });

  describe('#idle()', () => {
    beforeEach(async () => {
      await percy.start();
    });

    it('resolves after snapshots idle', async () => {
      percy.snapshot({
        name: 'test snapshot',
        url: 'http://localhost:8000',
        domSnapshot: '<html></html>',
        widths: [1000]
      });

      expect(api.requests['/builds/123/snapshots']).toBeUndefined();
      await percy.idle();
      expect(api.requests['/builds/123/snapshots']).toHaveSize(1);
    });
  });

  describe('#flush()', () => {
    let snapshots;

    beforeEach(async () => {
      snapshots = [];

      percy = await Percy.start({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        deferUploads: true
      });

      for (let i = 0; i < 3; i++) {
        let resolve, deferred = new Promise(r => (resolve = r));
        deferred = deferred.then(() => [200, 'text/html', `#${i}`]);
        server.reply(`/deferred/${i}`, () => deferred);

        let promise = percy.snapshot(`http://localhost:8000/deferred/${i}`);
        snapshots.push({ resolve, deferred, promise });
      }
    });

    afterEach(() => {
      // no hanging promises
      for (let { resolve } of snapshots) resolve();
    });

    it('resolves after flushing all snapshots', async () => {
      let all = Promise.all(snapshots.map(s => s.promise));
      let flush = percy.flush();

      await expectAsync(flush).toBePending();
      await expectAsync(all).toBePending();

      snapshots[0].resolve();
      snapshots[1].resolve();
      await expectAsync(flush).toBePending();
      await expectAsync(all).toBePending();

      snapshots[2].resolve();
      await expectAsync(flush).toBeResolved();
      await expectAsync(all).toBeResolved();
    });

    it('resolves after flushing one or more named snapshots', async () => {
      let flush1 = percy.flush(
        { name: '/deferred/1' }
      );

      await expectAsync(flush1).toBePending();
      await expectAsync(snapshots[0].promise).toBePending();
      await expectAsync(snapshots[1].promise).toBePending();
      await expectAsync(snapshots[2].promise).toBePending();

      snapshots[1].resolve();
      await expectAsync(flush1).toBeResolved();
      await expectAsync(snapshots[0].promise).toBePending();
      await expectAsync(snapshots[1].promise).toBeResolved();
      await expectAsync(snapshots[2].promise).toBePending();

      let flush2 = percy.flush([
        { name: '/deferred/0' },
        { name: '/deferred/2' }
      ]);

      snapshots[2].resolve();
      await expectAsync(flush2).toBePending();
      await expectAsync(snapshots[0].promise).toBePending();
      await expectAsync(snapshots[1].promise).toBeResolved();
      await expectAsync(snapshots[2].promise).toBeResolved();

      snapshots[0].resolve();
      await expectAsync(flush2).toBeResolved();
      await expectAsync(snapshots[0].promise).toBeResolved();
      await expectAsync(snapshots[1].promise).toBeResolved();
      await expectAsync(snapshots[2].promise).toBeResolved();
    });
  });

  describe('#upload()', () => {
    it('errors when not running', async () => {
      await percy.stop();
      expect(() => percy.upload({})).toThrowError('Not running');
    });

    it('pushes snapshots to the internal queue', async () => {
      await percy.start();
      expect(api.requests['/builds/123/snapshots']).toBeUndefined();
      await percy.upload({ name: 'Snapshot 1' });
      expect(api.requests['/builds/123/snapshots']).toHaveSize(1);
      await percy.upload([{ name: 'Snapshot 2' }, { name: 'Snapshot 3' }]);
      expect(api.requests['/builds/123/snapshots']).toHaveSize(3);
    });

    it('can provide a resources function to evaluate within the queue', async () => {
      let resources = jasmine.createSpy('resources').and.returnValue([
        { sha: 'eval1', url: '/eval-1', content: 'foo' },
        { sha: 'eval2', url: '/eval-2', content: 'bar' }
      ]);

      await percy.start();
      await percy.upload({ name: 'Snapshot', resources });
      expect(resources).toHaveBeenCalled();

      expect(api.requests['/builds/123/snapshots']).toHaveSize(1);
      expect(api.requests['/builds/123/resources']).toHaveSize(2);
      expect(api.requests['/snapshots/4567/finalize']).toHaveSize(1);

      let partial = jasmine.objectContaining;
      expect(api.requests['/builds/123/snapshots'][0])
        .toHaveProperty('body.data.relationships.resources.data', [
          partial({ attributes: partial({ 'resource-url': '/eval-1' }) }),
          partial({ attributes: partial({ 'resource-url': '/eval-2' }) })
        ]);
    });

    it('can push snapshot comparisons to the internal queue', async () => {
      await percy.start();

      await percy.upload({
        name: 'Snapshot',
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }, { content: 'bar' }]
      });

      expect(api.requests['/builds/123/snapshots']).toHaveSize(1);
      expect(api.requests['/snapshots/4567/comparisons']).toHaveSize(1);
      expect(api.requests['/comparisons/891011/tiles']).toHaveSize(2);
      expect(api.requests['/comparisons/891011/finalize']).toHaveSize(1);
      expect(api.requests['/snapshots/4567/finalize']).toBeUndefined();

      expect(logger.stderr).toEqual([]);
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!',
        '[percy] Snapshot taken: Snapshot'
      ]);
    });

    it('should push snapshot comparisons to the wait for snapshot queue', async () => {
      const mockResolve = jasmine.createSpy('resolve');
      const mockReject = jasmine.createSpy('reject');
      await percy.start();

      await percy.upload({
        name: 'Snapshot',
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }, { content: 'bar' }],
        sync: true
      }, { resolve: mockResolve, reject: mockReject });

      await percy.idle();
      expect(api.requests['/builds/123/snapshots']).toHaveSize(1);
      expect(api.requests['/snapshots/4567/comparisons']).toHaveSize(1);
      expect(api.requests['/comparisons/891011/tiles']).toHaveSize(2);
      expect(api.requests['/comparisons/891011/finalize']).toHaveSize(1);
      expect(api.requests['/snapshots/4567/finalize']).toBeUndefined();

      expect(logger.stderr).toEqual([]);
      expect(percy.syncQueue.jobs).toHaveSize(1);
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!',
        '[percy] Snapshot taken: Snapshot',
        '[percy] Waiting for snapshot \'Snapshot\' to be completed'
      ]);
    });

    it('does not wait on sync snapshot comparisons nobody is waiting for', async () => {
      await percy.start();

      // e.g. the comparison upload route, which passes no callbacks
      await percy.upload({
        name: 'Snapshot',
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }],
        sync: true
      });

      await percy.idle();
      expect(api.requests['/comparisons/891011/finalize']).toHaveSize(1);
      expect(percy.syncQueue.jobs).toHaveSize(0);
      expect(logger.stderr).toEqual([]);
    });

    it('does not throw for failed sync uploads nobody is waiting for', async () => {
      api.reply('/snapshots/4567/comparisons', () => [422, {
        errors: [{ detail: 'Invalid comparison' }]
      }]);

      await percy.start();

      await expectAsync(percy.upload({
        name: 'Snapshot',
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }],
        sync: true
      })).toBeResolved();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Encountered an error uploading snapshot: Snapshot'
      ]));
      expect(logger.stderr.join()).not.toContain('TypeError');
    });

    it('rejects sync uploads once the build has failed upstream', async () => {
      api.reply('/snapshots/4567/comparisons', () => [422, {
        errors: [
          { detail: 'Cannot create snapshot in failed builds' },
          { detail: 'Build has failed', source: { pointer: '/data/attributes/build' } }
        ]
      }]);

      await percy.start();

      let upload = name => new Promise((resolve, reject) => {
        percy.upload({
          name,
          tag: { name: 'device' },
          tiles: [{ content: 'foo' }],
          sync: true
        }, { resolve, reject }).catch(reject);
      });

      // the upload the API rejects, then one sent after the build has failed
      await expectAsync(upload('Snapshot 1')).toBeRejectedWithError('Build has failed');
      await expectAsync(upload('Snapshot 2')).toBeRejectedWithError('Build has failed');
    });

    it('rejects sync uploads the API ignores as duplicates', async () => {
      api.reply('/snapshots/4567/comparisons', () => [400, {
        errors: [{ status: 'bad_request' },
          { detail: 'The name of each snapshot must be unique ...' }]
      }]);

      await percy.start();

      await expectAsync(new Promise((resolve, reject) => {
        percy.upload({
          name: 'Snapshot',
          tag: { name: 'device' },
          tiles: [{ content: 'foo' }],
          sync: true
        }, { resolve, reject }).catch(reject);
      })).toBeRejectedWithError(
        'Ignored duplicate snapshot. The name of each snapshot must be unique ...'
      );
    });

    it('does not reject non-sync uploads once the build has failed upstream', async () => {
      api.reply('/snapshots/4567/comparisons', () => [422, {
        errors: [
          { detail: 'Build has failed', source: { pointer: '/data/attributes/build' } }
        ]
      }]);

      await percy.start();

      let upload = name => percy.upload({
        name,
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }]
      });

      await expectAsync(upload('Snapshot 1')).toBeResolved();
      expect(percy.build.error).toEqual('Build has failed');
      await expectAsync(upload('Snapshot 2')).toBeResolved();

      // sync without callbacks (e.g. the comparison upload route) nobody is waiting on
      await expectAsync(percy.upload({
        name: 'Snapshot 3',
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }],
        sync: true
      })).toBeResolved();
    });

    it('rejects queued sync uploads when the build fails while they wait', async () => {
      api.reply('/snapshots/4567/comparisons', req => {
        // hold the failure so the other uploads queue behind it
        req.delay = 500;
        return [422, {
          errors: [
            { detail: 'Build has failed', source: { pointer: '/data/attributes/build' } }
          ]
        }];
      });

      await percy.start();

      let upload = (name, callback = true) => new Promise((resolve, reject) => {
        percy.upload({
          name,
          tag: { name: 'device' },
          tiles: [{ content: 'foo' }],
          sync: true
        }, callback ? { resolve, reject } : null).then(resolve, reject);
      });

      // with a concurrency of 1, the first failure closes the queue while the rest
      // wait (the next one may already be dequeued by then); every sync caller,
      // sent or aborted while queued, must reject with the build error
      let failed = [upload('Snapshot 1'), upload('Snapshot 2')];
      let noCallback = upload('Snapshot 3', false);
      let queued = upload('Snapshot 4');

      await Promise.all([
        ...[...failed, queued].map(u => expectAsync(u).toBeRejectedWithError('Build has failed')),
        // a queued sync upload without callbacks is aborted without throwing
        expectAsync(noCallback).toBeResolved()
      ]);
      // the uploads queued behind the first two (Snapshots 3 and 4) never reached the API
      expect(api.requests['/snapshots/4567/comparisons'].length).toBeLessThan(3);
    });

    it('rejects queued sync uploads when percy is force stopped', async () => {
      api.reply('/snapshots/4567/comparisons', req => {
        // hold the first upload so the next one stays queued
        req.delay = 500;
        return [201, { data: { id: '891011' } }];
      });

      await percy.start();

      let upload = name => new Promise((resolve, reject) => {
        percy.upload({
          name,
          tag: { name: 'device' },
          tiles: [{ content: 'foo' }],
          sync: true
        }, { resolve, reject }).catch(reject);
      });

      upload('Snapshot 1').catch(() => {});
      let queued = upload('Snapshot 2');

      let aborted = expectAsync(queued).toBeRejectedWithError(
        'Snapshot upload was cancelled before it finished, because Percy stopped or a newer snapshot with the same name replaced it'
      );
      await percy.stop(true);
      await aborted;
    });

    it('should raise warning in case of upload command with sync', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info',
        deferUploads: true,
        skipDiscovery: true
      });
      await percy.start();

      percy.upload({
        name: 'Snapshot',
        tag: { name: 'device' },
        tiles: [{ content: 'foo' }, { content: 'bar' }],
        sync: true
      });

      await percy.flush();
      expect(api.requests['/builds/123/snapshots']).toHaveSize(1);
      expect(api.requests['/snapshots/4567/comparisons']).toHaveSize(1);
      expect(api.requests['/comparisons/891011/tiles']).toHaveSize(2);
      expect(api.requests['/comparisons/891011/finalize']).toHaveSize(1);
      expect(api.requests['/snapshots/4567/finalize']).toBeUndefined();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] The Synchronous CLI functionality is not compatible with upload command.'
      ]));
      expect(percy.syncQueue.jobs).toHaveSize(0);
    });

    it('errors when missing any required properties', async () => {
      await percy.start();

      expect(() => percy.upload({
        tag: { name: 'device' },
        tiles: [{ content: 'missing' }]
      })).toThrowError('Missing required snapshot name');

      expect(() => percy.upload({
        name: 'Missing tag name',
        tiles: [{ content: 'missing' }]
      })).toThrowError('Missing required tag name for comparison');
    });

    describe('with Dynamic Island options', () => {
      // shapes as sent by the App Percy Python SDK (snake_case)
      let rect = { x: 157.33, y: 14, width: 125.33, height: 36.67 };
      let screen = { width: 440, height: 956 };
      let island = () => ({
        name: 'Snapshot',
        tag: { name: 'iPhone', osName: 'iOS' },
        tiles: [{ sha: 'abc-123' }],
        dynamic_island_rect: { ...rect },
        screen_size_points: { ...screen },
        device_orientation: 'LANDSCAPE'
      });

      let attributes = () => api.requests['/snapshots/4567/comparisons'][0].body.data.attributes;
      let islandAttributes = () => Object.keys(attributes()).filter(k => /^(dynamic-island|screen-size|device-orient)/.test(k));

      let startWithConfig = async snapshot => {
        percy = new Percy({ token: 'PERCY_TOKEN', snapshot });
        await percy.start();
      };

      it('passes the fields through to the comparison', async () => {
        await percy.start();
        await percy.upload({ ...island(), dynamic_island: true });

        expect(attributes()).toEqual(jasmine.objectContaining({
          'dynamic-island': true,
          'dynamic-island-rect': rect,
          'screen-size-points': screen,
          'device-orientation': 'LANDSCAPE'
        }));
        expect(logger.stderr).not.toContain('[percy] Invalid upload options:');
      });

      it('accepts every supported orientation', async () => {
        await percy.start();

        for (let orientation of ['PORTRAIT', 'LANDSCAPE', 'UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT']) {
          await percy.upload({ ...island(), device_orientation: orientation });
        }

        expect(api.requests['/snapshots/4567/comparisons'].map(r => (
          r.body.data.attributes['device-orientation']
        ))).toEqual(['PORTRAIT', 'LANDSCAPE', 'UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT']);
        expect(logger.stderr).not.toContain('[percy] Invalid upload options:');
      });

      it('does not send the fields for comparisons without them', async () => {
        await startWithConfig({ dynamicIsland: true });
        await percy.upload({ name: 'Snapshot', tag: { name: 'Pixel' }, tiles: [{ sha: 'abc-123' }] });

        expect(islandAttributes()).toEqual([]);
      });

      it('applies the config default when only geometry is sent', async () => {
        await startWithConfig({ dynamicIsland: true });
        await percy.upload(island());

        expect(attributes()).toEqual(jasmine.objectContaining({
          'dynamic-island': true,
          'dynamic-island-rect': rect
        }));
      });

      it('sends the geometry turned off without a config default', async () => {
        await percy.start();
        await percy.upload(island());

        expect(attributes()).toEqual(jasmine.objectContaining({
          'dynamic-island': false,
          'dynamic-island-rect': rect
        }));
      });

      it('lets the per-screenshot value win over the config default', async () => {
        await startWithConfig({ dynamicIsland: true });
        await percy.upload({ ...island(), dynamic_island: false });
        expect(attributes()['dynamic-island']).toBe(false);
      });

      it('sends a per-screenshot opt-in even without geometry', async () => {
        await percy.start();
        await percy.upload({ name: 'Snapshot', tag: { name: 'iPhone' }, tiles: [{ sha: 'abc-123' }], dynamic_island: true });

        expect(attributes()).toEqual(jasmine.objectContaining({
          'dynamic-island': true,
          'dynamic-island-rect': null,
          'screen-size-points': null,
          'device-orientation': null
        }));
      });

      it('drops an unknown orientation instead of sending it', async () => {
        await percy.start();
        await percy.upload({ ...island(), dynamic_island: true, device_orientation: 'SIDEWAYS' });

        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy] Invalid upload options:',
          jasmine.stringMatching(/- deviceOrientation: /)
        ]));
        expect(attributes()).toEqual(jasmine.objectContaining({
          'dynamic-island': true,
          'dynamic-island-rect': rect,
          'device-orientation': null
        }));
      });

      it('drops a non-boolean opt-in and falls back to the config default', async () => {
        await startWithConfig({ dynamicIsland: true });
        await percy.upload({ ...island(), dynamic_island: 'yes' });

        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy] - dynamicIsland: must be a boolean, received a string'
        ]));
        expect(attributes()['dynamic-island']).toBe(true);
      });

      for (let [desc, invalid, message] of [
        ['is missing a member', { x: 1, y: 2, width: 3 }, '- dynamicIslandRect.height: missing required property'],
        ['has a negative position', { ...rect, x: -1 }, '- dynamicIslandRect.x: must be >= 0'],
        ['has a zero size', { ...rect, width: 0 }, '- dynamicIslandRect.width: must be > 0'],
        ['has a non-number member', { ...rect, y: '14' }, '- dynamicIslandRect.y: must be a number, received a string'],
        ['has an unknown member', { ...rect, radius: 18 }, '- dynamicIslandRect.radius: unknown property'],
        ['is not an object', 'rect', '- dynamicIslandRect: must be an object, received a string']
      ]) {
        it(`drops the whole rect when it ${desc}`, async () => {
          await startWithConfig({ dynamicIsland: true });
          await percy.upload({ ...island(), dynamic_island_rect: invalid });

          expect(logger.stderr).toEqual(jasmine.arrayContaining([`[percy] ${message}`]));
          // not clamped or partially sent, and the config default needs geometry to apply
          expect(islandAttributes()).toEqual([]);
        });
      }

      it('drops the whole screen size when it is invalid', async () => {
        await percy.start();
        await percy.upload({ ...island(), screen_size_points: { width: 440, height: -1 } });

        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy] - screenSizePoints.height: must be > 0'
        ]));
        expect(attributes()).toEqual(jasmine.objectContaining({
          'dynamic-island-rect': rect,
          'screen-size-points': null
        }));
      });

      it('keeps the config default out of web snapshots', async () => {
        await startWithConfig({ dynamicIsland: true });
        await percy.snapshot({ name: 'Web', url: 'http://localhost:8000', domSnapshot: '<html></html>' });

        expect(logger.stderr).not.toEqual(jasmine.arrayContaining([
          jasmine.stringMatching(/dynamicIsland/)
        ]));
        expect(api.requests['/builds/123/snapshots'][0].body.data.attributes)
          .not.toEqual(jasmine.objectContaining({ 'dynamic-island': jasmine.anything() }));
      });

      it('validates the config option', () => {
        expect(new Percy({ snapshot: { dynamicIsland: true } }).config.snapshot.dynamicIsland).toBe(true);
        expect(new Percy({ snapshot: { dynamicIsland: 'yes' } }).config.snapshot.dynamicIsland).toBeUndefined();
      });
    });

    it('warns about invalid snapshot comparison options', async () => {
      await percy.start();

      await percy.upload({
        name: 'Snapshot',
        external_debug_url: 'localhost',
        some_other_rand_prop: 'random value',
        tag: { name: 'device', foobar: 'baz' },
        tiles: [{ content: 'foo' }, { content: [123] }]
      });

      expect(api.requests['/snapshots/4567/comparisons']).toHaveSize(1);
      expect(api.requests['/comparisons/891011/tiles']).toHaveSize(1);

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Invalid upload options:',
        '[percy] - someOtherRandProp: unknown property',
        '[percy] - tag.foobar: unknown property',
        '[percy] - tiles[1].content: must be a string, received an array'
      ]));
      expect(logger.stdout).toEqual([
        '[percy] Percy has started!',
        '[percy] Snapshot taken: Snapshot'
      ]);
    });

    it('can cancel pending pushed snapshots', async () => {
      percy = await Percy.start({
        token: 'PERCY_TOKEN',
        deferUploads: true
      });

      let ctrl = new AbortController();
      let promised = generatePromise((
        percy.yield.upload({ name: 'Snapshot' })
      ), ctrl.signal);

      await expectAsync(promised).toBePending();

      ctrl.abort();
      await expectAsync(promised)
        .toBeRejectedWith(ctrl.signal.reason);

      await percy.stop();
      expect(api.requests['/builds']).toBeUndefined();
      expect(api.requests['/builds/123/snapshots']).toBeUndefined();
    });
  });

  describe('#shouldSkipAssetDiscovery', () => {
    it('should return true if testing is true', () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info',
        testing: true
      });
      expect(percy.shouldSkipAssetDiscovery(percy.client.tokenType())).toBe(true);
    });

    it('should return false if token is not set', () => {
      percy = new Percy({
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      expect(percy.shouldSkipAssetDiscovery(percy.client.tokenType())).toBe(false);
    });

    it('should return false if web token is set', () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      expect(percy.shouldSkipAssetDiscovery(percy.client.tokenType())).toBe(false);
    });

    it('should return true if auto token is set', () => {
      percy = new Percy({
        token: 'auto_PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      expect(percy.shouldSkipAssetDiscovery(percy.client.tokenType())).toBe(true);
    });

    it('should return false if visual scanner token is set', () => {
      percy = new Percy({
        token: 'vmw_PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      expect(percy.shouldSkipAssetDiscovery(percy.client.tokenType())).toBe(false);
    });
  });

  describe('sendBuildLogs', () => {
    it('should return if PERCY_TOKEN is not set', async () => {
      delete process.env.PERCY_TOKEN;
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      await expectAsync(percy.sendBuildLogs()).toBeResolved();
      expect(api.requests['/logs']).not.toBeDefined();
    });

    it('should not add CI logs if PERCY_CLIENT_ERROR_LOGS is false', async () => {
      process.env.PERCY_TOKEN = 'PERCY_TOKEN';
      process.env.PERCY_CLIENT_ERROR_LOGS = 'false';
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });

      percy.log.info('cli_test');
      percy.log.info('ci_test', {}, true);
      const logsObject = {
        clilogs: logger.instance.query(() => true)
      };

      const content = base64encode(Pako.gzip(JSON.stringify(logsObject)));
      await expectAsync(percy.sendBuildLogs()).toBeResolved();
      expect(api.requests['/logs']).toBeDefined();
      expect(api.requests['/logs'][0].method).toBe('POST');
      expect(api.requests['/logs'][0].body).toEqual({
        data: {
          content: content,
          service_name: 'cli',
          base64encoded: true
        }
      });
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        "[percy] Build's CLI logs sent successfully. Please share this log ID with Percy team in case of any issues - random_sha"
      ]));
    });

    it('should add CI logs if PERCY_CLIENT_ERROR_LOGS is not present', async () => {
      process.env.PERCY_TOKEN = 'PERCY_TOKEN';
      delete process.env.PERCY_CLIENT_ERROR_LOGS;
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      percy.build = { id: 1 };
      percy.log.info('cli_test');
      percy.log.info('ci_test', {}, true);
      const logsObject = {
        clilogs: logger.instance.query(log => log.debug !== 'ci'),
        cilogs: logger.instance.query(log => log.debug === 'ci')
      };

      const content = base64encode(Pako.gzip(JSON.stringify(logsObject)));
      await expectAsync(percy.sendBuildLogs()).toBeResolved();
      expect(api.requests['/logs']).toBeDefined();
      expect(api.requests['/logs'][0].method).toBe('POST');
      expect(api.requests['/logs'][0].body).toEqual({
        data: {
          content: content,
          service_name: 'cli',
          build_id: 1,
          reference_id: 'build_1',
          base64encoded: true
        }
      });
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        "[percy] Build's CLI and CI logs sent successfully. Please share this log ID with Percy team in case of any issues - random_sha"
      ]));
    });

    it('redacts secrets from CLI logs, not just CI logs', async () => {
      process.env.PERCY_TOKEN = 'PERCY_TOKEN';
      delete process.env.PERCY_CLIENT_ERROR_LOGS;
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      percy.build = { id: 1 };

      // Matches the "AWS cred file info" rule in secretPatterns.yml, which keys
      // on the bare `aws_secret_access_key` keyword rather than on a key value.
      // That exercises redaction without committing anything credential-shaped:
      // a real key literal trips Semgrep's hardcoded-credential rule, and an
      // inline `// nosemgrep` only zeroes semgrep's own blocking count -- the
      // finding still reaches the SARIF and surfaces as a code-scanning alert.
      // The unit under test here is sendBuildLogs applying redactSecrets, not
      // any particular regex in the pattern file, so any matching string works.
      const secretish = 'aws_secret_access_key';

      // A CLI-side log entry can carry upstream response text, so it needs the
      // same redaction cilogs already gets. `percy.log` is a namespace group
      // bound as log(name, level, ...), so a CI-tagged entry has to be written
      // through the instance directly -- passing a third arg to
      // percy.log.info() does nothing, since log() only takes (message, meta).
      percy.log.info(`leaked from upstream: ${secretish}`);
      logger.instance.log('ci', 'info', `ci side: ${secretish}`);

      await expectAsync(percy.sendBuildLogs()).toBeResolved();
      expect(api.requests['/logs']).toBeDefined();

      const sent = JSON.parse(Pako.ungzip(
        Buffer.from(api.requests['/logs'][0].body.data.content, 'base64'),
        { to: 'string' }
      ));

      const clilogs = JSON.stringify(sent.clilogs);
      const cilogs = JSON.stringify(sent.cilogs);
      // Both halves must be present, or an assertion below passes vacuously.
      expect(sent.clilogs.length).toBeGreaterThan(0);
      expect(sent.cilogs.length).toBeGreaterThan(0);
      expect(clilogs).not.toContain(secretish);
      expect(clilogs).toContain('[REDACTED]');
      expect(cilogs).not.toContain(secretish);
      expect(cilogs).toContain('[REDACTED]');
    });

    it('should catch the error in sending build logs', async () => {
      process.env.PERCY_TOKEN = 'PERCY_TOKEN';
      delete process.env.PERCY_CLIENT_ERROR_LOGS;
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      spyOn(percy.client, 'sendBuildLogs').and.rejectWith('error');
      await expectAsync(percy.sendBuildLogs()).toBeResolved();
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Could not send the builds logs'
      ]));
    });
  });

  describe('#suggestionsForFix', () => {
    beforeEach(() => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 },
        clientInfo: 'client-info',
        environmentInfo: 'env-info'
      });
      percy.build = { id: 1 };
    });

    describe('when suggestionResponse.length > 0', () => {
      describe('for build level error', () => {
        it('should log failureReason, suggestion, and doc links', async () => {
          spyOn(percy.client, 'getErrorAnalysis').and.returnValue([{
            suggestion: 'some suggestion',
            reason_message: 'some failure reason',
            failure_reason: 'some failure title',
            reference_doc_link: ['Doc Link 1', 'Doc Link 2']
          }]);

          await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();
          expect(logger.stderr).toEqual(jasmine.arrayContaining([
            '[percy] Detected error for percy build',
            '[percy] Failure: some failure title',
            '[percy] Failure Reason: some failure reason',
            '[percy] Suggestion: some suggestion',
            '[percy] Refer to the below Doc Links for the same',
            '[percy] * Doc Link 1',
            '[percy] * Doc Link 2'
          ]));
        });

        describe('when no reference doc links is provided', () => {
          it('should log failureReason and suggestion', async () => {
            spyOn(percy.client, 'getErrorAnalysis').and.returnValue([{
              suggestion: 'some suggestion',
              failure_reason: 'some failure reason',
              reference_doc_link: null
            }]);

            await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();
            expect(logger.stderr).toEqual(jasmine.arrayContaining([
              '[percy] Detected error for percy build',
              '[percy] Failure: some failure reason',
              '[percy] Failure Reason: undefined',
              '[percy] Suggestion: some suggestion'
            ]));
          });
        });
      });

      describe('for snapshotLevel error', () => {
        it('should log failureReason, suggestion, and doc links with snapshotName', async () => {
          spyOn(percy.client, 'getErrorAnalysis').and.returnValue([{
            suggestion: 'some suggestion',
            failure_reason: 'some failure reason',
            reference_doc_link: ['Doc Link 1', 'Doc Link 2']
          }]);

          await expectAsync(percy.suggestionsForFix('some_error', {
            snapshotLevel: true,
            snapshotName: 'Snapshot 1'
          })).toBeResolved();

          expect(logger.stderr).toEqual(jasmine.arrayContaining([
            '[percy] Detected error for Snapshot: Snapshot 1',
            '[percy] Failure: some failure reason',
            '[percy] Failure Reason: undefined',
            '[percy] Suggestion: some suggestion',
            '[percy] Refer to the below Doc Links for the same',
            '[percy] * Doc Link 1',
            '[percy] * Doc Link 2'
          ]));
        });
      });
    });

    describe('check for throttle logs endpoint from CLI', () => {
      let maxSuggestionCalls = 10;
      it('should increment suggestionsCallCounter and not call getErrorAnalysis after exceeding the rate limit', async () => {
        spyOn(percy.client, 'getErrorAnalysis').and.returnValue([{
          suggestion: 'some suggestion',
          failure_reason: 'some failure reason'
        }]);
        percy.loglevel('debug');

        for (let i = 0; i <= maxSuggestionCalls; i++) {
          await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();
        }

        await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();

        expect(percy.client.getErrorAnalysis.calls.count()).toBe(maxSuggestionCalls);
        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy:core] Rate limit exceeded for Maximum allowed suggestions per build.'
        ]));
      });

      it('should printed debug log for rate limiting only once, even after it exceeded multiple times', async () => {
        spyOn(percy.log, 'debug').and.callThrough();
        percy.loglevel('debug');

        for (let i = 0; i <= maxSuggestionCalls + 5; i++) {
          await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();
        }

        expect(percy.log.debug).toHaveBeenCalledWith(
          'Rate limit exceeded for Maximum allowed suggestions per build.'
        );
        expect(percy.log.debug.calls.count()).toBe(1);
      });
    });

    describe('when response throw error', () => {
      describe('when Request failed with error code of EHOSTUNREACH', () => {
        it('should catch and logs expected error', async () => {
          spyOn(percy.client, 'getErrorAnalysis').and.rejectWith({ code: 'EHOSTUNREACH', message: 'some error' });

          await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();

          expect(logger.stderr).toEqual(jasmine.arrayContaining([
            '[percy] percy.io might not be reachable, check network connection, proxy and ensure that percy.io is whitelisted.',
            '[percy] If inside a proxied environment, please configure the following environment variables: HTTP_PROXY, [ and optionally HTTPS_PROXY if you need it ]. Refer to our documentation for more details',
            '[percy] Unable to analyze error logs'
          ]));
        });
      });

      describe('when Request failed with error code ECONNREFUSED and HTTPS_PROXY env is enabled', () => {
        beforeEach(() => {
          process.env.HTTPS_PROXY = 'https://abc.com';
        });

        afterEach(() => {
          delete process.env.HTTPS_PROXY;
        });

        it('should catch and logs expected error', async () => {
          spyOn(percy.client, 'getErrorAnalysis').and.rejectWith({ code: 'ECONNREFUSED', message: 'some error' });

          await expectAsync(percy.suggestionsForFix('some_error')).toBeResolved();

          expect(logger.stderr).toEqual(jasmine.arrayContaining([
            '[percy] percy.io might not be reachable, check network connection, proxy and ensure that percy.io is whitelisted.',
            '[percy] Unable to analyze error logs'
          ]));
        });
      });

      describe('when request failed due to some unexpected issue', () => {
        it('should catch and logs expected error', async () => {
          spyOn(percy.client, 'getErrorAnalysis').and.rejectWith('some_error');

          await expectAsync(percy.suggestionsForFix('some_error', {
            snapshotLevel: true,
            snapshotName: 'Snapshot 1'
          })).toBeResolved();

          expect(logger.stderr).toEqual(jasmine.arrayContaining([
            '[percy] Unable to analyze error logs'
          ]));
        });
      });
    });
  });

  describe('#checkForNoSnapshotCommandError', () => {
    it('should log No snapshot command was called', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 }
      });

      await percy.start();
      await percy.stop(true);

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy] Detected error for percy build',
        '[percy] Failure: Snapshot command was not called',
        '[percy] Failure Reason: Snapshot Command was not called. please check your CI for errors',
        '[percy] Suggestion: Try using percy snapshot command to take snapshots',
        '[percy] Refer to the below Doc Links for the same',
        '[percy] * https://www.browserstack.com/docs/percy/take-percy-snapshots/'
      ]));
    });

    it('should not log No snapshot command was called', async () => {
      await percy.start();
      await percy.snapshot({
        name: 'test snapshot',
        url: 'http://localhost:8000',
        domSnapshot: '<html></html>'
      });
      await percy.stop(true);
      expect(logger.stderr).toEqual(jasmine.arrayContaining([]));
    });
  });

  describe('#renderingTypeProject', () => {
    it('should return true if project type is web', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        projectType: 'web',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 }
      });

      expect(percy.renderingTypeProject()).toEqual(true);
    });

    it('should return true if project type is web', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        projectType: 'visual_scanner',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 }
      });

      expect(percy.renderingTypeProject()).toEqual(true);
    });

    it('should return true if project type is responsive_scanner', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        projectType: 'responsive_scanner',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 }
      });

      expect(percy.renderingTypeProject()).toEqual(true);
    });

    it('should return false if project type is app', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        projectType: 'app',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 1 }
      });

      expect(percy.renderingTypeProject()).toEqual(false);
    });
  });

  describe('#resetSystemMonitor', () => {
    let mockStopMonitoring;

    beforeEach(() => {
      jasmine.clock().install();
      mockStopMonitoring = spyOn(percy.monitoring, 'stopMonitoring').and.returnValue(Promise.resolve());
      percy.resetMonitoringId = '123';
    });

    afterEach(() => {
      jasmine.clock().uninstall();
    });

    it('call stopMonitoring after X sec interval', async () => {
      percy.resetSystemMonitor();
      jasmine.clock().tick(300005);
      expect(mockStopMonitoring.calls.count()).toEqual(1);
    });
  });

  describe('#checkAndUpdateConcurrency', () => {
    let mockConfigureSystem, mockRestSystemMonitor;

    beforeEach(() => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        loglevel: 'debug',
        snapshot: { widths: [1000] },
        discovery: { concurrency: 5 }
      });

      spyOn(percy.monitoring, 'startMonitoring').and.callFake(() => Promise.resolve());
      mockRestSystemMonitor = spyOn(percy, 'resetSystemMonitor').and.callThrough();
      mockConfigureSystem = spyOn(percy, 'configureSystemMonitor').and.callThrough();
    });

    afterEach(async () => {
      await percy.stop(true);
    });

    describe('when monitoring is already started', () => {
      beforeEach(() => {
        percy.monitoring.running = true;
      });

      afterEach(() => {
        percy.monitoring.running = false;
      });

      it('should not configure system monitoring again', async () => {
        await percy.start();
        expect(mockConfigureSystem).toHaveBeenCalled();

        mockConfigureSystem.calls.reset();
        mockRestSystemMonitor.calls.reset();
        percy.checkAndUpdateConcurrency();
        await percy.stop(true);
        expect(mockConfigureSystem).not.toHaveBeenCalled();
        expect(mockRestSystemMonitor).toHaveBeenCalled();
      });

      it('early exist if called in interval < MONITORING_INTERVAL', async () => {
        await percy.start();
        expect(mockConfigureSystem).toHaveBeenCalled();
        expect(mockRestSystemMonitor).toHaveBeenCalled();

        mockRestSystemMonitor.calls.reset();
        percy.checkAndUpdateConcurrency();
        expect(mockRestSystemMonitor).toHaveBeenCalled();

        // default interval is 5 sec, wait for 1 sec
        await new Promise((res) => setTimeout(res, 1000));

        mockRestSystemMonitor.calls.reset();
        mockConfigureSystem.calls.reset();

        percy.checkAndUpdateConcurrency();
        expect(mockRestSystemMonitor).not.toHaveBeenCalled();
      });
    });

    describe('when monitoring is stopped', () => {
      it('should configure system monitoring', async () => {
        await percy.start();
        expect(mockConfigureSystem).toHaveBeenCalled();

        // stopping monitoring
        await percy.monitoring.stopMonitoring();

        mockConfigureSystem.calls.reset();
        percy.checkAndUpdateConcurrency();
        expect(mockConfigureSystem).toHaveBeenCalledTimes(1);
      });
    });

    describe('when PERCY_DISABLE_CONCURRENCY_CHANGE is true', () => {
      beforeEach(() => {
        process.env.PERCY_DISABLE_CONCURRENCY_CHANGE = 'true';
      });

      afterEach(() => {
        delete process.env.PERCY_DISABLE_CONCURRENCY_CHANGE;
      });

      it('early exists', async () => {
        await percy.start();

        // these calls are made on percy.start
        // so reset it before use
        mockRestSystemMonitor.calls.reset();
        mockConfigureSystem.calls.reset();
        percy.checkAndUpdateConcurrency();
        expect(mockConfigureSystem).not.toHaveBeenCalled();
        expect(mockRestSystemMonitor).not.toHaveBeenCalled();
      });
    });

    describe('when monitoring is disabled', () => {
      beforeEach(() => {
        process.env.PERCY_DISABLE_SYSTEM_MONITORING = 'true';
      });

      afterEach(() => {
        delete process.env.PERCY_DISABLE_SYSTEM_MONITORING;
      });

      it('early exists', async () => {
        await percy.start();
        percy.checkAndUpdateConcurrency();
        expect(mockConfigureSystem).not.toHaveBeenCalled();
        expect(mockRestSystemMonitor).not.toHaveBeenCalled();
      });
    });

    describe('when cpu and memory usage is low', () => {
      beforeEach(() => {
        spyOn(percy.monitoring, 'getMonitoringInfo').and.returnValue({
          cpuInfo: { currentUsagePercent: 20, cores: 3, cgroupExists: false },
          memoryUsageInfo: { currentUsagePercent: 10.3, totalMemory: 121212112 }
        });
      });

      it('should update concurrency to higher value', async () => {
        await percy.start();
        percy.checkAndUpdateConcurrency();

        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy:core] cpuInfo: {"currentUsagePercent":20,"cores":3,"cgroupExists":false}',
          '[percy:core] memoryInfo: {"currentUsagePercent":10.3,"totalMemory":121212112}',
          '[percy:core] Upscaling discovery browser concurrency from 5 to 5'
        ]));
      });
    });

    describe('when cpu or memory usage is high', () => {
      let mockCpuInfo = { currentUsagePercent: 20, cores: 3, cgroupExists: false };
      let mockMemInfo = { currentUsagePercent: 90.3, totalMemory: 121212112 };
      beforeEach(() => {
        spyOn(percy.monitoring, 'getMonitoringInfo').and.returnValue({
          cpuInfo: mockCpuInfo,
          memoryUsageInfo: mockMemInfo
        });
      });

      it('update concurrency to lower value', async () => {
        await percy.start();
        percy.checkAndUpdateConcurrency();

        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy:core] cpuInfo: {"currentUsagePercent":20,"cores":3,"cgroupExists":false}',
          '[percy:core] memoryInfo: {"currentUsagePercent":90.3,"totalMemory":121212112}',
          '[percy:core] Downscaling discovery browser concurrency from 5 to 2'
        ]));
      });

      describe('and concurrency is at 1', () => {
        beforeEach(() => {
          percy = new Percy({
            token: 'PERCY_TOKEN',
            loglevel: 'debug',
            snapshot: { widths: [1000] },
            discovery: { concurrency: 1 }
          });

          spyOn(percy.monitoring, 'getMonitoringInfo').and.returnValue({
            cpuInfo: mockCpuInfo,
            memoryUsageInfo: mockMemInfo
          });
        });

        it('should downscale new concurrency as 1', async () => {
          await percy.start();
          percy.checkAndUpdateConcurrency();
          expect(logger.stderr).toEqual(jasmine.arrayContaining([
            '[percy:core] cpuInfo: {"currentUsagePercent":20,"cores":3,"cgroupExists":false}',
            '[percy:core] memoryInfo: {"currentUsagePercent":90.3,"totalMemory":121212112}',
            '[percy:core] Downscaling discovery browser concurrency from 1 to 1'
          ]));
        });
      });
    });

    describe('when cpu and memory usage is moderate', () => {
      let mockCpuInfo = { currentUsagePercent: 66, cores: 3, cgroupExists: false };
      let mockMemInfo = { currentUsagePercent: 77, totalMemory: 121212112 };

      beforeEach(() => {
        spyOn(percy.monitoring, 'getMonitoringInfo').and.returnValue({
          cpuInfo: mockCpuInfo,
          memoryUsageInfo: mockMemInfo
        });
      });

      it('should not do anything', async () => {
        await percy.start();
        percy.checkAndUpdateConcurrency();
        expect(logger.stderr).toEqual(jasmine.arrayContaining([
          '[percy:core] cpuInfo: {"currentUsagePercent":66,"cores":3,"cgroupExists":false}',
          '[percy:core] memoryInfo: {"currentUsagePercent":77,"totalMemory":121212112}'
        ]));
        expect(logger.stderr).not.toEqual(jasmine.arrayContaining([
          jasmine.stringContaining('[percy:core] Downscaling discovery')
        ]));
        expect(logger.stderr).not.toEqual(jasmine.arrayContaining([
          jasmine.stringContaining('[percy:core] Upscaling discovery')
        ]));
      });
    });
  });
  describe('#validateSnapshotOptions', () => {
    it('normalizes snapshot options to camelCase and does not produce errors', async () => {
      const options = {
        name: 'Snapshot 1',
        url: 'http://localhost:8000',
        'scope-options': { scroll: true },
        browsers: ['chrome', 'chrome_on_android'],
        'min-height': 1024,
        'enable-javascript': true,
        'client-info': 'client-info',
        'environment-info': 'env-info',
        'test-case': 'testCase',
        'th-test-case-execution-id': '12345'
      };

      const result = validateSnapshotOptions(options);
      expect(result).toEqual({
        clientInfo: 'client-info',
        environmentInfo: 'env-info',
        name: 'Snapshot 1',
        url: 'http://localhost:8000',
        scopeOptions: { scroll: true },
        browsers: ['chrome', 'chrome_on_android'],
        minHeight: 1024,
        enableJavaScript: true,
        testCase: 'testCase',
        thTestCaseExecutionId: '12345'
      });
    });

    it('handles different casing formats and does not produce errors', async () => {
      const options = {
        Name: 'Snapshot 1',
        url: 'http://localhost:8000',
        WIDTHS: [375, 1280],
        Scope: '#app',
        ScopeOptions: { scroll: true },
        Browsers: ['chrome', 'chrome_on_android'],
        MinHeight: 1024,
        EnableJavaScript: true,
        EnableLayout: false,
        ClientInfo: 'client-info',
        EnvironmentInfo: 'env-info',
        Sync: true,
        TestCase: 'testCase',
        Labels: 'label1',
        ThTestCaseExecutionId: '12345'
      };

      const result = validateSnapshotOptions(options);
      expect(result).toEqual({
        clientInfo: 'client-info',
        environmentInfo: 'env-info',
        name: 'Snapshot 1',
        url: 'http://localhost:8000',
        widths: [375, 1280],
        scope: '#app',
        scopeOptions: { scroll: true },
        browsers: ['chrome', 'chrome_on_android'],
        minHeight: 1024,
        enableJavaScript: true,
        enableLayout: false,
        sync: true,
        testCase: 'testCase',
        labels: 'label1',
        thTestCaseExecutionId: '12345'
      });
    });

    it('handles mixed casing and special characters and does not produce errors', async () => {
      const options = {
        nAmE: 'Snapshot 1',
        url: 'http://localhost:8000',
        WiDtHs: [375, 1280],
        sCoPe: '#app',
        sCoPeOpTiOnS: { scroll: true },
        bRowSers: ['firefox', 'safari'],
        mInHeIgHt: 1024,
        eNaBlEJaVaScRiPt: true,
        eNaBlELaYoUt: false,
        cLiEnTInFo: 'client-info',
        eNvIrOnMeNtInFo: 'env-info',
        sYnC: true,
        tEsTcAsE: 'testCase',
        lAbElS: 'label1',
        tHtEsTcAsEeXeCuTiOnId: '12345'
      };

      const result = validateSnapshotOptions(options);
      expect(result).toEqual({
        clientInfo: 'client-info',
        environmentInfo: 'env-info',
        name: 'Snapshot 1',
        url: 'http://localhost:8000',
        widths: [375, 1280],
        scope: '#app',
        scopeOptions: { scroll: true },
        browsers: ['firefox', 'safari'],
        minHeight: 1024,
        enableJavaScript: true,
        enableLayout: false,
        sync: true,
        testCase: 'testCase',
        labels: 'label1',
        thTestCaseExecutionId: '12345'
      });
    });
  });

  describe('#loadAutoConfiguredHostnames', () => {
    beforeEach(async () => {
      percy = await Percy.start({
        token: 'PERCY_TOKEN'
      });
    });

    it('loads allowed domains from API response', async () => {
      await percy.stop();

      api.reply('/project-domain-configs/cli-test-id', () => [200, {
        data: {
          type: 'projects',
          attributes: {
            'domain-config': {
              'allowed-domains': ['cdn.example.com', 'images.example.com']
            },
            'domain-validator-worker-url': 'https://worker.example.com'
          }
        }
      }]);

      percy = new Percy({ token: 'PERCY_TOKEN' });
      await percy.loadAutoConfiguredHostnames();

      expect(percy.domainValidation.autoConfiguredHosts.size).toBe(2);
      expect(percy.domainValidation.autoConfiguredHosts.has('cdn.example.com')).toBe(true);
      expect(percy.domainValidation.autoConfiguredHosts.has('images.example.com')).toBe(true);
      expect(percy.domainValidation.workerUrl).toBe('https://worker.example.com');
    });

    it('sets worker URL when provided in API response', async () => {
      await percy.stop();

      api.reply('/project-domain-configs/cli-test-id', () => [200, {
        data: {
          type: 'projects',
          attributes: {
            'domain-validator-worker-url': 'https://validation-worker.cloudflare.com'
          }
        }
      }]);

      percy = new Percy({ token: 'PERCY_TOKEN' });
      logger.loglevel('debug');

      await percy.loadAutoConfiguredHostnames();

      expect(percy.domainValidation.workerUrl).toBe('https://validation-worker.cloudflare.com');
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy:core] Domain validation Worker URL set to https://validation-worker.cloudflare.com'
      ]));
    });

    it('handles missing domain config gracefully', async () => {
      await percy.stop();

      api.reply('/project-domain-configs/cli-test-id', () => [200, {
        data: {
          type: 'projects',
          attributes: {}
        }
      }]);

      percy = new Percy({ token: 'PERCY_TOKEN' });
      logger.loglevel('debug');

      await percy.loadAutoConfiguredHostnames();

      expect(percy.domainValidation.autoConfiguredHosts.size).toBe(0);
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy:core] No existing auto configured hostnames found for project'
      ]));
    });

    it('handles API errors gracefully', async () => {
      await percy.stop();

      percy = new Percy({ token: 'PERCY_TOKEN' });

      // Spy on the client method and make it throw to trigger the catch block
      spyOn(percy.client, 'getProjectDomainConfig').and.returnValue(
        Promise.reject(new Error('Network error'))
      );

      logger.loglevel('debug');

      await percy.loadAutoConfiguredHostnames();

      expect(percy.domainValidation.autoConfiguredHosts.size).toBe(0);
      expect(percy.domainValidation.workerUrl).toBeNull();
      // Percy catches the error and logs the message
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Could not fetch auto configured hostnames.*Network error/)
      ]));
    });

    it('handles empty allowed-domains array', async () => {
      await percy.stop();

      api.reply('/project-domain-configs/cli-test-id', () => [200, {
        data: {
          type: 'projects',
          attributes: {
            'domain-config': {
              'allowed-domains': []
            }
          }
        }
      }]);

      percy = new Percy({ token: 'PERCY_TOKEN' });

      await percy.loadAutoConfiguredHostnames();

      expect(percy.domainValidation.autoConfiguredHosts.size).toBe(0);
    });

    it('handles null domain-config gracefully', async () => {
      await percy.stop();

      api.reply('/project-domain-configs/cli-test-id', () => [200, {
        data: {
          type: 'projects',
          attributes: {
            'domain-config': null
          }
        }
      }]);

      percy = new Percy({ token: 'PERCY_TOKEN' });
      logger.loglevel('debug');

      await percy.loadAutoConfiguredHostnames();

      expect(percy.domainValidation.autoConfiguredHosts.size).toBe(0);
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy:core] No existing auto configured hostnames found for project'
      ]));
    });

    it('skips loading when autoConfigureAllowedHostnames is disabled', async () => {
      await percy.stop();

      api.reply('/project-domain-configs/cli-test-id', () => [200, {
        data: {
          type: 'projects',
          attributes: {
            'domain-config': {
              'allowed-domains': ['cdn.example.com']
            },
            'domain-validator-worker-url': 'https://worker.example.com'
          }
        }
      }]);

      percy = new Percy({
        token: 'PERCY_TOKEN',
        discovery: {
          autoConfigureAllowedHostnames: false
        }
      });
      logger.loglevel('debug');

      // Clear any previous requests
      delete api.requests['/project-domain-configs/cli-test-id'];

      await percy.loadAutoConfiguredHostnames();

      // Should not have loaded domains or worker URL
      expect(percy.domainValidation.autoConfiguredHosts.size).toBe(0);
      expect(percy.domainValidation.workerUrl).toBeNull();
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy:core] Auto configure allowed hostnames is disabled, skipping load'
      ]));

      // Should not have made API call
      expect(api.requests['/project-domain-configs/cli-test-id']).toBeUndefined();
    });
  });

  describe('#saveHostnamesToAutoConfigure', () => {
    beforeEach(async () => {
      percy = await Percy.start({
        token: 'PERCY_TOKEN'
      });
    });

    it('saves newly discovered allowed and error domains', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-123' };
      percy.domainValidation.processedHosts.add('new-cdn.example.com');
      percy.domainValidation.processedHosts.add('new-images.example.com');
      percy.domainValidation.newErrorHosts.add('blocked.example.com');

      await percy.saveHostnamesToAutoConfigure();

      expect(api.requests['/project-domain-configs/cli-test-id']).toBeDefined();
      const request = api.requests['/project-domain-configs/cli-test-id'].find(r => r.method === 'PATCH');
      expect(request).toBeDefined();
      expect(request.body).toEqual({
        data: {
          type: 'projects',
          attributes: {
            'domain-config': {
              build_id: 'build-123',
              allowed_domains: jasmine.arrayContaining(['new-cdn.example.com', 'new-images.example.com']),
              error_domains: jasmine.arrayContaining(['blocked.example.com'])
            }
          }
        }
      });
    });

    it('logs info message when domains are saved', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-456' };
      percy.domainValidation.processedHosts.add('cdn1.example.com');
      percy.domainValidation.processedHosts.add('cdn2.example.com');

      await percy.saveHostnamesToAutoConfigure();

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Saved new allowed domains: (cdn1\.example\.com, cdn2\.example\.com|cdn2\.example\.com, cdn1\.example\.com)/)
      ]));
    });

    it('does not save when no new domains discovered', async () => {
      await percy.saveHostnamesToAutoConfigure();

      // Should not have any PATCH requests, only GET
      const patchRequests = api.requests['/project-domain-configs/cli-test-id']?.filter(r => r.method === 'PATCH');
      expect(patchRequests || []).toEqual([]);
    });

    it('handles API errors gracefully', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [500, 'Internal Server Error']);

      percy.build = { id: 'build-789' };
      percy.domainValidation.processedHosts.add('test.example.com');

      await percy.saveHostnamesToAutoConfigure();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Failed to save auto configured hostnames/)
      ]));
    });

    it('saves only new allowed domains when no error domains', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-999' };
      percy.domainValidation.processedHosts.add('allowed1.example.com');
      percy.domainValidation.processedHosts.add('allowed2.example.com');

      await percy.saveHostnamesToAutoConfigure();

      const request = api.requests['/project-domain-configs/cli-test-id'].find(r => r.method === 'PATCH');
      const domainConfig = request.body.data.attributes['domain-config'];
      expect(domainConfig.allowed_domains).toEqual(
        jasmine.arrayContaining(['allowed1.example.com', 'allowed2.example.com'])
      );
      expect(domainConfig.error_domains).toEqual([]);
    });

    it('saves only error domains when no allowed domains', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-111' };
      percy.domainValidation.newErrorHosts.add('error1.example.com');
      percy.domainValidation.newErrorHosts.add('error2.example.com');

      await percy.saveHostnamesToAutoConfigure();

      const request = api.requests['/project-domain-configs/cli-test-id'].find(r => r.method === 'PATCH');
      const domainConfig = request.body.data.attributes['domain-config'];
      expect(domainConfig.allowed_domains).toEqual([]);
      expect(domainConfig.error_domains).toEqual(
        jasmine.arrayContaining(['error1.example.com', 'error2.example.com'])
      );
    });

    it('skips saving when autoConfigureAllowedHostnames is disabled', async () => {
      await percy.stop();

      percy = await Percy.start({
        token: 'PERCY_TOKEN',
        discovery: {
          autoConfigureAllowedHostnames: false
        }
      });

      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-123' };
      percy.domainValidation.processedHosts.add('new-cdn.example.com');
      percy.domainValidation.newErrorHosts.add('blocked.example.com');

      await percy.saveHostnamesToAutoConfigure();

      // Should not have made API call
      const patchRequests = api.requests['/project-domain-configs/cli-test-id']?.filter(r => r.method === 'PATCH');
      expect(patchRequests || []).toEqual([]);
    });

    it('does not log info when all domains are already auto-configured', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-555' };
      // Add domains to autoConfiguredHosts first
      percy.domainValidation.autoConfiguredHosts.add('existing1.example.com');
      percy.domainValidation.autoConfiguredHosts.add('existing2.example.com');
      // Add same domains to processedHosts
      percy.domainValidation.processedHosts.add('existing1.example.com');
      percy.domainValidation.processedHosts.add('existing2.example.com');

      await percy.saveHostnamesToAutoConfigure();

      // Should still make API call
      const request = api.requests['/project-domain-configs/cli-test-id'].find(r => r.method === 'PATCH');
      expect(request).toBeDefined();

      // But should not log info message since no new domains
      expect(logger.stdout).not.toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Saved .* new allowed domains/)
      ]));
    });

    it('logs only the count of truly new domains not already in autoConfiguredHosts', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-666' };
      // Add existing domain
      percy.domainValidation.autoConfiguredHosts.add('existing.example.com');
      // Add both existing and new domains to processedHosts
      percy.domainValidation.processedHosts.add('existing.example.com');
      percy.domainValidation.processedHosts.add('new1.example.com');
      percy.domainValidation.processedHosts.add('new2.example.com');
      percy.domainValidation.newErrorHosts.add('error.example.com');

      await percy.saveHostnamesToAutoConfigure();

      // Should log only new domains (not existing.example.com)
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Saved new allowed domains: (new1\.example\.com, new2\.example\.com|new2\.example\.com, new1\.example\.com) and error domains: error\.example\.com/)
      ]));
    });

    it('logs only error domains when no new allowed domains', async () => {
      api.reply('/project-domain-configs/cli-test-id', () => [204]);

      percy.build = { id: 'build-777' };
      // Add domains that are already configured
      percy.domainValidation.autoConfiguredHosts.add('existing.example.com');
      percy.domainValidation.processedHosts.add('existing.example.com');
      // But add new error domains
      percy.domainValidation.newErrorHosts.add('error1.example.com');
      percy.domainValidation.newErrorHosts.add('error2.example.com');

      await percy.saveHostnamesToAutoConfigure();

      // Should log only error domains (no allowed domains prefix)
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Saved error domains: (error1\.example\.com, error2\.example\.com|error2\.example\.com, error1\.example\.com)/)
      ]));
      // Should not contain "allowed domains" text
      expect(logger.stdout).not.toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/allowed domains/)
      ]));
    });
  });

  describe('archive flow', () => {
    it('validates and logs the archive directory when starting', async () => {
      percy = new Percy({ token: 'PERCY_TOKEN', archiveDir: './percy-archive' });
      await expectAsync(percy.start()).toBeResolved();

      // Windows resolves to backslash separators; match either / or \.
      expect(percy.archiveDir).toMatch(/[\\/]percy-archive$/);
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Archiving snapshots to: .*[\\/]percy-archive/)
      ]));
    });

    it('respects an explicit skipUploads when archiveDir is set', () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        archiveDir: './percy-archive',
        skipUploads: false
      });
      expect(percy.skipUploads).toBe(false);
    });

    it('pulls archiveDir from percy config when not passed at the top level', () => {
      // Mirrors how `percy exec --archive-dir` reaches Percy: the flag has
      // `percyrc: 'percy.archiveDir'`, so the value arrives nested under
      // `percy.archiveDir` rather than as a top-level constructor option.
      percy = new Percy({
        token: 'PERCY_TOKEN',
        percy: { archiveDir: './percy-archive' }
      });

      expect(percy.archiveDir).toMatch(/[\\/]percy-archive$/);
      expect(percy.skipUploads).toBe(true);
    });

    it('logs the archive summary when stopping with snapshots', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        archiveDir: './percy-archive',
        skipDiscovery: true
      });
      await percy.start();

      await percy.snapshot({
        name: 'Archived Snapshot',
        url: 'http://localhost:8000',
        domSnapshot: '<html></html>',
        widths: [1000]
      });

      await expectAsync(percy.stop()).toBeResolved();

      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Archived 1 snapshot\(s\) to: .*[\\/]percy-archive/)
      ]));
    });

    it('logs an error when archiving a snapshot fails', async () => {
      percy = new Percy({
        token: 'PERCY_TOKEN',
        archiveDir: './percy-archive',
        skipDiscovery: true
      });
      await percy.start();

      // memfs spy is already in place; override it to fail for archive writes
      fs.writeFileSync.and.callFake((p, ...rest) => {
        if (typeof p === 'string' && p.includes('percy-archive')) {
          throw new Error('disk full');
        }
        return fs.$vol.writeFileSync(p, ...rest);
      });

      await percy.snapshot({
        name: 'Failing Snapshot',
        url: 'http://localhost:8000',
        domSnapshot: '<html></html>',
        widths: [1000]
      });

      // give the dynamic import + .catch chain a chance to settle
      await new Promise(r => setTimeout(r, 50));
      await percy.stop();

      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        jasmine.stringMatching(/Failed to archive snapshot "Failing Snapshot": disk full/)
      ]));
    });
  });

  describe('#replaySnapshot()', () => {
    let archived;

    beforeEach(() => {
      archived = {
        name: 'Replay Snapshot',
        url: 'http://localhost:8000',
        widths: [1000],
        resources: []
      };
    });

    it('throws when percy is not running', () => {
      expect(() => [...percy.yield.replaySnapshot(archived)])
        .toThrowError('Not running');
    });

    it('throws when the build has errored', async () => {
      await percy.start();
      percy.build.error = 'build error';

      expect(() => [...percy.yield.replaySnapshot(archived)])
        .toThrowError('build error');
    });

    it('logs and pushes the snapshot when running', async () => {
      await percy.start();

      let result = [...percy.yield.replaySnapshot(archived)];
      expect(result).toEqual([]);

      expect(archived.meta).toEqual({
        snapshot: { name: 'Replay Snapshot', testCase: undefined }
      });
      expect(logger.stdout).toEqual(jasmine.arrayContaining([
        '[percy] Replaying snapshot: Replay Snapshot'
      ]));
    });
  });
});
