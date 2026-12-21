import PercyClient from '@percy/client';
import PercyConfig from '@percy/config';
import logger from '@percy/logger';
import { getProxy } from '@percy/client/utils';
import Browser from './browser.js';
import { acquireLock, releaseLockSync } from './lock.js';
import Pako from 'pako';
import {
  base64encode,
  generatePromise,
  yieldAll,
  yieldTo,
  redactSecrets,
  detectSystemProxyAndLog,
  checkSDKVersion,
  processCorsIframes
} from './utils.js';

import {
  createPercyServer,
  createStaticServer
} from './api.js';
import {
  gatherSnapshots,
  createSnapshotsQueue,
  validateSnapshotOptions
} from './snapshot.js';
import { withoutDiscoveryCredentials } from './remote-peer.js';
import {
  discoverSnapshotResources,
  createDiscoveryQueue,
  RESOURCE_CACHE_KEY,
  CACHE_STATS_KEY,
  DISK_SPILL_KEY
} from './discovery.js';
import Monitoring from '@percy/monitoring';
import { WaitForJob } from './wait-for-job.js';
import { closeGrpcClientCache } from './maestro-hierarchy.js';

const MAX_SUGGESTION_CALLS = 10;

// If no activity is done for 5 mins, we will stop monitoring
// system metric eg: (cpu load && memory usage)
const MONITOR_ACTIVITY_TIMEOUT = 300000;
const MONITORING_INTERVAL_MS = 5000; // 5 sec

const DYNAMIC_ISLAND_KEYS = ['dynamicIsland', 'dynamicIslandRect', 'screenSizePoints', 'deviceOrientation'];

// Dynamic Island data must never fail a comparison. Validation only scrubs a copy of the top-level
// options and clamps or strips nested values, so drop any invalid island field whole rather than
// send it or a partial rect. Then apply the config default for screenshots that carry island
// geometry but no per-screenshot choice.
function applyDynamicIslandOptions(options, errors, configDefault) {
  for (let key of DYNAMIC_ISLAND_KEYS) {
    if (errors?.some(e => e.path === key || e.path.startsWith(`${key}.`))) delete options[key];
  }

  if (options.dynamicIsland == null && options.dynamicIslandRect && configDefault != null) {
    options.dynamicIsland = configDefault;
  }
}

// A Percy instance will create a new build when started, handle snapshot creation, asset discovery,
// and resource uploads, and will finalize the build when stopped. Snapshots are processed
// concurrently and the build is not finalized until all snapshots have been handled.
export class Percy {
  log = logger('core');
  readyState = null;

  #discovery = null;
  #snapshots = null;

  // Static shortcut to create and start an instance in one call
  static async start(options) {
    let instance = new this(options);
    await instance.start();
    return instance;
  }

  constructor({
    // initial log level
    loglevel,
    // path to save snapshot data to disk
    archiveDir,
    // process uploads before the next snapshot
    delayUploads,
    // process uploads after all snapshots
    deferUploads,
    // run without uploading anything
    skipUploads,
    // run without asset discovery
    skipDiscovery,
    // implies `skipUploads` and `skipDiscovery`
    dryRun,
    // implies `dryRun`, silent logs, and adds extra api endpoints
    labels,
    testing,
    // configuration filepath
    config: configFile,
    // provided to @percy/client
    token,
    clientInfo = '',
    environmentInfo = '',
    // snapshot server options
    server = true,
    port = 5338,
    projectType = null,
    suggestionsCallCounter = 0,
    // options such as `snapshot` and `discovery` that are valid Percy config
    // options which will become accessible via the `.config` property
    ...options
  } = {}) {
    let config = PercyConfig.load({
      overrides: options,
      path: configFile
    });

    labels ??= config.percy?.labels;
    deferUploads ??= config.percy?.deferUploads;
    archiveDir ??= config.percy?.archiveDir;
    if (archiveDir) skipUploads = skipUploads != null ? skipUploads : true;
    this.config = config;
    this.cliStartTime = null;

    if (testing) loglevel = 'silent';
    if (loglevel) this.loglevel(loglevel);

    this.port = port;
    this.projectType = projectType;
    this.testing = testing ? {} : null;
    this.dryRun = !!testing || !!dryRun;
    this.skipUploads = this.dryRun || !!skipUploads;
    this.skipDiscovery = this.dryRun || !!skipDiscovery;
    this.delayUploads = this.skipUploads || !!delayUploads;
    this.deferUploads = this.skipUploads || !!deferUploads;
    this.archiveDir = this.skipUploads && archiveDir ? archiveDir : null;
    this.labels = labels;
    this.suggestionsCallCounter = suggestionsCallCounter;

    this.client = new PercyClient({ token, clientInfo, environmentInfo, config, labels });
    if (server) this.server = createPercyServer(this, port);
    this.browser = new Browser(this);

    this.#discovery = createDiscoveryQueue(this);
    this.discoveryMaxConcurrency = this.#discovery.concurrency;
    this.#snapshots = createSnapshotsQueue(this);

    this.monitoring = new Monitoring();
    // used continue monitoring if there is activity going on
    // if there is none, stop it
    this.resetMonitoringId = null;
    this.monitoringCheckLastExecutedAt = null;
    this.sdkInfoDisplayed = false;

    // Per-Percy gRPC client cache for the Android view-hierarchy resolver
    // (D9 in 2026-05-07-002 plan). Owns transport state — channels hold open
    // sockets, must be closed in stop(). Module-scoped state would leak
    // between concurrent Percy instances and cause cross-instance shutdown
    // races. The drift envelope (maestroHierarchyDrift in maestro-hierarchy.js)
    // stays module-scoped because drift is observability state — surfaced
    // process-wide on /percy/healthcheck. Two scopes, two reasons.
    this.grpcClientCache = new Map();
    this.grpcClientCache.shutdownInProgress = false;

    // Per-Percy cache of derived device system-bar insets, keyed by sessionId.
    // Insets are device-constant within a session, so the Maestro relay derives
    // them once (one /viewHierarchy or `dumpsys` call) and reuses the result —
    // including a null "derivation failed, use SDK default" outcome — for every
    // subsequent snapshot in that session. Per-instance (not module-scoped) so
    // concurrent Percy instances don't share session state; holds plain data
    // (no sockets), so stop() just clears it.
    this.maestroInsetCache = new Map();

    // Domain validation state for auto domain allow-listing
    this.domainValidation = {
      autoConfiguredHosts: new Set(), // Domains from project config
      processedHosts: new Set(), // Newly discovered allowed domains this session
      newErrorHosts: new Set(), // Newly discovered blocked domains this session
      pending: new Map(), // Domain -> Promise (deduplication)
      workerUrl: null, // Domain validator worker URL from API
      processedDomains: new Map()
    };

    // generator methods are wrapped to autorun and return promises
    for (let m of ['start', 'stop', 'flush', 'idle', 'snapshot', 'upload', 'replaySnapshot', 'startBuild']) {
      // the original generator can be referenced with percy.yield.<method>
      let method = (this.yield ||= {})[m] = this[m].bind(this);
      this[m] = (...args) => generatePromise(method(...args));
    }
  }

