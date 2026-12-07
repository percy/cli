import net from 'net';
import tls from 'tls';
import fs from 'fs';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import { once } from 'events';
import { fileURLToPath } from 'url';
import { Agent } from 'agent-base';
import { createPacResolver } from 'pac-resolver';
import { getQuickJS } from '@tootallnate/quickjs-emscripten';

/**
 * PAC proxy agent, adapted from pac-proxy-agent@7 (MIT, Nathan Rajlich).
 *
 * NOTE: This is the only copy. @percy/client imports it as
 * `@percy/sdk-utils/pac-agent`; it lives here because sdk-utils must stay
 * self-contained (see the note at the top of ./proxy.js).
 *
 * pac-proxy-agent loads the PAC file through get-uri, which pulls in basic-ftp
 * for ftp:// URLs and carries its advisories into every install. This version
 * fetches the PAC file itself over http(s), file and data URLs only.
 */

const MAX_REDIRECTS = 5;
// every request waits on the PAC file, so a server that never answers must not hang them
const PAC_TIMEOUT = 30000;
const PROTOCOLS = ['data:', 'file:', 'http:', 'https:'];

function setServernameFromNonIpHost(options) {
  if (options.servername === undefined && options.host && !net.isIP(options.host)) {
    return { ...options, servername: options.host };
  }

  return options;
}

// decodes a `data:[<mediatype>][;base64],<data>` URL. A `%` that does not start
// an escape is kept as is, so scripts like `h.length % 2` load unencoded.
function readDataUrl(url) {
  let match = url.href.match(/^data:([^,]*?)(;base64)?,(.*)$/s);
  if (!match) throw new Error('Invalid data URL for PAC file');
  let data = decodeURIComponent(match[3].replace(/%(?![0-9a-f]{2})/gi, '%25'));
  return match[2] ? Buffer.from(data, 'base64').toString('utf8') : data;
}

// GETs a PAC file, following redirects. The validators from the last load are
// sent only to the URL that served them, so an unchanged file comes back as a
// 304 with no body. Resolves with the URL that answered, to scope validators.
function requestPacFile(url, cache, timeout, redirects = 0) {
  return new Promise((resolve, reject) => {
    let { get } = url.protocol === 'https:' ? https : http;
    let conditional = !!cache && cache.url === url.href;
    let headers = {};

    if (conditional && cache.etag) headers['if-none-match'] = cache.etag;
    if (conditional && cache.lastModified) headers['if-modified-since'] = cache.lastModified;

    let req = get(url, { headers }, res => {
      let { statusCode, headers: resHeaders } = res;

      if (statusCode >= 300 && statusCode < 400 && statusCode !== 304 && resHeaders.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new Error(`Too many redirects loading PAC file: ${url.href}`));

        let next;
        try { next = new URL(resHeaders.location, url); } catch {
          return reject(new Error(`Invalid redirect location "${resHeaders.location}" loading PAC file from ${url.href}`));
        }

        // the PAC file decides where all traffic goes, so never trade https for a weaker scheme
        if (next.protocol !== 'https:' && (url.protocol === 'https:' || next.protocol !== 'http:')) {
          return reject(new Error(`Refusing to follow a redirect from ${url.href} to ${next.href} loading PAC file`));
        }

        return resolve(requestPacFile(next, cache, timeout, redirects + 1));
      }

      // only a conditional request can be answered with "not modified"
      if (statusCode === 304 && conditional) {
        res.resume();
        return resolve({ notModified: true });
      }

      if (statusCode < 200 || statusCode >= 300) {
        res.resume();
        return reject(new Error(`Failed to load PAC file from ${url.href}: HTTP ${statusCode}`));
      }

      // a connection closed before the whole body arrived must not leave the load pending
      // (on Node 14 an aborted response emits neither 'error' nor 'end')
      let incomplete = () => reject(new Error(`Connection closed before the PAC file finished loading from ${url.href}`));
      let chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('aborted', incomplete);
      res.on('close', () => !res.complete && incomplete());
      res.on('end', () => resolve({
        code: Buffer.concat(chunks).toString('utf8'),
        url: url.href,
        etag: resHeaders.etag,
        lastModified: resHeaders['last-modified']
      }));
    }).on('error', reject);

    req.setTimeout(timeout, () => req.destroy(
      new Error(`Timed out after ${timeout}ms loading PAC file from ${url.href}`)));
  });
}

export class PacProxyAgent extends Agent {
  constructor(uri, opts) {
    super(opts);

    // strip the "pac+" prefix
    let uriStr = (typeof uri === 'string' ? uri : uri.href).replace(/^pac\+/i, '');

    // keep the URL in the message, which newer Node versions leave out
    try { this.uri = new URL(uriStr); } catch {
      throw new TypeError(`Invalid URL: ${uriStr}`);
    }

    if (!PROTOCOLS.includes(this.uri.protocol)) {
      throw new Error(`Unsupported PAC file protocol "${this.uri.protocol}", ` +
        'serve the PAC file over http(s) or from a file instead');
    }

    this.opts = { filename: this.uri.href, ...opts };
    this.pacTimeout = opts?.pacTimeout ?? PAC_TIMEOUT;
    this.cache = undefined;
    this.resolver = undefined;
    this.resolverHash = '';
    this.resolverPromise = undefined;
  }

