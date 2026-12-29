import command from '@percy/cli-command';

// at least 32 printable, non-space ASCII characters
const SERVER_TOKEN_PATTERN = /^[\x21-\x7e]{32,}$/;

export const start = command('start', {
  description: 'Starts a locally running Percy process',
  examples: ['$0 &> percy.log'],
  percy: {
    server: true,
    projectType: 'web'
  }
}, async function*({ env, percy, log, exit, shutdown }) {
  if (!percy) exit(0, 'Percy is disabled');

  // tests run apart from this process, so a token for them to verify the server is supplied to both
  let serverToken = env.PERCY_SERVER_TOKEN;

  if (serverToken) {
    if (SERVER_TOKEN_PATTERN.test(serverToken)) {
      percy.serverToken = serverToken;
    } else {
      log.warn('Ignoring PERCY_SERVER_TOKEN: it must be at least 32 printable characters without spaces');
    }
  }

  let { yieldFor } = await import('@percy/cli-command/utils');
  // Skip this for app because they are triggered as app:exec
  // Remove this once they move to exec command as well
  if (percy.projectType !== 'app') {
    percy.projectType = percy.client.tokenType();
    percy.skipDiscovery = percy.shouldSkipAssetDiscovery(percy.projectType);
  } else {
    log.debug('Skipping percy project attribute calculation');
  }

  try {
    // start percy
    yield* percy.yield.start();

    // run until stopped or terminated
    yield* yieldFor(() => percy.readyState >= 3);
  } catch (error) {
    log.error(error);
    // On a signal-driven exit, respect the graceful drain budget —
    // first SIGINT/SIGTERM stops with force=false so
    // in-flight uploads finish; second signal (or 30s drain timeout)
    // flips shutdown.forced to true and we hard-stop. Non-signal
    // errors preserve the original force-stop behavior.
    let force = error.signal ? !!shutdown?.forced : true;
    await percy.stop(force);
    throw error;
  }
});

export default start;