  systemMonitoringEnabled() {
    return (process.env.PERCY_DISABLE_SYSTEM_MONITORING !== 'true');
  }

  async configureSystemMonitor() {
    await this.monitoring.startMonitoring({ interval: MONITORING_INTERVAL_MS });
    this.resetSystemMonitor();
  }

  // Debouncing logic to only stop Monitoring system
  // if there is no any activity for 5 mins
  // means, no job is pushed in queue from 5 mins
  resetSystemMonitor() {
    if (this.resetMonitoringId) {
      clearTimeout(this.resetMonitoringId);
      this.resetMonitoringId = null;
    }

    this.resetMonitoringId = setTimeout(() => {
      this.monitoring.stopMonitoring();
    }, MONITOR_ACTIVITY_TIMEOUT);
  }

  // Shortcut for controlling the global logger's log level.
  loglevel(level) {
    return logger.loglevel(level);
  }

  // Snapshot server API address
  address() {
    return this.server?.address();
  }

  renderingTypeProject() {
    return this.projectType === 'web' ||
    this.projectType === 'visual_scanner' ||
    this.projectType === 'responsive_scanner';
  }

  // Set client & environment info, and override loaded config options
  set({ clientInfo, environmentInfo, ...config }) {
    this.client.addClientInfo(clientInfo);
    this.client.addEnvironmentInfo(environmentInfo);

    // normalize config and do nothing if empty
    config = PercyConfig.normalize(config, { schema: '/config' });
    if (!config) return this.config;

    // validate provided config options
    let errors = PercyConfig.validate(config);

    if (errors?.length > 0) {
      this.log.warn('Invalid config:');
      for (let e of errors) this.log.warn(`- ${e.path}: ${e.message}`);
    }

    // merge and override existing config options
    this.config = PercyConfig.merge([this.config, config], (path, prev, next) => {
      // replace arrays instead of merging
      return Array.isArray(next) && [path, next];
    });
    const concurrency = this.config.discovery.concurrency;
    const snapshotConcurrency = parseInt(process.env.PERCY_SNAPSHOT_UPLOAD_CONCURRENCY) || concurrency;
    this.#discovery.set({ concurrency });
    this.#snapshots.set({ concurrency: snapshotConcurrency });

    return this.config;
  }