  // Loads the PAC file if necessary, and returns a `FindProxyForURL()` resolver
  getResolver() {
    if (!this.resolverPromise) {
      let clear = () => { this.resolverPromise = undefined; };
      this.resolverPromise = this.loadResolver();
      this.resolverPromise.then(clear, clear);
    }

    return this.resolverPromise;
  }

  async loadResolver() {
    let [qjs, file] = await Promise.all([getQuickJS(), this.loadPacFile()]);
    // the file was not modified since the last load
    if (file.code == null) return this.resolver;

    let hash = crypto.createHash('sha1').update(file.code).digest('hex');

    if (!this.resolver || this.resolverHash !== hash) {
      // compile first: a file that fails to compile must not replace the active
      // resolver's validators, or the next load would wrongly get a 304
      this.resolver = createPacResolver(qjs, file.code, this.opts);
      this.resolverHash = hash;
    }

    if (file.validators) this.cache = file.validators;
    return this.resolver;
  }

  // Returns `{ code, validators }`; `code` is null when an http(s) file is unchanged
  async loadPacFile() {
    let { protocol } = this.uri;

    if (protocol === 'data:') return { code: readDataUrl(this.uri) };
    if (protocol === 'file:') return { code: await fs.promises.readFile(fileURLToPath(this.uri), 'utf8') };

    let res = await requestPacFile(this.uri, this.resolver && this.cache, this.pacTimeout);
    if (res.notModified) return { code: null };

    return { code: res.code, validators: { url: res.url, etag: res.etag, lastModified: res.lastModified } };
  }

  // Returns the agent for one PAC route, or null for an unknown route type
  async agentFor(type, target, tunnel) {
    if (type === 'SOCKS' || type === 'SOCKS5' || type === 'SOCKS4') {
      let { SocksProxyAgent } = await import('socks-proxy-agent');
      return new SocksProxyAgent(`${type === 'SOCKS4' ? 'socks4a' : 'socks'}://${target}`, this.opts);
    }

    if (type === 'PROXY' || type === 'HTTP' || type === 'HTTPS') {
      let proxyURL = `${type === 'HTTPS' ? 'https' : 'http'}://${target}`;

      if (tunnel) {
        let { HttpsProxyAgent } = await import('https-proxy-agent');
        return new HttpsProxyAgent(proxyURL, this.opts);
      }

      let { HttpProxyAgent } = await import('http-proxy-agent');
      return new HttpProxyAgent(proxyURL, this.opts);
    }

    return null;
  }

  // Called when the node-core HTTP client library is creating a new request
  async connect(req, opts) {
    let { secureEndpoint } = opts;
    let isWebSocket = req.getHeader('upgrade') === 'websocket';
    let resolver = await this.getResolver();

    let protocol = secureEndpoint ? 'https:' : 'http:';
    let host = opts.host && net.isIPv6(opts.host) ? `[${opts.host}]` : opts.host;
    let url = new URL(req.path, `${protocol}//${host}`);

    // default to DIRECT when nothing is returned
    let result = (await resolver(url)) || 'DIRECT';
    let proxies = String(result).trim().split(/\s*;\s*/g).filter(Boolean);

    if (this.opts.fallbackToDirect && !proxies.includes('DIRECT')) {
      proxies.push('DIRECT');
    }

    for (let proxy of proxies) {
      let [type, target] = proxy.split(/\s+/);

      // a malformed entry (bad host, unknown type) moves on to the next route
      try {
        if (type === 'DIRECT') {
          let socket = secureEndpoint
            ? tls.connect(setServernameFromNonIpHost(opts))
            : net.connect(opts);

          await once(socket, 'connect');
          req.emit('proxy', { proxy, socket });
          return socket;
        }

        let agent = await this.agentFor(type, target, secureEndpoint || isWebSocket);
        if (!agent) throw new Error(`Could not determine proxy type for: ${proxy}`);

        let s = await agent.connect(req, opts);
        if (!(s instanceof net.Socket)) throw new Error('Expected a `net.Socket` to be returned from agent');
        req.emit('proxy', { proxy, socket: s });
        return s;
      } catch (error) {
        req.emit('proxy', { proxy, error });
      }
    }

    throw new Error(`Failed to establish a socket connection to proxies: ${JSON.stringify(proxies)}`);
  }
}

// the default export is this module's namespace, as in ./index.js, so other
// packages can `import pacAgent from '@percy/sdk-utils/pac-agent'` whether they
// load the CommonJS build natively or through Babel
export * as default from './pac-agent.js';
