#!/usr/bin/env node
'use strict';
// Drive the launcher from this PC through its local control port (local-control.js). No key needed or read.
//   node launcherctl.js status | launch | stop | tunnel | tunnel-stop | stop-all | logs [query] | update-status | update
const http = require('http');
const { LOCAL_CONTROL_PORT } = require('./local-control');

const CMDS = {
  status: ['GET', '/api/status'],
  launch: ['POST', '/api/launch-ps'],
  stop: ['POST', '/api/stop-ps'],
  tunnel: ['POST', '/api/launch-cf'],
  'tunnel-stop': ['POST', '/api/stop-cf'],
  'stop-all': ['POST', '/api/stop-all'],
  logs: ['GET', '/api/logs'],
  'update-status': ['GET', '/api/update/status'],
  update: ['POST', '/api/update/apply'],
};

function call(method, path, port = LOCAL_CONTROL_PORT) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json', 'Content-Length': method === 'POST' ? 2 : 0 } }, (res) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    if (method === 'POST') req.write('{}');
    req.end();
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!CMDS[cmd]) {
    console.log('usage: node launcherctl.js ' + Object.keys(CMDS).join(' | '));
    process.exit(cmd ? 2 : 0);
  }
  let [method, path] = CMDS[cmd];
  if (cmd === 'logs' && rest.length) path += '?' + rest.join('&');
  try {
    const r = await call(method, path);
    let out = r.body;
    try { out = JSON.stringify(JSON.parse(r.body), null, 2); } catch (e) {}
    console.log(out);
    process.exit(r.status >= 200 && r.status < 300 ? 0 : 1);
  } catch (e) {
    console.error('launcher not reachable on 127.0.0.1:' + LOCAL_CONTROL_PORT + ' (' + e.message + ')');
    process.exit(1);
  }
}

if (require.main === module) main();
module.exports = { CMDS, call };
