// Loopback and unspecified hosts, as serialized by the URL parser: names are
// lowercase, IPv4 is four decimal parts and IPv4-mapped IPv6 is hexadecimal.
// 0.0.0.0 and :: are included since `percy exec` exports them as the address
// when the server is bound to them.
const LOCAL_HOSTS = [
  /^(.*\.)?localhost\.?$/,
  /^127\.\d+\.\d+\.\d+$/,
  /^0\.0\.0\.0$/,
  /^::1?$/,
  /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/
];

// Returns the host (and port) of an http(s) URL that is not on this machine,
// otherwise null. Never returns user-info, which may contain credentials.
export function remoteHost(url) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch (e) {
    return null;
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) return null;

  // IPv6 hostnames are wrapped in brackets
  let hostname = parsed.hostname.replace(/^\[|\]$/g, '');

  return LOCAL_HOSTS.some(local => local.test(hostname)) ? null : parsed.host;
}

export default remoteHost;
