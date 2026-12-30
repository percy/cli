import fs from 'fs';
import net from 'net';
import tls from 'tls';
import { fileURLToPath } from 'url';
import http from 'http';
import https from 'https';
import logger from '@percy/logger';
import { stripQuotesAndSpaces } from '@percy/env/utils';
import { flattenAggregateError } from './utils.js';
import { PacProxyAgent } from 'pac-proxy-agent';

/**
 * Primary proxy implementation for Percy CLI
 *
 * NOTE: A simplified copy exists in @percy/sdk-utils/src/proxy.js due to module
 * compatibility constraints. When modifying core proxy logic here, also update
 * the sdk-utils version.
 */

const CRLF = '\r\n';
const STATUS_REG = /^HTTP\/1.[01] (\d*)/;

// Reads local PAC files directly. The get-uri package used by PacProxyAgent leaves its file handle to
// be closed on garbage collection, when the same descriptor can already belong to another file or
// socket. That fails the run on Node 24, or breaks an unrelated connection.
class PercyPacProxyAgent extends PacProxyAgent {
  async loadPacFile() {
    if (this.uri.protocol !== 'file:') return super.loadPacFile();
    return fs.promises.readFile(fileURLToPath(this.uri), 'utf8');
  }
}

// function to create PAC proxy agent
export function createPacAgent(pacUrl, options = {}) {
  pacUrl = stripQuotesAndSpaces(pacUrl);
  try {
    const agent = new PercyPacProxyAgent(pacUrl, {
      keepAlive: true,
      ...options
    });

    logger('client:proxy').info(`Successfully loaded PAC file from: ${pacUrl}`);
    return agent;
  } catch (error) {
    logger('client:proxy').error(`Failed to load PAC file, error message: ${error.message},  stack: ${error.stack}`);
    throw new Error(`Failed to initialize PAC proxy: ${error.message}`);
  }
}

// Returns true if the URL hostname matches any patterns
export function hostnameMatches(patterns, url) {
  let subject = new URL(url);

  /* istanbul ignore next: only strings are provided internally by the client proxy; core (which
   * borrows this util) sometimes provides an array of patterns or undefined */
  patterns = typeof patterns === 'string'
    ? patterns.split(/[\s,]+/)
    : [].concat(patterns);

  for (let pattern of patterns) {
    if (pattern === '*') return true;
    if (!pattern) continue;

    // parse pattern
    let { groups: rule } = pattern.match(
      /^(?<hostname>.+?)(?::(?<port>\d+))?$/
    );

    // missing a hostname or ports do not match
    if (!rule.hostname || (rule.port && rule.port !== subject.port)) {
      continue;
    }

    // wildcards are treated the same as leading dots
    rule.hostname = rule.hostname.replace(/^\*/, '');

    // hostnames are equal or end with a wildcard rule
    if (rule.hostname === subject.hostname ||
        (rule.hostname.startsWith('.') &&
         subject.hostname.endsWith(rule.hostname))) {
      return true;
    }
  }

  return false;
}

// Returns the port number of a URL object. Defaults to port 443 for https
// protocols or port 80 otherwise.
export function port(options) {
  if (options.port) return options.port;
  return options.protocol === 'https:' ? 443 : 80;
}

// Returns a string representation of a URL-like object
export function href(options) {
  let { protocol, hostname, path, pathname, search, hash } = options;
  return `${protocol}//${hostname}:${port(options)}` +
    (path || `${pathname || ''}${search || ''}${hash || ''}`);
};

// Returns the proxy URL for a set of request options. An explicit `override` proxy URL is
// used as-is, without consulting the proxy env vars or NO_PROXY; the caller owns bypassing.
export function getProxy(options, override) {
  let envProxyUrl = (options.protocol === 'https:' &&
    (process.env.https_proxy || process.env.HTTPS_PROXY)) ||
    (process.env.http_proxy || process.env.HTTP_PROXY);

  let shouldProxy = !!override || (!!envProxyUrl && !hostnameMatches(
    stripQuotesAndSpaces(process.env.no_proxy || process.env.NO_PROXY)
    , href(options)));

  // only env values may carry stray quotes/spaces; an explicit override is used verbatim
  if (envProxyUrl && typeof envProxyUrl === 'string') { envProxyUrl = stripQuotesAndSpaces(envProxyUrl); }
  let proxyUrl = override || envProxyUrl;

  if (shouldProxy) {
    proxyUrl = new URL(proxyUrl);
    let isHttps = proxyUrl.protocol === 'https:';

    if (!isHttps && proxyUrl.protocol !== 'http:') {
      throw new Error(`Unsupported proxy protocol: ${proxyUrl.protocol}`);
    }

    let proxy = { isHttps };
    proxy.auth = !!proxyUrl.username && 'Basic ' + (proxyUrl.password
      ? Buffer.from(`${proxyUrl.username}:${proxyUrl.password}`)
      : Buffer.from(proxyUrl.username)).toString('base64');
    proxy.host = proxyUrl.hostname;
    proxy.port = port(proxyUrl);

    proxy.connect = () => (isHttps ? tls : net).connect({
      rejectUnauthorized: options.rejectUnauthorized,
      host: proxy.host,
      port: proxy.port
    });

    return proxy;
  }
}

// Proxified http agent
export class ProxyHttpAgent extends http.Agent {
  // needed for https proxies
  httpsAgent = new https.Agent({ keepAlive: true });

  // an optional `proxy` URL takes precedence over the proxy env vars
  constructor({ proxy, ...options } = {}) {
    super(options);
    this.proxy = proxy;
  }

