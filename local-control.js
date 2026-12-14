'use strict';
// Local control port: lets a process on this PC (an AI coding session, a script) drive the stream without the admin key.
//
// Why a second listener instead of a key: the Cloudflare tunnel only routes to port 3000 (and the stream on 80), so a
// listener bound to 127.0.0.1 on another port cannot be reached from the internet at all, and the key never has to be
// read or pasted by anything automated.
//
// What it guards against, in order:
//   - other machines:   bound to 127.0.0.1, and the socket's remote address must be loopback
//   - the tunnel:       anything carrying Cloudflare headers is refused (belt and braces: the tunnel does not route here)
//   - web pages:        a browser always sends Origin on cross-site POSTs/fetches, so any Origin is refused, and Host must
//                       be 127.0.0.1:<port> or localhost:<port> (DNS rebinding)
//   - scope:            only the routes in ALLOWED (stream start/stop, status, logs, update), never keys, passes or settings
const http = require('http');

const LOCAL_CONTROL_PORT = 3010;
const ALLOWED = [
  ['GET', '/api/status'],
  ['POST', '/api/launch-ps'],
  ['POST', '/api/stop-ps'],
  ['POST', '/api/launch-cf'],
  ['POST', '/api/stop-cf'],
  ['POST', '/api/stop-all'],
  ['GET', '/api/logs'],
  ['GET', '/api/update/status'],
  ['POST', '/api/update/apply'],
];
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Pure check, for the tests: returns null when the request may pass, or [status, reason].
function checkLocalRequest({ method, url, headers = {}, remoteAddress, port = LOCAL_CONTROL_PORT }) {
  if (!LOOPBACK.has(String(remoteAddress || ''))) return [403, 'not_loopback'];
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[String(k).toLowerCase()] = v;
  if (Object.keys(h).some((k) => k.startsWith('cf-')) || h['cdn-loop'] || h['x-forwarded-for']) return [403, 'proxied'];
  if (h.origin !== undefined) return [403, 'browser_origin'];
  const host = String(h.host || '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return [403, 'bad_host'];
  let pathname;
  try { pathname = new URL(url, 'http://localhost').pathname; } catch (e) { return [400, 'bad_url']; }
  if (!ALLOWED.some(([m, p]) => m === method && p === pathname)) return [404, 'not_allowed'];
  return null;
}

// forward(req, res) hands an accepted request to the main server's handler; req.localControl = true lets isAdmin() pass it.
function createLocalControlServer(forward, { port = LOCAL_CONTROL_PORT, log = () => {} } = {}) {
  const srv = http.createServer((req, res) => {
    const verdict = checkLocalRequest({ method: req.method, url: req.url, headers: req.headers, remoteAddress: req.socket.remoteAddress, port });
    if (verdict) {
      res.writeHead(verdict[0], { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: verdict[1] }));
      log(`local-control: refused ${req.method} ${req.url} (${verdict[1]})`);
      return;
    }
    req.localControl = true;
    log(`local-control: ${req.method} ${req.url}`);
    forward(req, res);
  });
  srv.on('error', (err) => log('local-control: ' + (err && err.code === 'EADDRINUSE' ? `port ${port} busy, local control off` : (err && err.message))));
  srv.listen(port, '127.0.0.1');
  return srv;
}

module.exports = { LOCAL_CONTROL_PORT, ALLOWED, checkLocalRequest, createLocalControlServer };
