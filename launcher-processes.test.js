#!/usr/bin/env node
'use strict';
// Every process launcher-server.js starts opens no console window of its own (windowsHide: true). The G741 app starts the launcher detached,
// so it keeps running while the app updates; a detached process has no console, and any exec/spawn without windowsHide would flash a window
// on the host. Static: it reads the source and starts nothing.
//   node launcher-processes.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, 'launcher-server.js'), 'utf8').replace(/\r\n/g, '\n');   // a Windows checkout has CRLF
// The sandboxes that run copies of the launcher (the weekly job's devconsole/node-tests.js, the G741 app's tools/try-update.js) replace
// exactly this line with a stub and refuse to run when it is missing. It must stay as it is.
const CP_LINE = "const { spawn, exec } = require('child_process');";

// The arguments of a call, from its opening parenthesis: the top-level pieces between commas, skipping strings, template literals and
// comments, so a callback's body (which may hold another call) is one argument of its own.
function callArgs(src, open) {
  const args = []; let depth = 0, i = open, start = open + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
    if (c === "'" || c === '"') { i++; while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; } i++; continue; }
    if (c === '`') { i++; while (i < src.length && src[i] !== '`') { if (src[i] === '\\') i++; i++; } i++; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (--depth === 0) { args.push(src.slice(start, i).trim()); return args; } }
    else if (c === ',' && depth === 1) { args.push(src.slice(start, i).trim()); start = i + 1; }
    i++;
  }
  return args;
}
// Where the options object goes: exec(cmd, options, cb), execSync(cmd, options); spawn(cmd, args, options), execFile(file, args, options, cb).
const OPTIONS_AT = { exec: 1, execSync: 1, spawn: 2, spawnSync: 2, execFile: 2, fork: 2 };

// What is wrong with a version of launcher-server.js: [] when every exec/spawn hides its window.
function problems(src) {
  const bad = [];
  if (!src.includes(CP_LINE)) bad.push('the child_process line the sandboxes patch changed');
  if ((src.match(/require\(['"]child_process['"]\)/g) || []).length !== 1) bad.push('child_process is loaded more than once');
  if (!/\nconst HIDDEN = \{ windowsHide: true \};\n/.test(src)) bad.push('HIDDEN is not { windowsHide: true }');
  const code = src.replace(/^\s*\/\/.*$/gm, (m) => ' '.repeat(m.length));                // comment lines keep their length, so offsets still match
  const calls = [];
  // spawn(...) and exec(...) as names (not a regex's .exec), or called straight off require('child_process')
  const NAMES = 'exec|spawn|execFile|execSync|spawnSync|fork';
  for (const m of code.matchAll(new RegExp('(?<![\\w$.])(' + NAMES + ')\\s*\\(|require\\([\'"]child_process[\'"]\\)\\s*\\.\\s*(' + NAMES + ')\\s*\\(', 'g'))) {
    const name = m[1] || m[2], args = callArgs(code, m.index + m[0].length - 1), opts = args[OPTIONS_AT[name]] || '';
    calls.push(args);
    if (!/^\{[\s\S]*(\.\.\.HIDDEN\b|windowsHide:\s*true\b)[\s\S]*\}$/.test(opts)) bad.push(name + '(' + String(args[0]).slice(0, 50) + ', ...) has no windowsHide in its options');
  }
  if (calls.length < 10) bad.push('found only ' + calls.length + ' process calls: the scan is broken');
  return { bad, calls: calls.length };
}

const results = [];
const test = (name, fn) => { try { fn(); results.push([true, name]); console.log('  ok   ' + name); } catch (e) { results.push([false, name]); console.log('  FAIL ' + name + '\n       ' + String(e.message || e).split('\n').slice(0, 4).join('\n       ')); } };

console.log('launcher-server.js process calls');
test('every exec and spawn opens no console window (windowsHide: true)', () => {
  const r = problems(SRC);
  assert.deepEqual(r.bad, []);
  console.log('       (' + r.calls + ' calls)');
});
test('launcher-server.js still parses (compiled, never run)', () => {
  new (require('vm').Script)('(function (exports, require, module, __filename, __dirname) {' + SRC + '\n})', { filename: 'launcher-server.js' });
});
test('the line the sandboxes replace with a stub is unchanged, and child_process is loaded once', () => {
  assert.ok(SRC.includes(CP_LINE));
  assert.equal((SRC.match(/require\(['"]child_process['"]\)/g) || []).length, 1);
});
// The check above must be able to fail: each of these broken copies has to be caught.
test('the check catches a call that forgets windowsHide, a HIDDEN that does not hide, and a changed sandbox line', () => {
  const broken = {
    'one exec forgets it': SRC.replace("exec('netstat -ano', { timeout: EXEC_TIMEOUT_MS, ...HIDDEN }", "exec('netstat -ano', { timeout: EXEC_TIMEOUT_MS }"),
    'a bat spawn forgets it': SRC.replace("stdio: 'ignore',\n    ...HIDDEN,\n  });", "stdio: 'ignore',\n  });"),
    'the git pull forgets it': SRC.replace("exec('git pull', { cwd: BAT_DIR, timeout: EXEC_TIMEOUT_MS, ...HIDDEN }", "exec('git pull', { cwd: BAT_DIR, timeout: EXEC_TIMEOUT_MS }"),
    'HIDDEN shows the window': SRC.replace('const HIDDEN = { windowsHide: true };', 'const HIDDEN = { windowsHide: false };'),
    'a new execSync without it': SRC.replace('function killByImageName(name) {', "function killByImageName(name) {\n  require('child_process').execSync('ver');"),
    'the sandbox line changed': SRC.replace(CP_LINE, "const cp = require('child_process'); const { spawn, exec } = cp;"),
  };
  for (const [name, src] of Object.entries(broken)) {
    assert.notEqual(src, SRC, name + ': the mutation did not apply (update this test)');
    assert.ok(problems(src).bad.length > 0, name + ': not caught');
  }
});

const failed = results.filter((r) => !r[0]).length;
console.log('\n' + (failed ? failed + ' FAILED' : 'all ' + results.length + ' passed'));
process.exit(failed ? 1 : 0);
