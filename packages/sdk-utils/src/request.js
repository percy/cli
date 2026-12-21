import percy from './percy-info.js';
import logger from './logger.js';
import remoteHost from './remote-address.js';

// remote hosts that have already been warned about in this process
const warnedHosts = new Set();

// Warn once per host when the server address is not this machine. This must stay
// synchronous, since some SDKs rely on the request being issued synchronously.
function warnIfRemote(url) {
  let host = remoteHost(url);
  if (!host || warnedHosts.has(host)) return;

  // add before logging so that logging cannot loop back here
  warnedHosts.add(host);

  // remote is false so the warning is not sent to the host it is about
  logger.log('utils', 'warn', `PERCY_SERVER_ADDRESS points to ${host}, which is not this machine. ` +
    'Percy will run a script from that host in the browser under test and send it ' +
    'page content and cookies. Make sure you trust it.', {}, false);
}

// Helper to send a request to the local CLI API
export async function request(path, options = {}) {
  let url = path;

  if (!path.startsWith('http')) {
    url = `${percy.address}${path}`;
    warnIfRemote(url);
  }

  let response = await request.fetch(url, options);

  // maybe parse response body as json
  if (typeof response.body === 'string' &&
      response.headers['content-type'] === 'application/json') {
    try { response.body = JSON.parse(response.body); } catch (e) {}
  }

  // throw an error if status is not ok
  if (!(response.status >= 200 && response.status < 300)) {
    throw Object.assign(new Error(), {
      message: response.body.error ||
      /* istanbul ignore next: in tests, there's always an error message */
        `${response.status} ${response.statusText}`,
      response
    });
  }

  return response;
}

request.post = function post(url, json) {
  return request(url, {
    method: 'POST',
    body: JSON.stringify(json),
    timeout: 600000
  });
};

// environment specific implementation
if (process.env.__PERCY_BROWSERIFIED__) {
  // use window.fetch in browsers
  const winFetch = window.fetch;

  request.fetch = async function fetch(url, options) {
    let response = await winFetch(url, options);

    return {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      body: await response.text()
    };
  };
} else {
  // use http.request in node
  request.fetch = async function fetch(url, options) {
    let { protocol } = new URL(url);
    // rollup throws error for -> await import(protocol === 'https:' ? 'https' : 'http')
    let { default: http } = protocol === 'https:' ? await import('https') : await import('http');

    const requestOptions = { ...options };
    try {
      const { proxyAgentFor } = await import('./proxy.js');
      const agent = proxyAgentFor(url);
      if (agent) {
        requestOptions.agent = agent;
      }
    } catch (error) {
      // Failed to load proxy module or create proxy agent (e.g., missing proxy.js, invalid proxy config)
      // Continue without proxy support - requests will go directly without proxy
      /* istanbul ignore next */
      logger('sdk-utils:request').debug(`Proxy agent unavailable: ${error.message}`);
    }

    return new Promise((resolve, reject) => {
      http.request(url, requestOptions)
        .on('response', response => {
          let body = '';

          response.on('data', chunk => (body += chunk.toString()));
          response.on('end', () => resolve({
            status: response.statusCode,
            statusText: response.statusMessage,
            headers: response.headers,
            body
          }));
        })
        .on('error', reject)
        .end(options.body);
    });
  };
}

export default request;
