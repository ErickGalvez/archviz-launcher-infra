#!/usr/bin/env node
'use strict';
// Tests for the local control port (local-control.js) and its CLI (launcherctl.js).
//   node local-control.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { checkLocalRequest, createLocalControlServer, ALLOWED } = require('./local-control');
const { CMDS, call } = require('./launcherctl');

const results = [];
const test = async (name, fn) => { try { await fn(); results.push(true); console.log('  ok   ' + name); } catch (e) { results.push(false); console.log('  FAIL ' + name + '\n       ' + String(e.message || e)); } };
const base = (o = {}) => ({ method: 'GET', url: '/api/status', remoteAddress: '127.0.0.1', port: 3010, headers: { host: '127.0.0.1:3010' }, ...o });

function request(port, { method = 'GET', path: p = '/api/status', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end();
  });
}

(async () => {
  await test('loopback + allowed route passes', () => assert.strictEqual(checkLocalRequest(base()), null));
  await test('IPv6 loopback and localhost Host pass', () => assert.strictEqual(checkLocalRequest(base({ remoteAddress: '::1', headers: { host: 'localhost:3010' } })), null));
  await test('a non-loopback address is refused', () => assert.deepStrictEqual(checkLocalRequest(base({ remoteAddress: '192.168.1.20' })), [403, 'not_loopback']));
  await test('anything from a browser page (Origin) is refused', () => assert.deepStrictEqual(checkLocalRequest(base({ headers: { host: '127.0.0.1:3010', origin: 'https://evil.example' } })), [403, 'browser_origin']));
  await test('even a null Origin is refused', () => assert.deepStrictEqual(checkLocalRequest(base({ headers: { host: '127.0.0.1:3010', origin: 'null' } })), [403, 'browser_origin']));
  await test('DNS rebinding (wrong Host) is refused', () => assert.deepStrictEqual(checkLocalRequest(base({ headers: { host: 'evil.example:3010' } })), [403, 'bad_host']));
  await test('Cloudflare-proxied requests are refused', () => {
    assert.deepStrictEqual(checkLocalRequest(base({ headers: { host: '127.0.0.1:3010', 'CF-Connecting-IP': '1.2.3.4' } })), [403, 'proxied']);
    assert.deepStrictEqual(checkLocalRequest(base({ headers: { host: '127.0.0.1:3010', 'x-forwarded-for': '1.2.3.4' } })), [403, 'proxied']);
  });
  await test('routes outside the allowlist are refused', () => {
    for (const [m, p] of [['POST', '/api/set-url'], ['POST', '/api/session-mode/set'], ['POST', '/api/pass/revoke-all'], ['POST', '/api/force-reset'], ['GET', '/api/update/app']]) {
      assert.deepStrictEqual(checkLocalRequest(base({ method: m, url: p })), [404, 'not_allowed'], p);
    }
  });
  await test('the right method is required', () => assert.deepStrictEqual(checkLocalRequest(base({ method: 'GET', url: '/api/launch-ps' })), [404, 'not_allowed']));
  await test('query strings are allowed on allowed routes', () => assert.strictEqual(checkLocalRequest(base({ url: '/api/logs?session=current' })), null));

  // a real listener on a test port
  const port = 33000 + Math.floor(Math.random() * 2000);
  const seen = [];
  const srv = createLocalControlServer((req, res) => { seen.push({ url: req.url, local: req.localControl }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }, { port });
  await new Promise((r) => srv.on('listening', r));
  await test('an accepted request is forwarded with localControl set', async () => {
    const r = await request(port, { path: '/api/status' });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(seen.pop(), { url: '/api/status', local: true });
  });
  await test('a refused request never reaches the handler', async () => {
    const before = seen.length;
    const r = await request(port, { method: 'POST', path: '/api/launch-ps', headers: { origin: 'https://g-741studio.com' } });
    assert.strictEqual(r.status, 403); assert.strictEqual(seen.length, before);
  });
  await test('the listener is bound to 127.0.0.1 only', () => assert.strictEqual(srv.address().address, '127.0.0.1'));
  await test('launcherctl sends no Origin and a loopback Host, so it is accepted', async () => {
    const r = await call('GET', '/api/status', port);
    assert.strictEqual(r.status, 200);
  });
  srv.close();

  await test('every launcherctl command maps to an allowed route', () => {
    for (const [m, p] of Object.values(CMDS)) assert.ok(ALLOWED.some(([am, ap]) => am === m && ap === p), m + ' ' + p);
  });
  await test('launcher-server.js wires the port and honours the flag in isAdmin', () => {
    const src = fs.readFileSync(path.join(__dirname, 'launcher-server.js'), 'utf8');
    assert.ok(/if \(req\.localControl === true\) return true;/.test(src));
    assert.ok(/createLocalControlServer\(\(req, res\) => server\.emit\('request', req, res\)/.test(src));
  });
  await test('the tunnel config in the repo does not route the local port', () => {
    for (const f of ['config.yml', 'cloudflared-config.yml']) {
      const p = path.join(__dirname, f);
      if (fs.existsSync(p)) assert.ok(!/:3010\b/.test(fs.readFileSync(p, 'utf8')), f);
    }
  });

  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