  addRequest(request, options) {
    let proxy = getProxy(options, this.proxy);
    if (!proxy) return super.addRequest(request, options);
    logger('client:proxy').debug(`Proxying request: ${href(options)}`);

    // modify the request for proxying
    request.path = href(options);

    if (proxy.auth) {
      request.setHeader('Proxy-Authorization', proxy.auth);
    }

    // regenerate headers since we just changed things
    delete request._header;
    request._implicitHeader();

    if (request.outputData?.length > 0) {
      let first = request.outputData[0].data;
      let endOfHeaders = first.indexOf(CRLF.repeat(2)) + 4;
      request.outputData[0].data = request._header +
        first.substring(endOfHeaders);
    }

    // coerce the connection to the proxy
    options.port = proxy.port;
    options.host = proxy.host;
    delete options.path;

    if (proxy.isHttps) {
      // use the underlying https agent to complete the connection
      request.agent = this.httpsAgent;
      return this.httpsAgent.addRequest(request, options);
    } else {
      return super.addRequest(request, options);
    }
  }
}

// Proxified https agent
export class ProxyHttpsAgent extends https.Agent {
  // an optional `proxy` URL takes precedence over the proxy env vars
  constructor({ proxy, ...options } = {}) {
    // default keep-alive
    super({ keepAlive: true, ...options });
    this.proxy = proxy;
  }

  createConnection(options, callback) {
    let proxy = getProxy(options, this.proxy);
    if (!proxy) return super.createConnection(options, callback);
    logger('client:proxy').debug(`Proxying request: ${href(options)}`);

    // generate proxy connect message
    let host = `${options.hostname}:${port(options)}`;
    let connectMessage = [`CONNECT ${host} HTTP/1.1`, `Host: ${host}`];

    if (proxy.auth) {
      connectMessage.push(`Proxy-Authorization: ${proxy.auth}`);
    }

    connectMessage = connectMessage.join(CRLF);
    connectMessage += CRLF.repeat(2);

    // start the proxy connection and setup listeners
    let socket = proxy.connect();

    // destroying the socket re-emits 'error' and 'close'; only the first failure counts
    let failed = false;
    let handleError = err => {
      if (failed) return;
      failed = true;
      // a dual-stack proxy host fails with an AggregateError whose message is
      // empty; restore it before the message checks below. This changes the error itself on
      // purpose, so that retries see the same code and message
      err = flattenAggregateError(err);
      socket.destroy(err);
      logger('client:proxy').error(`Proxying request ${href(options)} failed: ${err}`);

      // We don't get statusCode here, relying on checking error message only
      if (!!err.message && (err.message?.includes('ECONNREFUSED') || err.message?.includes('EHOSTUNREACH'))) {
        logger('client:proxy').warn('If needed, Please verify if your proxy credentials are correct');
        logger('client:proxy').warn('Please check if your proxy is set correctly and reachable');
      }

      logger('client:proxy').warn('Please check network connection, proxy and ensure that following domains are whitelisted: github.com, percy.io, storage.googleapis.com. In case you are an enterprise customer make sure to whitelist "percy-enterprise.browserstack.com" as well.');
      callback(err);
    };

    let handleClose = () => handleError(
      new Error('Connection closed while sending request to upstream proxy')
    );

    // a request's `timeout` only starts once it has a socket, which is handed over after the
    // CONNECT reply; bound the handshake itself so a silent proxy cannot hang the request
    let handleTimeout = () => handleError(Object.assign(new Error(
      `Request to ${href(options)} timed out after ${options.timeout}ms waiting for the proxy`
    ), { code: 'ETIMEDOUT' }));

    let buffer = '';
    let handleData = data => {
      buffer += data.toString();
      // haven't received end of headers yet, keep buffering
      if (!buffer.includes(CRLF.repeat(2))) return;
      // stop listening after end of headers
      socket.off('data', handleData);

      if (buffer.match(STATUS_REG)?.[1] !== '200') {
        return handleError(new Error(
          'Error establishing proxy connection. ' +
            `Response from server was: ${buffer}`
        ));
      }

      // the tunnel is established; its later close (e.g. keep-alive teardown) is not a failure
      socket.off('error', handleError).off('close', handleClose).off('timeout', handleTimeout);
      socket.setTimeout(0);
      options.socket = socket;
      options.servername = options.hostname;
      // callback not passed in so not to be added as a listener
      callback(null, super.createConnection(options));
    };

    if (options.timeout) socket.setTimeout(options.timeout, handleTimeout);

    // send and handle the connect message
    socket
      .on('error', handleError)
      .on('close', handleClose)
      .on('data', handleData)
      .write(connectMessage);
  }
}

export function proxyAgentFor(url, options) {
  let cache = (proxyAgentFor.cache ||= new Map());
  let { protocol, hostname } = new URL(url);
  let cachekey = `${protocol}//${hostname}`;
  if (options?.proxy) cachekey += ` via ${options.proxy}`;

  // If we already have a cached agent, return it
  if (cache.has(cachekey)) {
    return cache.get(cachekey);
  }

  try {
    let agent;
    const pacUrl = process.env.PERCY_PAC_FILE_URL;

    // If PAC URL is provided, use PAC proxy (an explicit proxy takes precedence)
    if (pacUrl && !options?.proxy) {
      logger('client:proxy').info(`Using PAC file from: ${pacUrl}`);
      agent = createPacAgent(pacUrl, options);
    } else {
      // Fall back to other proxy configuration
      agent = protocol === 'https:'
        ? new ProxyHttpsAgent(options)
        : new ProxyHttpAgent(options);
    }

    // Cache the created agent
    cache.set(cachekey, agent);
    return agent;
  } catch (error) {
    logger('client:proxy').error(`Failed to create proxy agent: ${error.message}`);
    throw error;
  }
}
