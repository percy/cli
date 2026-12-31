import { ProxyHttpAgent, ProxyHttpsAgent, createPacAgent, getProxy, proxyAgentFor } from '../../src/proxy.js';
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { pathToFileURL } from 'url';
import { PacProxyAgent } from 'pac-proxy-agent';
import logger from '@percy/logger/test/helpers';

describe('proxy', () => {
  describe('getProxy', () => {
    beforeEach(async () => {
      process.env.http_proxy = 'http://proxy.com:8080';
    });

    afterEach(() => {
      delete process.env.no_proxy;
    });

    it('should return proxy object if proxy is set', () => {
      const options = { protocol: 'http:', hostname: 'example.com' };
      const proxy = getProxy(options);
      expect(proxy).toBeInstanceOf(Object);
    });

    it('should prefer an explicit proxy over env and NO_PROXY', () => {
      process.env.no_proxy = '*';
      const options = { protocol: 'https:', hostname: 'example.com' };
      expect(getProxy(options)).toBeUndefined();
      expect(getProxy(options, 'http://other.com:3128')).toEqual(jasmine.objectContaining({
        host: 'other.com', port: '3128'
      }));
    });

    it('should return undefined if no proxy is set', () => {
      delete process.env.http_proxy;
      const options = { protocol: 'http:', hostname: 'example.com' };
      expect(getProxy(options)).toBeUndefined();
    });
  });

  describe('createPacAgent', () => {
    it('should create a PAC proxy agent successfully', () => {
      const pacUrl = 'http://example.com/proxy.pac';
      const options = { keepAlive: true };
      const agent = createPacAgent(pacUrl, options);
      expect(agent).toBeInstanceOf(PacProxyAgent);
    });

    it('should throw an error if PAC proxy agent creation fails', () => {
      const pacUrl = 'http://invalid-url/proxy.pac';
      const options = { keepAlive: true };
      createPacAgent(pacUrl, options);
      expect(createPacAgent).toThrow();
    });

    it('reads local PAC files without leaving a file handle to garbage collection', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'percy pac-'));
      const file = path.join(dir, 'proxy.pac');
      const pac = 'function FindProxyForURL() { return "PROXY example.com:1234"; }';
      fs.writeFileSync(file, pac);

      try {
        // the inherited method is the one that leaks the handle
        const inherited = spyOn(PacProxyAgent.prototype, 'loadPacFile').and.callThrough();
        const agent = createPacAgent(pathToFileURL(file).href);

        await expectAsync(agent.loadPacFile()).toBeResolvedTo(pac);
        const resolve = await agent.getResolver();
        await expectAsync(resolve('http://percy.io/', 'percy.io')).toBeResolvedTo('PROXY example.com:1234');
        expect(inherited).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(dir, { recursive: true });
      }
    });

    it('still loads remote PAC files', async () => {
      const pac = 'function FindProxyForURL() { return "DIRECT"; }';
      const agent = createPacAgent(`data:application/x-ns-proxy-autoconfig,${encodeURIComponent(pac)}`);

      await expectAsync(agent.loadPacFile()).toBeResolvedTo(pac);
    });
  });

  describe('proxyAgentFor', () => {
    beforeEach(async () => {
      await logger.mock({ level: 'debug' });
      proxyAgentFor.cache?.clear();
      process.env.PERCY_PAC_FILE_URL = 'http://example.com/proxy.pac';
    });

    afterEach(async () => {
      delete process.env.PERCY_PAC_FILE_URL;
    });

    it('should return cached agent if available', () => {
      delete process.env.PERCY_PAC_FILE_URL;
      const url = 'http://example.com';
      const options = {};
      const agent = new ProxyHttpAgent(options);
      proxyAgentFor.cache?.set('http://example.com', agent);
      expect(proxyAgentFor(url, options)).toBe(agent);
    });

    it('should create and cache new HTTP agent if not available', () => {
      delete process.env.PERCY_PAC_FILE_URL;
      const url = 'http://example.com';
      const options = {};
      const agent = proxyAgentFor(url, options);
      expect(agent).toBeInstanceOf(ProxyHttpAgent);
      expect(proxyAgentFor.cache.get('http://example.com')).toBe(agent);
    });

    it('should create and cache new HTTPS agent if not available', () => {
      delete process.env.PERCY_PAC_FILE_URL;
      const url = 'https://example.com';
      const options = {};
      const agent = proxyAgentFor(url, options);
      expect(agent).toBeInstanceOf(ProxyHttpsAgent);
      expect(proxyAgentFor.cache.get('https://example.com')).toBe(agent);
    });

    it('should create PAC proxy agent if PAC URL is provided', () => {
      const url = 'http://example.com';
      const options = {};
      const agent = proxyAgentFor(url, options);
      expect(agent).toBeInstanceOf(PacProxyAgent);
    });

    it('should create a separately cached agent for an explicit proxy, ignoring PAC', () => {
      const url = 'https://example.com';
      const agent = proxyAgentFor(url, { proxy: 'http://localhost:8118' });
      expect(agent).toBeInstanceOf(ProxyHttpsAgent);
      expect(agent.proxy).toBe('http://localhost:8118');
      expect(proxyAgentFor(url, { proxy: 'http://localhost:8118' })).toBe(agent);
      expect(proxyAgentFor(url)).toBeInstanceOf(PacProxyAgent);
    });

    it('logs an error and throws when proxy agent creation fails', () => {
      const url = 'http://example.com';
      const options = {};
      process.env.PERCY_PAC_FILE_URL = 'invalid-url';
      // Assert on the prefix we own, not on Node's wording: Node <18 threw
      // "Invalid URL: invalid-url" and Node >=18 dropped the offending input,
      // leaving just "Invalid URL".
      expect(() => proxyAgentFor(url, options))
        .toThrowError(/^Failed to initialize PAC proxy: Invalid URL/);
    });
  });

  describe('ProxyHttpsAgent', () => {
    beforeEach(async () => {
      await logger.mock({ level: 'debug' });
    });

    it('classifies a dual-stack AggregateError from the proxy by its sub-errors', async () => {
      // what Node >=20 emits when every address of the proxy host refuses: the
      // aggregate's own message is empty, so the reachability hint was skipped
      let error = new AggregateError([new Error('connect ECONNREFUSED ::1:8080')]);
      error.code = 'ECONNREFUSED';

      let socket = jasmine.createSpyObj('socket', ['write', 'destroy', 'off']);
      socket.on = jasmine.createSpy('on').and.callFake((event, handler) => {
        if (event === 'error') setTimeout(() => handler(error));
        return socket;
      });
      spyOn(net, 'connect').and.returnValue(socket);

      let agent = new ProxyHttpsAgent({ proxy: 'http://localhost:8080' });
      let failure = await new Promise(resolve => agent.createConnection(
        { protocol: 'https:', hostname: 'example.com', port: 443 }, resolve));

      expect(failure).toBe(error);
      expect(logger.stderr).toEqual(jasmine.arrayContaining([
        '[percy:client:proxy] Proxying request https://example.com:443 failed: ' +
          'AggregateError: connect ECONNREFUSED ::1:8080',
        '[percy:client:proxy] Please check if your proxy is set correctly and reachable'
      ]));
    });
  });
});