  // Starts a local API server, a browser process, and internal queues.
  async *start() {
    // already starting or started
    if (this.readyState != null) return;
    this.readyState = 0;
    this.cliStartTime = new Date().toISOString();

    try {
      // Per-port lock fast-fail. Acquire BEFORE any
      // expensive setup (monitoring, proxy detection, hostname loads)
      // so a second `percy start` on the same port refuses cheaply.
      // Skipped when no server is configured (lock represents a port
      // claim).
      if (this.server) {
        // acquireLock returns null when port === 0 (ephemeral / test
        // fixtures); skip the exit handler in that case since there's
        // nothing to release.
        this._lockHandle = acquireLock({ port: this.port });
        if (this._lockHandle) {
          // Synchronous unlink as last-chance cleanup if the process
          // exits without a normal stop().
          this._lockExitHandler = () => releaseLockSync(this._lockHandle);
          process.on('exit', this._lockExitHandler);
        }
      }

      // started monitoring system metrics

      if (this.systemMonitoringEnabled()) {
        await this.configureSystemMonitor();
        await this.monitoring.logSystemInfo();
      }

      if (process.env.PERCY_CLIENT_ERROR_LOGS !== 'false') {
        this.log.warn('Notice: Percy collects CI logs to improve service and enhance your experience. These logs help us debug issues and provide insights on your dashboards, making it easier to optimize the product experience. Logs are stored securely for 30 days. You can opt out anytime with export PERCY_CLIENT_ERROR_LOGS=false, but keeping this enabled helps us offer the best support and features.');
      }
      // Not awaiting proxy check as this can be asynchronous when not enabled
      const detectProxy = detectSystemProxyAndLog(this.config.percy.useSystemProxy);
      if (this.config.percy.useSystemProxy) await detectProxy;

      // Load domain config early if domain validation is enabled
      // This ensures pre-approved domains are loaded before discovery starts
      if (!this.skipUploads && !this.skipDiscovery) {
        await this.loadAutoConfiguredHostnames();
      }

      // validate and log archive dir if configured
      if (this.archiveDir) {
        let { validateArchiveDir } = await import('./archive.js');
        this.archiveDir = validateArchiveDir(this.archiveDir);
        this.log.info(`Archiving snapshots to: ${this.archiveDir}`);
      }

      // start the snapshots queue immediately when not delayed or deferred
      if (!this.delayUploads && !this.deferUploads) yield this.#snapshots.start();
      // do not start the discovery queue when not needed
      if (!this.skipDiscovery) yield this.#discovery.start();
      // start a local API server for SDK communication
      if (this.server) yield this.server.listen();

      if (this.renderingTypeProject()) {
        if (!process.env.PERCY_DO_NOT_CAPTURE_RESPONSIVE_ASSETS || process.env.PERCY_DO_NOT_CAPTURE_RESPONSIVE_ASSETS !== 'true') {
          this.deviceDetails = yield this.client.getDeviceDetails(this.build?.id);
        }
      }
      const snapshotType = this.renderingTypeProject() ? 'snapshot' : 'comparison';
      this.syncQueue = new WaitForJob(snapshotType, this);
      // log and mark this instance as started
      this.log.info('Percy has started!');
      this.readyState = 1;
    } catch (error) {
      // on error, close any running server and end queues
      await this.server?.close();
      await this.#discovery.end();
      await this.#snapshots.end();

      // Release the lock on failed start so a retry
      // doesn't see this aborted attempt as "already running."
      this._releaseLock();

      // mark this instance as closed unless aborting
      this.readyState = error.name !== 'AbortError' ? 3 : null;

      // throw an easier-to-understand error when the port is in use.
      // A held lockfile fails before server.listen,
      // so EADDRINUSE no longer fires for the "Percy already running"
      // case — surface LockHeldError under the same legacy message
      // (downstream tools may grep for it) but ALSO log the actionable
      // detail (pid + lock path) so users can recover.
      /* istanbul ignore if: in-process Percy.start tests with the
         self-pid stale-lock optimization will reclaim and proceed to
         server.listen() rather than throwing LockHeldError, so this
         branch is rare under unit-test conditions. The LockHeldError
         shape is verified by the lock.test.js SC4 spec; this branch
         only translates it to the legacy error string. */
      if (error.name === 'LockHeldError') {
        this.log.error(error.message);
        let errMsg = `Percy is already running or the port ${this.port} is in use`;
        await this.suggestionsForFix(errMsg);
        throw new Error(errMsg);
      } else if (error.code === 'EADDRINUSE') {
        let errMsg = `Percy is already running or the port ${this.port} is in use`;
        await this.suggestionsForFix(errMsg);
        throw new Error(errMsg);
      } else {
        await this.suggestionsForFix(error.message);
        throw error;
      }
    }
  }

  // Idempotent lock release used by both the success and failure paths
  // in start/stop.
  _releaseLock() {
    if (this._lockExitHandler) {
      process.off('exit', this._lockExitHandler);
      this._lockExitHandler = null;
    }
    releaseLockSync(this._lockHandle);
    this._lockHandle = null;
  }

  // Forces the snapshots queue to start, which creates the Percy build up
  // front and populates `percy.build.id`. Normally, when uploads are delayed
  // or deferred, the build is created lazily on the first flush. IntelliStory
  // needs the real build id before any snapshots are taken so it can enqueue
  // the affected-story graph against it. Safe to call more than once — the
  // queue memoizes its start task, so the build is only created once.
  async *startBuild() {
    if (!this.readyState) return this.build;
    if (this.build?.id || this.build?.error) return this.build;
    yield this.#snapshots.start();
    return this.build;
  }

  // Resolves once snapshot and upload queues are idle
  async *idle() {
    yield* this.#discovery.idle();
    yield* this.#snapshots.idle();
  }

