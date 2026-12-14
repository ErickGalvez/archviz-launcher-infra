#!/usr/bin/env node
'use strict';
// Tests for host-config.js (which UE5 build image the launcher stops and watches).
//   node host-config.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseHostConfig, DEFAULTS } = require('./host-config');

const results = [];
const test = (name, fn) => { try { fn(); results.push(true); console.log('  ok   ' + name); } catch (e) { results.push(false); console.log('  FAIL ' + name + '\n       ' + String(e.message || e)); } };

test('the image name comes from UE5_EXE', () => {
  const c = parseHostConfig('HOST_NAME=Rig\nUE5_EXE=Y:\\Builds\\CasaWabi\\Windows\\ArchViz_Demo_5_1.exe\n');
  assert.strictEqual(c.UE5_IMAGE, 'ArchViz_Demo_5_1.exe');
  assert.strictEqual(c.UE5_EXE, 'Y:\\Builds\\CasaWabi\\Windows\\ArchViz_Demo_5_1.exe');
});
test('HOST_NAME is read', () => assert.strictEqual(parseHostConfig('HOST_NAME=PC-1 · GPU Rig').HOST_NAME, 'PC-1 · GPU Rig'));
test('CRLF line endings work', () => assert.strictEqual(parseHostConfig('UE5_EXE=C:\\a\\B.exe\r\nHOST_NAME=X\r\n').UE5_IMAGE, 'B.exe'));
test('forward slashes work', () => assert.strictEqual(parseHostConfig('UE5_EXE=Y:/x/y/Game.exe').UE5_IMAGE, 'Game.exe'));
test('comments are ignored', () => assert.strictEqual(parseHostConfig('; UE5_EXE=Y:\\old\\Old.exe\nUE5_EXE=Y:\\new\\New.exe').UE5_IMAGE, 'New.exe'));
test('missing file or key keeps the old build name', () => {
  assert.strictEqual(parseHostConfig('').UE5_IMAGE, DEFAULTS.UE5_IMAGE);
  assert.strictEqual(parseHostConfig(null).HOST_NAME, DEFAULTS.HOST_NAME);
});
test('a value taskkill cannot take falls back to the default', () => {
  assert.strictEqual(parseHostConfig('UE5_EXE=Y:\\x\\evil" & del.exe').UE5_IMAGE, DEFAULTS.UE5_IMAGE);
  assert.strictEqual(parseHostConfig('UE5_EXE=Y:\\x\\NotAnExe.bat').UE5_IMAGE, DEFAULTS.UE5_IMAGE);
});
test('the repo host.config names a build the launcher can watch', () => {
  const c = parseHostConfig(fs.readFileSync(path.join(__dirname, 'host.config'), 'utf8'));
  assert.ok(c.UE5_EXE, 'UE5_EXE set');
  assert.ok(c.UE5_EXE.toLowerCase().endsWith(c.UE5_IMAGE.toLowerCase()), 'image matches the exe path');
});
test('launcher-server.js no longer hard-codes the build image', () => {
  const src = fs.readFileSync(path.join(__dirname, 'launcher-server.js'), 'utf8');
  assert.ok(!/'ArchVizProject3\.exe'/.test(src), 'no literal ArchVizProject3.exe left');
  assert.ok(/killByImageName\(UE5_IMAGE\)/.test(src) && /isProcessRunning\(UE5_IMAGE\)/.test(src));
});

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
