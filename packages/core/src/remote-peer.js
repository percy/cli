import { isLoopbackAddress } from './server.js';

// The `discovery` config options that carry the customer's own credentials
const CREDENTIAL_KEYS = ['requestHeaders', 'authorization', 'cookies'];

// Lower-cases an address and unwraps an IPv4-mapped IPv6 address, for comparison
function normalizeAddress(address) {
  return address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
}

// Returns true when a socket's peer is on this host: a loopback address, or the address the
// connection was accepted on (a local client when PERCY_SERVER_HOST is a LAN address). A missing
// address is another host, so callers fail closed. Only socket addresses are read; request headers
// such as Origin, Host or X-Forwarded-For are chosen by the caller.
export function isSameHost(socket) {
  let { remoteAddress, localAddress } = socket ?? {};
  if (!remoteAddress) return false;
  if (isLoopbackAddress(remoteAddress)) return true;
  return !!localAddress && normalizeAddress(remoteAddress) === normalizeAddress(localAddress);
}

// Returns true when the config holds any discovery request headers, basic auth or cookies
export function hasDiscoveryCredentials(config) {
  return CREDENTIAL_KEYS.some(key => Object.keys(config.discovery?.[key] ?? {}).length > 0);
}

// Returns a copy of the config without discovery credentials; the original is not changed
export function withoutDiscoveryCredentials(config) {
  let discovery = { ...config.discovery };
  for (let key of CREDENTIAL_KEYS) delete discovery[key];
  return { ...config, discovery };
}