  // Wait for currently queued snapshots then run and wait for resulting uploads
  async *flush(options) {
    if (!this.readyState || this.readyState > 2) return;
    let callback = typeof options === 'function' ? options : null;
    options &&= !callback ? [].concat(options) : null;

    // wait until the next event loop for synchronous snapshots
    yield new Promise(r => setImmediate(r));

    // flush and log progress for discovery before snapshots
    if (!this.skipDiscovery && this.#discovery.size) {
      if (options) yield* yieldAll(options.map(o => this.#discovery.process(o)));
      else yield* this.#discovery.flush(size => callback?.('Processing', size));
    }

    // flush and log progress for snapshot uploads
    if (!this.skipUploads && this.#snapshots.size) {
      if (options) yield* yieldAll(options.map(o => this.#snapshots.process(o)));
      else yield* this.#snapshots.flush(size => callback?.('Uploading', size));
    }
  }

  // Stops the local API server and closes the browser and internal queues once snapshots have
  // completed. Does nothing if not running. When `force` is true, any queued snapshots are cleared.
  async *stop(force) {
    // not started, but the browser was launched
    try {
      if (!this.readyState && this.browser.isConnected()) {
        await this.browser.close();
      }

      if (this.syncQueue) this.syncQueue.stop();
      // not started or already stopped
      if (!this.readyState || this.readyState > 2) return;

      // close queues asap
      if (force) {
        this.#discovery.close(true);
        this.#snapshots.close(true);
      }

      // already stopping
      if (this.readyState === 2) return;
      this.readyState = 2;

      // log when force stopping
      if (force) this.log.info('Stopping percy...');

      // used to log snapshot count information
      let info = (state, size) => `${state} ` +
        `${size} snapshot${size !== 1 ? 's' : ''}`;

      try {
        // flush discovery and snapshot queues
        yield* this.yield.flush((state, size) => {
          this.log.progress(`${info(state, size)}...`, !!size);
        });
      } catch (error) {
        // reset ready state when aborted
        /* istanbul ignore else: all errors bubble */
        if (error.name === 'AbortError') this.readyState = 1;
        throw error;
      }

      // if dry-running, log the total number of snapshots
      if (this.dryRun && this.#snapshots.size) {
        this.log.info(info('Found', this.#snapshots.size));
      }

      // log archive summary
      if (this.archiveDir && this.#snapshots.size) {
        this.log.info(`Archived ${this.#snapshots.size} snapshot(s) to: ${this.archiveDir}`);
      }

      // Save domain validation config before closing
      if (!this.skipUploads && !this.skipDiscovery) {
        await this.saveHostnamesToAutoConfigure();
      }

      // close server and end queues
      await this.server?.close();
      await this.#discovery.end();
      await this.#snapshots.end();

      // Close gRPC channels for the Android view-hierarchy resolver. Set the
      // shutdown flag first so any in-flight runAndroidGrpcDump() that hits
      // CANCELLED returns {kind:'unavailable', reason:'shutdown'} instead of
      // triggering the fallback chain on a tearing-down process (R-7).
      this.grpcClientCache.shutdownInProgress = true;
      closeGrpcClientCache(this.grpcClientCache);

      // Drop the per-session device-inset cache (plain data, no sockets).
      this.maestroInsetCache.clear();

      // mark instance as stopped
      this.readyState = 3;
    } catch (err) {
      this.log.error(err);
      throw err;
    } finally {
      // stop monitoring system metric, if not already stopped
      this.monitoring.stopMonitoring();
      clearTimeout(this.resetMonitoringId);

      // Release per-port lock after the server
      // socket is closed (the unlink itself is sync, but ordering
      // after `server?.close()` keeps the post-condition that "lock
      // present ⇒ server bound" until the very end).
      this._releaseLock();

      // This issue doesn't comes under regular error logs,
      // it's detected if we just and stop percy server
      await this.checkForNoSnapshotCommandError();
      // sendBuildLogs goes first — it's the primary egress. cache_summary is
      // analytics, ordered after so a slow pager hop cannot delay the logs.
      await this.sendBuildLogs();
      await this.sendCacheSummary();
      await this.sendWithheldCredentialsSummary();
    }
  }

  // Reports once how many snapshot requests ran without the configured discovery credentials
  async sendWithheldCredentialsSummary() {
    let count = this.withheldSnapshotRequests;
    if (!count) return;
    this.withheldSnapshotRequests = 0;
    await this.sendCacheTelemetry('discovery_credentials_withheld', { count });
  }

  // Single egress point for cache-tier telemetry. Used by sendCacheSummary
  // (awaited at stop) and discovery's fire-and-forget eviction event. Returns
  // early if no build is associated, swallows pager rejections — telemetry
  // loss must never fail a build.
  async sendCacheTelemetry(message, extra) {
    if (!this.build?.id) return;
    try {
      await this.client.sendBuildEvents(this.build.id, {
        message,
        cliVersion: this.client.cliVersion,
        clientInfo: this.clientInfo,
        extra
      });
    } catch (err) {
      this.log.debug(`${message} telemetry failed`, err);
    }
  }

  // Cache-usage summary fired at stop. The whole method is wrapped — the
  // contract is "telemetry must never fail percy.stop()", which covers the
  // payload-construction block as well as the egress.
  async sendCacheSummary() {
    try {
      const cache = this[RESOURCE_CACHE_KEY];
      const stats = this[CACHE_STATS_KEY];
      if (!cache || !stats) return;

      const cacheStats = typeof cache.stats === 'object' ? cache.stats : null;
      // diskStore is destroyed by discovery 'end' before this runs, so fall
      // back to the snapshot captured in stats.finalDiskStats.
      const diskStore = this[DISK_SPILL_KEY];
      const diskSnap = diskStore?.stats ?? stats.finalDiskStats;
      const diskReady = diskStore ? diskStore.ready : !!stats.finalDiskStats?.ready;

      await this.sendCacheTelemetry('cache_summary', {
        cache_budget_ram_mb: stats.effectiveMaxCacheRamMB,
        hits: cacheStats?.hits ?? 0,
        misses: cacheStats?.misses ?? 0,
        evictions: cacheStats?.evictions ?? 0,
        peak_bytes: cacheStats?.peakBytes ?? stats.unsetModeBytes,
        final_bytes: cache.calculatedSize ?? stats.unsetModeBytes,
        entry_count: cache.size ?? 0,
        oversize_skipped: stats.oversizeSkipped,
        disk_spill_enabled: diskReady,
        disk_spilled_count: diskSnap?.spilled ?? 0,
        disk_restored_count: diskSnap?.restored ?? 0,
        disk_spill_failures: diskSnap?.spillFailures ?? 0,
        disk_read_failures: diskSnap?.readFailures ?? 0,
        disk_peak_bytes: diskSnap?.peakBytes ?? 0,
        disk_final_bytes: diskSnap?.currentBytes ?? 0,
        disk_final_entries: diskSnap?.entries ?? 0
      });
    } catch (err) {
      this.log.debug('cache_summary build failed', err);
    }
  }

  checkAndUpdateConcurrency() {
    // early exit if monitoring is disabled
    if (!this.systemMonitoringEnabled()) return;

    // early exit if asset discovery concurrency change is disabled
    // NOTE: system monitoring will still be running as only concurrency
    // change is disabled
    if (process.env.PERCY_DISABLE_CONCURRENCY_CHANGE === 'true') return;

    // start system monitoring if not already doing...
    // this doesn't handle cases where there is suggest cpu spikes
    // in less 1 sec range and if monitoring is not in running state
    if (this.monitoringCheckLastExecutedAt && Date.now() - this.monitoringCheckLastExecutedAt < MONITORING_INTERVAL_MS) return;

    if (!this.monitoring.running) this.configureSystemMonitor();
    else this.resetSystemMonitor();

    // early return if last executed was less than 5 seconds
    // as we will get the same cpu/mem info under 5 sec interval
    const { cpuInfo, memoryUsageInfo } = this.monitoring.getMonitoringInfo();
    this.log.debug(`cpuInfo: ${JSON.stringify(cpuInfo)}`);
    this.log.debug(`memoryInfo: ${JSON.stringify(memoryUsageInfo)}`);

    if (cpuInfo.currentUsagePercent >= 80 || memoryUsageInfo.currentUsagePercent >= 80) {
      let currentConcurrent = this.#discovery.concurrency;

      // concurrency must be between [1, (default/user defined value)]
      let newConcurrency = Math.max(1, parseInt(currentConcurrent / 2));
      newConcurrency = Math.min(this.discoveryMaxConcurrency, newConcurrency);

      this.log.debug(`Downscaling discovery browser concurrency from ${this.#discovery.concurrency} to ${newConcurrency}`);
      this.#discovery.set({ concurrency: newConcurrency });
    } else if (cpuInfo.currentUsagePercent <= 50 && memoryUsageInfo.currentUsagePercent <= 50) {
      let currentConcurrent = this.#discovery.concurrency;
      let newConcurrency = currentConcurrent + 2;

      // concurrency must be between [1, (default/user-defined value)]
      newConcurrency = Math.min(this.discoveryMaxConcurrency, newConcurrency);
      newConcurrency = Math.max(1, newConcurrency);

      this.log.debug(`Upscaling discovery browser concurrency from ${this.#discovery.concurrency} to ${newConcurrency}`);
      this.#discovery.set({ concurrency: newConcurrency });
    }

    // reset timeout to stop monitoring after no-activity of 5 mins
    this.resetSystemMonitor();
    this.monitoringCheckLastExecutedAt = Date.now();
  }

  // Takes one or more snapshots of a page while discovering resources to upload with the resulting
  // snapshots. Once asset discovery has completed for the provided snapshots, the queued task will
  // resolve and an upload task will be queued separately.
  //
  // With `withholdCredentials`, the discovery credentials in the config are not used; credentials
  // given in the snapshot options still apply.
  snapshot(options, snapshotPromise = {}, { withholdCredentials = false } = {}) {
    if (this.readyState !== 1) {
      throw new Error('Not running');
    } else if (this.build?.error) {
      throw new Error(this.build.error);
    } else if (Array.isArray(options)) {
      return yieldAll(options.map(o => this.yield.snapshot(o, snapshotPromise, { withholdCredentials })));
    }

    // accept a url for a sitemap or snapshot
    if (typeof options === 'string') {
      options = options.endsWith('.xml')
        ? { sitemap: options }
        : { url: options };
    }

    // validate options and add client & environment info
    options = validateSnapshotOptions(options);
    // process CORS iframes in domSnapshot before validation
    if (options.domSnapshot) {
      options.domSnapshot = processCorsIframes(options.domSnapshot, options.url);
    }
    this.client.addClientInfo(options.clientInfo);
    this.client.addEnvironmentInfo(options.environmentInfo);

    // without a discovery browser, capture is not possible
    if (this.skipDiscovery && !this.dryRun && !options.domSnapshot) {
      throw new Error('Cannot capture DOM snapshots when asset discovery is disabled');
    }

    // return an async generator to allow cancellation
    return (async function*() {
      let server;

      try {
        // Check SDK version. This generator runs inside the POST /percy/snapshot
        // request handler (see api.js), so anything awaited here delays the HTTP
        // response the SDK is blocked on. checkSDKVersion reaches out to
        // api.github.com — an unrelated third party that a corporate proxy,
        // egress firewall or GitHub throttling can leave hanging — so it must
        // never gate a snapshot. Set the flag first so exactly one check is ever
        // started (it used to be set after the await, which meant every snapshot
        // posted during a slow check started its own), and run it detached:
        // checkSDKVersion swallows its own errors and only logs.
        if (!this.sdkInfoDisplayed && options.clientInfo) {
          this.sdkInfoDisplayed = true;
          checkSDKVersion(options.clientInfo);
        }
        if ('serve' in options) {
          // create and start a static server
          let { baseUrl, snapshots } = options;
          server = yield createStaticServer(options).listen();
          baseUrl = options.baseUrl = new URL(baseUrl || '', server.address()).href;
          if (!snapshots) options.sitemap = new URL('sitemap.xml', baseUrl).href;
        }

        // gather snapshots and discover snapshot resources
        let snapshots = yield* gatherSnapshots(options, {
          meta: { build: this.build },
          config: withholdCredentials ? withoutDiscoveryCredentials(this.config) : this.config
        });

        // set after gathering, so snapshot options cannot override either; the shared
        // resource cache holds assets that were fetched with the configured credentials
        if (withholdCredentials) {
          for (let snapshot of snapshots) {
            snapshot.withholdCredentials = true;
            snapshot.discovery = { ...snapshot.discovery, disableCache: true };
          }
        }

        yield* discoverSnapshotResources(this.#discovery, {
          skipDiscovery: this.skipDiscovery,
          dryRun: this.dryRun,
          checkAndUpdateConcurrency: this.checkAndUpdateConcurrency.bind(this),
          snapshots
        }, snapshot => {
          // archive snapshot to disk if configured
          if (this.archiveDir) {
            import('./archive.js').then(({ archiveSnapshot }) => {
              archiveSnapshot(this.archiveDir, snapshot);
            }).catch(err => {
              this.log.error(`Failed to archive snapshot "${snapshot.name}": ${err.message}`);
            });
          }

          // attaching promise resolve reject so to wait for snapshot to complete
          if (this.syncMode(snapshot)) {
            snapshotPromise[snapshot.name] = new Promise((resolve, reject) => {
              Object.assign(snapshot, { resolve, reject });
            });
            // only the requested snapshot's promise is awaited, so a rejected extra
            // (additional snapshots, array bodies) must not surface as unhandled
            snapshotPromise[snapshot.name].catch(() => {});
          }
          // push each finished snapshot to the snapshots queue
          this.#snapshots.push(snapshot);
        });
      } finally {
        // always close any created server
        await server?.close();
      }
    }.call(this));
  }

  // Uploads one or more snapshots directly to the current Percy build
  upload(options, callback = null, screenshotFlow = null) {
    if (this.readyState !== 1) {
      throw new Error('Not running');
    } else if (Array.isArray(options)) {
      return yieldAll(options.map(o => this.yield.upload(o)));
    } else if (this.build?.error && callback && this.syncMode(options)) {
      // a sync caller waits on the result, so fail it now instead of queueing it
      throw new Error(this.build.error);
    }
    // validate comparison uploads and warn about any errors

    // we are having two similar attrs in options: tags & tag
    // tags: is used as labels and is string comma-separated like "tag1,tag"
    // tag: is comparison-tag used by app-percy & poa and this is used to create a comparison-tag in BE
    // its format is object like {name: "", os:"", os_version:"", device:""}
    // DO NOT GET CONFUSED!!! :)
    if ('tag' in options || 'tiles' in options) {
      // throw when missing required snapshot or tag name
      if (!options.name) throw new Error('Missing required snapshot name');
      if (!options.tag?.name) throw new Error('Missing required tag name for comparison');

      // normalize, migrate, and remove certain properties from validating
      options = PercyConfig.migrate(options, '/comparison');
      let { clientInfo, environmentInfo, labels, ...comparison } = options;
      let errors = PercyConfig.validate(comparison, '/comparison');

      if (errors?.length > 0) {
        this.log.warn('Invalid upload options:');
        for (let e of errors) this.log.warn(`- ${e.path}: ${e.message}`);
      }

      applyDynamicIslandOptions(options, errors, this.config.snapshot.dynamicIsland);
    }

    // set meta for logging
    options.meta = {
      snapshot: {
        name: options.name,
        testCase: options.testCase,
        tag: options.tag?.name
      }
    };

    // add client & environment info
    this.client.addClientInfo(options.clientInfo);
    this.client.addEnvironmentInfo(options.environmentInfo);
    this.client.screenshotFlow = screenshotFlow;

    // Sync CLI support, attached resolve, reject promise
    if (this.syncMode(options)) {
      Object.assign(options, { ...callback });
    }

    // return an async generator to allow cancellation
    return (async function*() {
      try {
        return yield* yieldTo(this.#snapshots.push(options));
      } catch (error) {
        this.#snapshots.cancel(options);
        // Detecting and suggesting fix for errors;
        await this.suggestionsForFix(error.message);
        throw error;
      }
    }.call(this));
  }

  // Pushes a pre-built snapshot directly to the upload queue without discovery.
  // Used by the replay command to upload previously archived snapshots.
  *replaySnapshot(snapshot) {
    if (this.readyState !== 1) {
      throw new Error('Not running');
    } else if (this.build?.error) {
      throw new Error(this.build.error);
    }

    snapshot.meta = {
      snapshot: { name: snapshot.name, testCase: snapshot.testCase }
    };

    this.log.info(`Replaying snapshot: ${snapshot.name}`, snapshot.meta);
    this.#snapshots.push(snapshot);
  }

  shouldSkipAssetDiscovery(tokenType) {
    if (this.testing && JSON.stringify(this.testing) === JSON.stringify({})) { return true; }
    const assetDiscoverySupportedTypes = ['web', 'visual_scanner', 'responsive_scanner'];
    return !assetDiscoverySupportedTypes.includes(tokenType);
  }

  syncMode(options) {
    let syncMode = false;
    if (this.config?.snapshot?.sync) syncMode = true;
    if (options?.sync) syncMode = true;
    if (options?.sync === false) syncMode = false;

    if ((this.skipUploads || this.deferUploads || this.delayUploads) && syncMode) {
      syncMode = false;
      options.sync = false;
      if (this.delayUploads && !this.skipUploads) {
        this.log.warn('Synchronous CLI functionality is not compatible with the snapshot command. Kindly consider taking screenshots via SDKs to achieve synchronous results instead.');
      } else {
        let type = 'deferUploads option';
        if (this.skipDiscovery && this.deferUploads) type = 'upload command';
        if (this.skipUploads) type = 'skipUploads option';
        this.log.warn(`The Synchronous CLI functionality is not compatible with ${type}.`);
      }
    }
    if (syncMode) options.sync = syncMode;
    return syncMode;
  }

  // This specific error will be hard coded
  async checkForNoSnapshotCommandError() {
    let isPercyStarted = false;
    let containsSnapshotTaken = false;
    logger.query((item) => {
      isPercyStarted ||= item?.message?.includes('Percy has started');
      containsSnapshotTaken ||= item?.message?.includes('Snapshot taken');

      // This case happens when you directly upload it using cli-upload
      containsSnapshotTaken ||= item?.message?.includes('Snapshot uploaded');
      return item;
    });

    if (isPercyStarted && !containsSnapshotTaken) {
      // This is the case for No snapshot command called
      this.#displaySuggestionLogs([{
        failure_reason: 'Snapshot command was not called',
        reason_message: 'Snapshot Command was not called. please check your CI for errors',
        suggestion: 'Try using percy snapshot command to take snapshots',
        reference_doc_link: ['https://www.browserstack.com/docs/percy/take-percy-snapshots/']
      }]);
    }
  }

  #displaySuggestionLogs(suggestions, options = {}) {
    if (!suggestions?.length) return;

    suggestions.forEach(item => {
      const failure = item?.failure_reason;
      const failureReason = item?.reason_message;
      const suggestion = item?.suggestion;
      const referenceDocLinks = item?.reference_doc_link;

      if (options?.snapshotLevel) {
        this.log.warn(`Detected error for Snapshot: ${options?.snapshotName}`);
      } else {
        this.log.warn('Detected error for percy build');
      }

      this.log.warn(`Failure: ${failure}`);
      this.log.warn(`Failure Reason: ${failureReason}`);
      this.log.warn(`Suggestion: ${suggestion}`);

      if (referenceDocLinks?.length > 0) {
        this.log.warn('Refer to the below Doc Links for the same');

        referenceDocLinks?.forEach(_docLink => {
          this.log.warn(`* ${_docLink}`);
        });
      }
    });
  }

  #proxyEnabled() {
    return !!(getProxy({ protocol: 'https:' }) || getProxy({}));
  }

  async suggestionsForFix(errors, options = {}) {
    try {
      this.suggestionsCallCounter++;
      if (this.suggestionsCallCounter > MAX_SUGGESTION_CALLS) {
        if (this.suggestionsCallCounter === MAX_SUGGESTION_CALLS + 1) {
          this.log.debug('Rate limit exceeded for Maximum allowed suggestions per build.');
        }
        return;
      }
      const suggestionResponse = await this.client.getErrorAnalysis(errors);
      this.#displaySuggestionLogs(suggestionResponse, options);
    } catch (e) {
      // Common error code for Proxy issues
      const PROXY_CODES = ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH'];
      if (!!e.code && PROXY_CODES.includes(e.code)) {
        // This can be due to proxy issue
        this.log.error('percy.io might not be reachable, check network connection, proxy and ensure that percy.io is whitelisted.');
        if (!this.#proxyEnabled()) {
          this.log.error('If inside a proxied environment, please configure the following environment variables: HTTP_PROXY, [ and optionally HTTPS_PROXY if you need it ]. Refer to our documentation for more details');
        }
      }
      this.log.error('Unable to analyze error logs');
      this.log.debug(e);
    }
  }

  async sendBuildLogs() {
    if (!process.env.PERCY_TOKEN) return;
    try {
      const logsObject = {
        // Redact secrets from CLI logs before egress to the Percy API — these
        // can contain tokens or URLs with embedded credentials (CWE-532). The
        // cilogs below were already redacted; clilogs were not.
        clilogs: redactSecrets(logger.query(log => !['ci'].includes(log.debug)))
      };

      // Only add CI logs if not disabled voluntarily.
      const sendCILogs = process.env.PERCY_CLIENT_ERROR_LOGS !== 'false';
      if (sendCILogs) {
        const redactedContent = redactSecrets(logger.query(log => ['ci'].includes(log.debug)));
        logsObject.cilogs = redactedContent;
      }
      const content = base64encode(Pako.gzip(JSON.stringify(logsObject)));
      const referenceId = this.build?.id ? `build_${this.build?.id}` : this.build?.id;
      const eventObject = {
        content: content,
        build_id: this.build?.id,
        reference_id: referenceId,
        service_name: 'cli',
        base64encoded: true
      };
      // Ignore this will update once I implement logs controller.
      const logsSHA = await this.client.sendBuildLogs(eventObject);
      this.log.info(`Build's CLI${sendCILogs ? ' and CI' : ''} logs sent successfully. Please share this log ID with Percy team in case of any issues - ${logsSHA}`);
    } catch (err) {
      this.log.warn('Could not send the builds logs');
    }
  }

  // This method fetched auto configured hostnames from project settings for asset discovery
  async loadAutoConfiguredHostnames() {
    // Skip if autoConfigureAllowedHostnames is disabled
    if (this.config.discovery.autoConfigureAllowedHostnames === false) {
      this.log.debug('Auto configure allowed hostnames is disabled, skipping load');
      return;
    }

    try {
      this.log.debug('Fetching auto configured hostnames from project settings');

      const { workerUrl, domainConfig } = await this.client.getProjectDomainConfig();

      // Store domain validator worker URL from API
      if (workerUrl) {
        this.domainValidation.workerUrl = workerUrl;
        this.log.debug(`Domain validation Worker URL set to ${this.domainValidation.workerUrl}`);
      } else {
        this.log.debug('No Domain validation Worker URL found for project');
      }

      if (domainConfig) {
        // Populate pre-approved domains
        if (domainConfig['allowed-domains']?.length) {
          domainConfig['allowed-domains'].forEach(domain => {
            this.domainValidation.autoConfiguredHosts.add(domain);
          });
          this.log.debug(`Auto configured hosts: ${JSON.stringify(Array.from(this.domainValidation.autoConfiguredHosts))}`);
        }
      } else {
        this.log.debug('No existing auto configured hostnames found for project');
      }
    } catch (error) {
      this.log.debug(`Could not fetch auto configured hostnames (${error.message})`);
    }
  }

  // Save newly discovered auto configured hostnames back to project
  async saveHostnamesToAutoConfigure() {
    // Skip if autoConfigureAllowedHostnames is disabled
    if (this.config.discovery.autoConfigureAllowedHostnames === false) {
      this.log.debug('Auto configure allowed hostnames is disabled, skipping save');
      return;
    }

    const { processedHosts, newErrorHosts, autoConfiguredHosts } = this.domainValidation;

    // Only save if there are new domains discovered in this session
    if (processedHosts.size === 0 && newErrorHosts.size === 0) {
      return;
    }

    // Check if there are truly new domains not already in autoConfiguredHosts
    const newAllowedDomains = Array.from(processedHosts).filter(domain => !autoConfiguredHosts.has(domain));
    const hasNewDomains = newAllowedDomains.length > 0 || newErrorHosts.size > 0;

    try {
      await this.client.updateProjectDomainConfig({
        buildId: this.build?.id,
        allowedDomains: Array.from(processedHosts),
        errorDomains: Array.from(newErrorHosts)
      });

      if (hasNewDomains) {
        const errorDomainsArray = Array.from(newErrorHosts);
        const allowedDomainsStr = newAllowedDomains.length > 0 ? `Saved new allowed domains: ${newAllowedDomains.join(', ')}` : '';
        const errorDomainsStr = errorDomainsArray.length > 0 ? `${allowedDomainsStr ? ' and ' : 'Saved '}error domains: ${errorDomainsArray.join(', ')}` : '';
        this.log.info(`${allowedDomainsStr}${errorDomainsStr}`);
      }
    } catch (error) {
      this.log.warn(`Failed to save auto configured hostnames - ${error.message}`);
      this.log.debug(error);
    }
  }
}

export default Percy;
