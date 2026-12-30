import fs from 'fs';
import os from 'os';
import tls from 'tls';
import path from 'path';
import https from 'https';
import { execFile } from 'child_process';
import { pathToFileURL } from 'url';
import { promisify } from 'util';
import {
  request,
  DISTRUSTED_ROOTS,
  isTrustedCertificate,
  trustedCertificates,
  usesOpenSSLStore,
  dropDistrustedRoots
} from '@percy/client/utils';

const ssl = {
  cert: fs.readFileSync('./test/certs/test.crt', 'utf-8'),
  key: fs.readFileSync('./test/certs/test.key', 'utf-8')
};

// newer versions of Node no longer bundle the distrusted roots, so keep a copy to test with
const distrusted = fs.readFileSync('./test/certs/distrusted-roots.pem', 'utf-8')
  .match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);

describe('Unit / Trust', () => {
  it('distrusts the roots of the compromised eMudhra intermediates', () => {
    expect([...DISTRUSTED_ROOTS.values()]).toEqual([
      'emSign ECC Root CA - G3',
      'AAA Certificate Services'
    ]);

    expect(distrusted.length).toBe(DISTRUSTED_ROOTS.size);
    expect(distrusted.some(isTrustedCertificate)).toBe(false);
    expect(isTrustedCertificate(ssl.cert)).toBe(true);
  });

  it('does not trust certificates that cannot be parsed', () => {
    expect(isTrustedCertificate(
      '-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----'
    )).toBe(false);
  });

  describe('trustedCertificates', () => {
    it('filters the CA certificates Node trusts by default', () => {
      spyOn(tls, 'getCACertificates').and.returnValue([ssl.cert, ...distrusted]);

      expect(trustedCertificates()).toEqual([ssl.cert]);
      expect(tls.getCACertificates).toHaveBeenCalledOnceWith('default');
    });

    it('keeps NODE_EXTRA_CA_CERTS and drops the distrusted roots found in it', async () => {
      // Node only reads this variable once at startup, so check it in a new process
      let bundle = path.join(os.tmpdir(), `percy-extra-ca-${process.pid}.pem`);
      fs.writeFileSync(bundle, [ssl.cert, ...distrusted, ''].join('\n'));

      try {
        let { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
          import tls from 'tls';
          let before = tls.getCACertificates('default');
          await import(${JSON.stringify(pathToFileURL(path.resolve('dist/utils.js')).href)});
          console.log(JSON.stringify({ before, after: tls.getCACertificates('default') }));
        `], {
          env: { ...process.env, NODE_OPTIONS: '--use-bundled-ca', NODE_EXTRA_CA_CERTS: bundle },
          maxBuffer: 1024 * 1024 * 10
        });

        let { before, after } = JSON.parse(stdout);
        let bodies = pems => pems.map(pem => pem.replace(/\s/g, ''));

        expect(bodies(before)).toEqual(jasmine.arrayContaining(bodies([ssl.cert, ...distrusted])));
        expect(bodies(after)).toContain(bodies([ssl.cert])[0]);
        expect(after.every(isTrustedCertificate)).toBe(true);
      } finally {
        fs.unlinkSync(bundle);
      }
    });
  });

  describe('usesOpenSSLStore', () => {
    let { NODE_OPTIONS } = process.env;
    let { execArgv } = process;

    beforeEach(() => {
      delete process.env.NODE_OPTIONS;
      process.execArgv = [];
    });

    afterEach(() => {
      if (NODE_OPTIONS == null) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = NODE_OPTIONS;
      process.execArgv = execArgv;
    });

    it('follows how Node was built by default', () => {
      expect(usesOpenSSLStore()).toBe(!!process.config.variables.node_use_openssl_ca);
      expect(usesOpenSSLStore({})).toBe(false);
      expect(usesOpenSSLStore({ node_use_openssl_ca: 1 })).toBe(true);
    });

    for (let [options, expected] of [
      ['--use-openssl-ca', true],
      ['--use_openssl_ca', true],
      ['--use-system-ca', false],
      ['--use-openssl-ca --use-bundled-ca', false],
      ['--use_bundled_ca --use-openssl-ca', true]
    ]) {
      it(`returns ${expected} for NODE_OPTIONS="${options}"`, () => {
        process.env.NODE_OPTIONS = options;
        expect(usesOpenSSLStore({})).toBe(expected);
      });
    }

    it('lets --use-bundled-ca override an OpenSSL build default', () => {
      process.env.NODE_OPTIONS = '--use-bundled-ca';
      expect(usesOpenSSLStore({ node_use_openssl_ca: 1 })).toBe(false);
    });

    it('lets command-line options take precedence over NODE_OPTIONS', () => {
      process.env.NODE_OPTIONS = '--use-openssl-ca';
      process.execArgv = ['--use-bundled-ca'];
      expect(usesOpenSSLStore({})).toBe(false);
    });
  });

  describe('dropDistrustedRoots', () => {
    let server;

    beforeAll(async () => {
      server = https.createServer(ssl, (req, res) => res.end('ok'));
      await new Promise(resolve => server.listen(0, resolve));
    });

    afterAll(async () => {
      await new Promise(resolve => server.close(resolve));
    });

    let get = options => request(`https://localhost:${server.address().port}/`, {
      agent: new https.Agent({ maxCachedSessions: 0 }), retries: 0, ...options
    });

    it('removes the distrusted roots when the client utils are imported', () => {
      // nothing is changed when Node verifies against the OS-managed OpenSSL store
      if (usesOpenSSLStore()) {
        expect(tls.getCACertificates('default').length).toBeGreaterThan(0);
      } else {
        expect(tls.getCACertificates('default').every(isTrustedCertificate)).toBe(true);
      }
    });

    it('still verifies certificates against the remaining roots', async () => {
      await expectAsync(get()).toBeRejectedWith(jasmine.objectContaining({
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT'
      }));
    });

    it('respects an explicitly provided ca', async () => {
      await expectAsync(get({ ca: ssl.cert })).toBeResolvedTo('ok');
    });

    describe('with setDefaultCACertificates', () => {
      let { setDefaultCACertificates, getCACertificates } = tls;
      let { NODE_OPTIONS } = process.env;
      let { execArgv } = process;

      beforeEach(() => {
        // use the bundled roots regardless of how Node was built or the tests were run
        process.env.NODE_OPTIONS = '--use-bundled-ca';
        process.execArgv = [];
        tls.setDefaultCACertificates = jasmine.createSpy('setDefaultCACertificates');
        tls.getCACertificates = jasmine.createSpy('getCACertificates');
      });

      afterEach(() => {
        Object.assign(tls, { setDefaultCACertificates, getCACertificates });
        if (NODE_OPTIONS == null) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = NODE_OPTIONS;
        process.execArgv = execArgv;
      });

      it('replaces the default CA certificates without the distrusted roots', () => {
        tls.getCACertificates.and.returnValue([ssl.cert, ...distrusted]);
        dropDistrustedRoots();

        expect(tls.getCACertificates).toHaveBeenCalledWith('default');
        expect(tls.setDefaultCACertificates).toHaveBeenCalledOnceWith([ssl.cert]);
      });

      it('leaves the default CA certificates alone without distrusted roots', () => {
        tls.getCACertificates.and.returnValue([ssl.cert]);
        dropDistrustedRoots();

        expect(tls.setDefaultCACertificates).not.toHaveBeenCalled();
      });

      it('throws when Node cannot replace the default CA certificates', () => {
        tls.setDefaultCACertificates = undefined;

        expect(() => dropDistrustedRoots()).toThrowError(
          `Node ${process.version} is not supported. @percy/client requires Node 24.5.0 or later.`
        );
      });

      for (let flag of ['--use-openssl-ca', '--use_openssl_ca']) {
        it(`does nothing when Node uses the OS trust store via ${flag}`, () => {
          process.env.NODE_OPTIONS = `--max-old-space-size=4096 ${flag}`;
          dropDistrustedRoots();

          expect(tls.getCACertificates).not.toHaveBeenCalled();
          expect(tls.setDefaultCACertificates).not.toHaveBeenCalled();
        });
      }

      it('still drops the distrusted roots when Node adds the system store', () => {
        process.env.NODE_OPTIONS = '--use-bundled-ca --use-system-ca';
        tls.getCACertificates.and.returnValue([ssl.cert, ...distrusted]);
        dropDistrustedRoots();

        expect(tls.setDefaultCACertificates).toHaveBeenCalledOnceWith([ssl.cert]);
      });
    });
  });
});
