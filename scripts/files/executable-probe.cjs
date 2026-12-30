// Run by verify-executable.sh with the Node that is bundled in a packaged executable. Prints the
// version, architecture, whether it has the fix for CVE-2026-111497, and how many of the roots
// listed in packages/client/src/trust.js it still bundles.
const tls = require('tls');
const zlib = require('zlib');
const crypto = require('crypto');

const DISTRUSTED_ROOTS = [
  '8d417db2dd8bf5e3084d1e3f196d583849d81bdd4c00c70b9d39369e96b8c782',
  'bd153ed7b0434f6886b17bce8bbe84ed340c7132d702a8f4fa318f756ecbd6f3'
];

const distrusted = tls.rootCertificates.filter(pem => {
  let spki = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return DISTRUSTED_ROOTS.includes(crypto.createHash('sha256').update(spki).digest('hex'));
});

console.log([
  process.version,
  process.arch,
  `brotli-fix=${'BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH' in zlib.constants}`,
  `distrusted-roots=${distrusted.length}`
].join(' '));
