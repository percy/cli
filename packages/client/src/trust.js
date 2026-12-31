import tls from 'tls';
import crypto from 'crypto';
import logger from '@percy/logger';

// SHA-256 hashes of the SubjectPublicKeyInfo of root certificates that must no longer be trusted.
// Some supported versions of Node still bundle them, and NODE_EXTRA_CA_CERTS can add them back.
// Both chain to eMudhra intermediates whose private keys are publicly known
// (https://emudhra.we-have-a-problem.com): emSign directly, and AAA Certificate Services via a
// Sectigo cross-sign. Browsers and operating systems already distrust them.
export const DISTRUSTED_ROOTS = new Map([
  ['8d417db2dd8bf5e3084d1e3f196d583849d81bdd4c00c70b9d39369e96b8c782', 'emSign ECC Root CA - G3'],
  ['bd153ed7b0434f6886b17bce8bbe84ed340c7132d702a8f4fa318f756ecbd6f3', 'AAA Certificate Services']
]);

// Returns true when a PEM certificate is not one of the distrusted roots. Like Node, certificates
// that cannot be parsed are not trusted.
export function isTrustedCertificate(pem) {
  try {
    let spki = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
    return !DISTRUSTED_ROOTS.has(crypto.createHash('sha256').update(spki).digest('hex'));
  } catch (error) {
    logger('client:trust').debug(`Skipping a CA certificate that cannot be parsed: ${error.message}`);
    return false;
  }
}

// Returns the CA certificates Node trusts by default, including those from NODE_EXTRA_CA_CERTS,
// without the distrusted roots.
export function trustedCertificates() {
  return tls.getCACertificates('default').filter(isTrustedCertificate);
}

// Returns true when Node verifies against the OpenSSL store instead of its bundled roots. Distro
// builds (e.g. Debian and Ubuntu) default to the OpenSSL store, and either default can be switched
// with --use-openssl-ca or --use-bundled-ca, where the last option wins and command-line options
// take precedence over NODE_OPTIONS. Unlike these, --use-system-ca adds to the bundled roots.
export function usesOpenSSLStore(variables = process.config.variables) {
  let openssl = !!variables.node_use_openssl_ca;
  let options = [...(process.env.NODE_OPTIONS ?? '').split(/\s+/), ...process.execArgv];

  for (let option of options) {
    // Node accepts both dashes and underscores in option names
    option = option.replace(/_/g, '-');
    if (option === '--use-openssl-ca') openssl = true;
    if (option === '--use-bundled-ca') openssl = false;
  }

  return openssl;
}

// Removes the distrusted roots from the CA certificates used by every TLS connection in this
// process that does not provide its own `ca` option (http, https, proxies, fetch).
export function dropDistrustedRoots() {
  // the OpenSSL store is managed by the OS, and OS vendors have removed the distrusted roots
  if (usesOpenSSLStore()) return;

  // Programs that import this package directly skip the version check in @percy/cli. Fail loudly
  // for them, since carrying on would silently keep trusting the compromised roots.
  if (!tls.setDefaultCACertificates) {
    throw new Error(`Node ${process.version} is not supported. @percy/client requires Node 24.5.0 or later.`);
  }

  let trusted = trustedCertificates();

  if (trusted.length !== tls.getCACertificates('default').length) {
    tls.setDefaultCACertificates(trusted);
  }
}
