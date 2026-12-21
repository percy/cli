import {
  isSameHost,
  hasDiscoveryCredentials,
  withoutDiscoveryCredentials
} from '../../src/remote-peer.js';
import { isLoopbackAddress } from '../../src/server.js';

describe('Unit / remote-peer', () => {
  describe('isLoopbackAddress', () => {
    for (let address of ['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', '::FFFF:127.0.0.1', '::1%lo0']) {
      it(`accepts ${address}`, () => expect(isLoopbackAddress(address)).toBe(true));
    }

    for (let address of ['127.999.0.1', '10.0.0.5', '', undefined, 127]) {
      it(`refuses ${JSON.stringify(address)}`, () => expect(isLoopbackAddress(address)).toBe(false));
    }
  });

  describe('isSameHost', () => {
    for (let [remoteAddress, localAddress] of [
      ['127.0.0.1', '127.0.0.1'],
      ['::1', '::1'],
      ['::ffff:127.0.0.1', '::ffff:127.0.0.1'],
      ['127.0.0.2', undefined],
      ['192.168.1.10', '192.168.1.10'],
      ['::ffff:192.168.1.10', '192.168.1.10'],
      ['FD00::1', 'fd00::1']
    ]) {
      it(`accepts ${remoteAddress} on ${localAddress}`, () => {
        expect(isSameHost({ remoteAddress, localAddress })).toBe(true);
      });
    }

    for (let [remoteAddress, localAddress] of [
      ['192.168.1.50', '192.168.1.10'],
      ['::ffff:10.0.0.5', '::ffff:10.0.0.6'],
      ['fe80::1%en0', 'fe80::2%en0'],
      ['fd00::1', undefined],
      ['', ''],
      [undefined, undefined]
    ]) {
      it(`refuses ${JSON.stringify(remoteAddress)} on ${JSON.stringify(localAddress)}`, () => {
        expect(isSameHost({ remoteAddress, localAddress })).toBe(false);
      });
    }

    it('refuses a missing socket', () => {
      expect(isSameHost()).toBe(false);
    });
  });

  describe('hasDiscoveryCredentials', () => {
    for (let discovery of [
      { requestHeaders: { a: 'b' } },
      { authorization: { username: 'u' } },
      { cookies: { a: 'b' } },
      { cookies: [{ name: 'a', value: 'b' }] }
    ]) {
      it(`is true for ${JSON.stringify(discovery)}`, () => {
        expect(hasDiscoveryCredentials({ discovery })).toBe(true);
      });
    }

    for (let discovery of [
      {},
      { requestHeaders: {}, authorization: {}, cookies: {} },
      { cookies: [] },
      undefined
    ]) {
      it(`is false for ${JSON.stringify(discovery)}`, () => {
        expect(hasDiscoveryCredentials({ discovery })).toBe(false);
      });
    }
  });

  describe('withoutDiscoveryCredentials', () => {
    it('returns a copy without credentials and leaves the original unchanged', () => {
      let config = {
        snapshot: { widths: [1000] },
        discovery: {
          requestHeaders: { a: 'b' },
          authorization: { username: 'u' },
          cookies: { c: 'd' },
          concurrency: 1
        }
      };
      let original = JSON.parse(JSON.stringify(config));

      expect(withoutDiscoveryCredentials(config))
        .toEqual({ snapshot: { widths: [1000] }, discovery: { concurrency: 1 } });
      expect(config).toEqual(original);
    });
  });
});
