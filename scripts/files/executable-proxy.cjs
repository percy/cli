// Run by verify-executable.sh. Starts a proxy that serves a sitemap for a host that doesn't exist,
// and writes a PAC file that sends requests for that host to it.
const fs = require('fs');
const http = require('http');

const server = http.createServer((req, res) => {
  if (req.url !== 'http://percy-pac-check.invalid/sitemap.xml') return res.writeHead(404).end();

  res.writeHead(200, { 'content-type': 'application/xml' });
  res.end('<urlset><url><loc>http://percy-pac-check.invalid/</loc></url></urlset>');
});

server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(process.argv[2], `function FindProxyForURL(url, host) {
    return host === "percy-pac-check.invalid" ? "PROXY 127.0.0.1:${server.address().port}" : "DIRECT";
  }`);
});
