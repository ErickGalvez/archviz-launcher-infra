// ============================================================
//  ArchViz Stream Launcher — Local Server
//  Run: node launcher-server.js
//  Open: http://localhost:3000
// ============================================================

const http = require('http');
const crypto = require('crypto');
const { spawn, exec } = require('child_process');
const fs = require('fs');
const path = require('path');

// ── CONFIG ───────────────────────────────────────────────────
const PORT = 3000;
const WILBUR_HTTP_PORT = 80;
const WILBUR_STREAMER_PORT = 8888;

// Paths to your bat files — edit if needed
const BAT_DIR = __dirname;
const PS_BAT  = path.join(BAT_DIR, 'launch_pixelstream.bat');
const CF_BAT  = path.join(BAT_DIR, 'expose_cloudflare_tunnel.bat');

// Machine-specific settings (host.config, shared with launch_pixelstream.bat
// and start_wilbur.bat) — one file to edit if this ever runs on a different
// machine. HOST_NAME is shown via /api/status; UE5_EXE's file name is the
// process the launcher stops, waits for and watches (host-config.js), so
// swapping the streamed build is a host.config edit, not a code change.
const HOST_CONFIG_FILE = path.join(BAT_DIR, 'host.config');
const { parseHostConfig } = require('./host-config');
const StreamProbe = require('./stream-probe');
// How long a cold UE5 start may take to answer its first viewer (seen: ~60 s for Casa Wabi off a cold disk cache).
const STREAM_READY_MAX_MS = 240 * 1000;
const HOST_CFG = parseHostConfig(fs.existsSync(HOST_CONFIG_FILE) ? fs.readFileSync(HOST_CONFIG_FILE, 'utf8') : '');
const HOST_NAME = HOST_CFG.HOST_NAME;
const UE5_IMAGE = HOST_CFG.UE5_IMAGE;

// ── ADMIN AUTH ───────────────────────────────────────────────
// This server is reachable from the public internet via the
// api.g-741studio.com Cloudflare tunnel (see config.yml). /api/launch-ps
// and /api/status are meant to be public — the landing page calls them
// directly so visitors can self-serve a demo session. Everything else
// (stop/kill controls, tunnel management) is only ever meant to be used
// from launcher-client.html running locally, so those routes require
// this key. Generated once and persisted so it survives restarts.
const KEY_FILE = path.join(BAT_DIR, 'admin.key');
let ADMIN_KEY;
if (fs.existsSync(KEY_FILE)) {
  ADMIN_KEY = fs.readFileSync(KEY_FILE, 'utf8').trim();
} else {
  ADMIN_KEY = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(KEY_FILE, ADMIN_KEY);
}

function isAdmin(req, url) {
  // Requests that came in through the local control port (local-control.js) already passed its loopback, no-browser
  // and route allowlist checks there; the flag is set on the request object, so nothing from outside can claim it.
  if (req.localControl === true) return true;
  const headerKey = req.headers['x-admin-key'];
  const queryKey = url.searchParams.get('key');
  return headerKey === ADMIN_KEY || queryKey === ADMIN_KEY;
}

// A captured frame from a live session - shown as the main site's "Enter
// the experience" thumbnail and as the stream player's poster image
// until the video actually starts. Admin-gated on upload: the stream
// page's screenshot button only POSTs here when ?admin=<ADMIN_KEY> is in
// its own URL (see avScreenshot in archviz-ui.js), so a random guest's
// screenshot click never overwrites what visitors see before they join.
const BANNER_FILE = path.join(BAT_DIR, 'banner.png');

// Job history of the automated tests (devconsole/smoke-test.js --record, run
// weekly by Task Scheduler): one JSON run per line. The launcher only READS
// it - the job writes it directly, so a run is recorded even when the
// launcher happens to be down, which is exactly when you want to know.
const AUTOTEST_RUNS_FILE = path.join(BAT_DIR, 'autotest-runs.jsonl');

// Separate, narrower-scoped key for QA dashboard writes (add/edit test
// cases). Deliberately NOT the same as ADMIN_KEY: the QA dashboard is a
// static page on a different origin (g-741studio.com, not
// api.g-741studio.com) that has to embed this key in browser JS somehow to
// call these endpoints - if it ever leaked, it should only ever grant
// "edit test case text", never "stop the stream" / "kill processes" /
// anything ADMIN_KEY can do. Same generate-once-and-persist pattern.
const QA_KEY_FILE = path.join(BAT_DIR, 'qa.key');
let QA_KEY;
if (fs.existsSync(QA_KEY_FILE)) {
  QA_KEY = fs.readFileSync(QA_KEY_FILE, 'utf8').trim();
} else {
  QA_KEY = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(QA_KEY_FILE, QA_KEY);
}
// Passes from the G741 app (passes.js): a website page on PC-1 sends one where it used to send the QA or Dev Console key, and each pass opens only
// its own scope. Loaded like the updater: without passes.js only the real keys work.
let passes = null;
try { passes = require('./passes.js').createPasses({ file: path.join(BAT_DIR, 'passes.json') }); } catch (e) { console.error('Passes not loaded: ' + e.message); }

function isQaAuthed(req) {
  if (passes && passes.valid(req.headers['x-qa-key'], 'qa')) return true;                  // a QA pass from the G741 app
  return req.headers['x-qa-key'] === QA_KEY;
}

// ── STATE ────────────────────────────────────────────────────
let psProcess  = null;
let cfProcess  = null;
let tunnelURL  = '';
let psLog      = [];
let cfLog      = [];
let clients    = []; // SSE clients
let lastPSStatus = 'stopped';
let lastCFStatus = 'stopped';

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  clients = clients.filter(c => {
    try { c.write(msg); return true; }
    catch(e) { return false; }
  });
}

// ── LOGS — Wilbur's, cloudflared's, this launcher's and the node agents' lines in one place (logs.js): the G741 app's Logs tab (GET /api/logs,
// admin key) and the QA console's "Get logs" (GET /api/qa/logs, QA key). Read-only; if it fails to load, the launcher carries on without it.
let logs = null;
try { logs = require('./logs.js').createLogs({ dir: BAT_DIR, hub: () => (bridgeRoutes ? bridgeRoutes.hub : null) }); }
catch (e) { console.error('Logs not loaded: ' + e.message); }

function addLog(source, msg, type='info') {
  const entry = { ts: new Date().toLocaleTimeString('en-GB'), msg, type, source };
  if (source === 'ps') psLog.push(entry);
  else cfLog.push(entry);
  broadcast('log', entry);
  console.log(`[${source.toUpperCase()}] ${msg}`);
  if (logs) { try { logs.backend(source, msg, type); } catch (e) { /* the log store must never break a log line */ } }
}

// ── PROCESS CONTROL — precise, verified kills instead of fragile heuristics ──
// The old approach killed Wilbur with `taskkill /IM node.exe /FI "MEMUSAGE gt
// 50000"` — a guess that silently does nothing if Wilbur happens to be under
// 50MB, leaving it bound to port 80 forever and blocking every future launch.
// This instead finds whatever's actually LISTENING on our known ports and
// kills that PID directly — works regardless of memory usage, and can never
// accidentally hit launcher-server.js's own process (port 3000) or an
// unrelated node process elsewhere on the machine.

// Observed directly during testing: a heavily-churned process/handle table
// (many repeated launch/kill cycles in a short span) can leave netstat/
// taskkill/tasklist hanging indefinitely rather than erroring. Without a
// timeout, that hangs the returned Promise forever — which hangs whatever
// admin API call was waiting on it, silently, since the rest of the server
// stays responsive (other requests aren't blocked, just that one).
const EXEC_TIMEOUT_MS = 8000;

function killByImageName(name) {
  return new Promise(resolve => {
    exec(`taskkill /F /IM ${name}`, { timeout: EXEC_TIMEOUT_MS }, err => resolve(!err)); // resolves true if something was actually found and killed
  });
}

function isProcessRunning(name) {
  return new Promise(resolve => {
    exec(`tasklist /FI "IMAGENAME eq ${name}" /NH`, { timeout: EXEC_TIMEOUT_MS }, (err, stdout) => {
      resolve(!err && !!stdout && stdout.toLowerCase().includes(name.toLowerCase()));
    });
  });
}

// killByPort only kills whatever's actually LISTENING (the inner
// `node ./dist/index.js`) - it never touches the wrapping
// `cmd /k start_wilbur.bat` shell that launched it (started as
// `start "PS Signalling Server" cmd /k ...` in launch_pixelstream.bat), so
// that window sits there orphaned once its child is gone. Over a day of
// real visitors this piles up into a handful of half-dead terminal windows
// that someone has to notice and close by hand.
//
// Window title looked like the obvious way to find it, but proved
// unreliable by direct testing: cmd.exe's title tracks whatever's
// currently in the foreground, so it drifts from "PS Signalling Server" to
// the literal npm command line the moment npm takes over, and reverts to a
// generic "C:\Windows\system32\cmd.exe" once npm exits/crashes - a title
// far too broad to ever safely taskkill. A process's own command line,
// unlike its window title, never changes after launch - matching on
// "start_wilbur.bat" there reliably finds this exact wrapper shell (and
// only this shell) regardless of what it's doing or showing right now.
function killWilburWrapperShells() {
  return new Promise(resolve => {
    // wmic is gone on current Windows 11 builds (it failed silently here, so every launch left a terminal behind);
    // ask PowerShell/CIM instead. Name filter = only the cmd.exe wrapper, never this PowerShell query itself.
    const ps = "Get-CimInstance Win32_Process -Filter \\\"Name='cmd.exe'\\\" | Where-Object { $_.CommandLine -like '*start_wilbur.bat*' -and $_.CommandLine -notlike '*Get-CimInstance*' } | ForEach-Object { $_.ProcessId }";
    exec(`powershell -NoProfile -NonInteractive -Command "${ps}"`, { timeout: EXEC_TIMEOUT_MS }, (err, stdout) => {
      if (err || !stdout) return resolve(false);
      const pids = stdout.split(/\s+/).map(s => s.trim()).filter(s => /^\d+$/.test(s));
      if (pids.length === 0) return resolve(false);
      Promise.all(pids.map(pid => new Promise(res => exec(`taskkill /F /T /PID ${pid}`, { timeout: EXEC_TIMEOUT_MS }, () => res()))))
        .then(() => resolve(true));
    });
  });
}

function killByPort(port) {
  return new Promise(resolve => {
    exec('netstat -ano', { timeout: EXEC_TIMEOUT_MS }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const pids = new Set();
      stdout.split('\n').forEach(line => {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4 || !/^TCP$/i.test(parts[0])) return;
        const localAddr = parts[1] || '';
        const state = parts[parts.length - 2];
        const pid = parts[parts.length - 1];
        const localPort = localAddr.substring(localAddr.lastIndexOf(':') + 1);
        if (localPort === String(port) && /LISTENING/i.test(state) && pid && pid !== '0') pids.add(pid);
      });
      if (pids.size === 0) return resolve([]);
      Promise.all([...pids].map(pid => new Promise(res => exec(`taskkill /F /PID ${pid}`, { timeout: EXEC_TIMEOUT_MS }, () => res(pid)))))
        .then(resolve);
    });
  });
}

// Full teardown of the UE5 + Wilbur pair. Used both by the Stop button and,
// pre-emptively, by launchPS() itself — so a stale process from a crash, a
// manually-closed terminal, or a previous launcher-server.js restart can
// never block a fresh launch. Launch and Stop are idempotent either way.
async function killPSProcesses() {
  const foundUE5 = await killByImageName(UE5_IMAGE);
  const foundWrapper = await killWilburWrapperShells();
  const foundHttp = await killByPort(WILBUR_HTTP_PORT);
  const foundStreamer = await killByPort(WILBUR_STREAMER_PORT);
  if (psProcess) { try { psProcess.kill(); } catch (e) {} }
  psProcess = null;
  const foundAnything = foundUE5 || foundWrapper || foundHttp.length > 0 || foundStreamer.length > 0;
  if (foundAnything) {
    // A large loaded UE5 process can take several seconds to actually exit
    // even after taskkill reports success (observed ~3s for a 2GB+ process)
    // — poll for real death instead of guessing a fixed delay, so a
    // subsequent launch never races a still-dying process for port 80.
    for (let i = 0; i < 10; i++) {
      if (!(await isProcessRunning(UE5_IMAGE))) break;
      await new Promise(r => setTimeout(r, 500));
    }
  }
  return foundAnything;
}

async function killCFProcesses() {
  const found = await killByImageName('cloudflared.exe');
  if (cfProcess) { try { cfProcess.kill(); } catch (e) {} }
  cfProcess = null;
  if (found) await new Promise(r => setTimeout(r, 400));
  return found;
}

// ── TURN CREDENTIALS ─────────────────────────────────────────
// This used to be fetched INSIDE launch_pixelstream.bat, which needed to
// wait for the result before starting Wilbur. Proven by direct testing: cmd
// batch scripts spawned with detached:true/stdio:'ignore' (exactly what this
// server uses below) cannot reliably wait at all — `timeout`, `ping`-as-delay,
// and a manual polling loop all returned instantly with zero elapsed time in
// that exact context, for reasons not worth chasing into the Windows console
// subsystem further. Node's own exec() has no such problem (proven throughout
// this file already), so the fetch now happens here, and the *already
// resolved* credentials are handed to the batch file as environment
// variables it just reads — no waiting logic needed on the batch side at all.
const TURN_CREDS_PS1 = path.join(BAT_DIR, 'get_cf_turn_creds.ps1');
const TURN_FETCH_TIMEOUT_MS = 15000;

function fetchTurnCredentials() {
  return new Promise(resolve => {
    if (!fs.existsSync(TURN_CREDS_PS1)) return resolve(null);
    exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${TURN_CREDS_PS1}"`, { timeout: TURN_FETCH_TIMEOUT_MS }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const creds = {};
      stdout.split('\n').forEach(line => {
        const m = line.trim().match(/^(TURN_SERVER|TURN_USER|TURN_PASS)=(.+)$/);
        if (m) creds[m[1]] = m[2].trim();
      });
      resolve(creds.TURN_SERVER ? creds : null);
    });
  });
}

// ── PROCESS LAUNCHERS ────────────────────────────────────────

// Observed directly: overlapping Launch calls (a double-click, or two people/
// tabs hitting Launch within a few seconds of each other) each ran their own
// full cleanup+relaunch cycle on top of one already in flight — one launch's
// Wilbur would still be mid-startup when the next one's cleanup killed it,
// producing exactly the port-conflict/EADDRINUSE crashes and duplicate
// DefaultStreamer/DefaultStreamer1 sessions seen in testing. This lock makes
// a second Launch call while one is already running a clean no-op instead.
let psLaunchInProgress = false;

async function launchPS() {
  if (psLaunchInProgress) {
    addLog('ps', 'Launch already in progress — ignoring duplicate request.', 'info');
    return { ok: false, error: 'A launch is already in progress' };
  }
  psLaunchInProgress = true;
  // Safety valve — never let this lock stick forever if something downstream
  // hangs; force-reset also clears it immediately regardless of this timer.
  const unlockSafety = setTimeout(() => { psLaunchInProgress = false; }, STREAM_READY_MAX_MS + 60000);

  if (!fs.existsSync(PS_BAT)) {
    clearTimeout(unlockSafety);
    psLaunchInProgress = false;
    return { ok: false, error: 'launch_pixelstream.bat not found at: ' + PS_BAT };
  }

  // A new stream session for the Logs tab's "current session" filter (logs.js): it starts here and ends when the stream is stopped.
  if (logs) { try { logs.sessionStart('Stream session · ' + (currentTurn && currentTurn.name ? String(currentTurn.name).slice(0, 30) : 'launched from the panel')); } catch (e) { /* never block a launch */ } }

  // A local AI model on this PC shares the GPU with UE5. Ask the bridge to unload it BEFORE the stream starts, so the
  // product never competes with it for VRAM. Bounded (8 s) and non-fatal: it can delay a launch by seconds, never block it.
  if (bridgeRoutes && bridgeRoutes.beforeRender) {
    try {
      const pre = await bridgeRoutes.beforeRender();
      if (pre && pre.waitedMs > 500) addLog('bridge', `Unloaded the local model before the stream (${pre.waitedMs} ms)${pre.unloaded ? '' : ' - still unloading, continuing'}.`, 'info');
    } catch (e) { addLog('bridge', 'Pre-render check failed (launching anyway): ' + e.message, 'warn'); }
  }

  const clearedStale = await killPSProcesses();
  if (clearedStale) addLog('ps', 'Cleared a lingering previous session before relaunching.', 'info');

  addLog('ps', 'Fetching fresh Cloudflare TURN credentials…', 'info');
  const turnCreds = await fetchTurnCredentials();
  const spawnEnv = { ...process.env };
  if (turnCreds) {
    Object.assign(spawnEnv, turnCreds);
    addLog('ps', `Using Cloudflare TURN: ${turnCreds.TURN_SERVER}`, 'ok');
  } else {
    // Explicitly blank rather than leaving unset, so a stale value from an
    // earlier run can never leak through — launch_pixelstream.bat's own
    // fallback (the VPS default in common.bat) kicks in on an empty value.
    spawnEnv.TURN_SERVER = '';
    spawnEnv.TURN_USER = '';
    spawnEnv.TURN_PASS = '';
    addLog('ps', 'Could not fetch Cloudflare TURN credentials — falling back to the VPS default.', 'info');
  }

  addLog('ps', 'Starting launch_pixelstream.bat…', 'info');
  broadcast('ps-status', { status: 'starting' });

  // Wilbur intermittently never comes up at all with zero error output —
  // observed directly, root cause not pinned down despite extensive testing
  // (suspected Windows-level flakiness in the `start "Title" cmd /k "path"`
  // invocation under repeated/rapid cycling, not something fixable from here
  // with confidence). Rather than leave a session stuck on a silent failure,
  // this retries once automatically if Wilbur doesn't answer within 20s.
  const WILBUR_TIMEOUT_MS = 20000;
  let attempt = 1;

  function startAttempt() {
    // Launch bat in a new visible terminal window — fire and forget
    // We poll Wilbur's port to detect when stream is live
    // `detached` (Windows: CREATE_NEW_PROCESS_GROUP) was suspected as a
    // contributor to Wilbur intermittently failing to start at all under
    // this spawn (never reproduced when launched by hand) — .unref() alone
    // already covers "don't let this block Node from exiting", so detached
    // was dropped as a cheap, low-risk thing to try. Not proven to fully
    // fix it; the auto-retry above remains the real safety net.
    const batProcess = spawn('cmd.exe', ['/k', PS_BAT], {
      cwd: BAT_DIR,
      env: spawnEnv,
      shell: false,
      stdio: 'ignore',
    });
    batProcess.unref();
    psProcess = batProcess;

    lastPSStatus = 'starting';
    broadcast('ps-status', { status: 'starting' });
    if (attempt > 1) addLog('ps', `Retry attempt ${attempt}: starting launch_pixelstream.bat…`, 'info');
    else addLog('ps', 'launch_pixelstream.bat started in terminal window.', 'info');
    addLog('ps', 'Polling for Wilbur on port 80…', 'info');

    // Poll port 80 to detect when Wilbur is live
    let psPolling = true;
    const net = require('net');

    const wilburTimeout = setTimeout(async () => {
      if (!psPolling) return;
      psPolling = false;
      clearInterval(pollPS);
      if (attempt === 1) {
        addLog('ps', `Wilbur did not come up within ${WILBUR_TIMEOUT_MS / 1000}s — retrying once automatically.`, 'err');
        await killPSProcesses();
        attempt = 2;
        startAttempt();
      } else {
        addLog('ps', 'Wilbur still did not come up after a retry — giving up. Check the "PS Signalling Server" window manually.', 'err');
        lastPSStatus = 'stopped';
        broadcast('ps-status', { status: 'stopped' });
        clearTimeout(unlockSafety);
        psLaunchInProgress = false;
      }
    }, WILBUR_TIMEOUT_MS);

    const pollPS = setInterval(() => {
    if (!psPolling) { clearInterval(pollPS); return; }
    const sock = net.createConnection({ port: 80, host: '127.0.0.1' });
    sock.setTimeout(1000);
    sock.on('connect', () => {
      sock.destroy();
      if (!psPolling) return;
      psPolling = false;
      clearInterval(pollPS);
      clearTimeout(wilburTimeout);
      lastPSStatus = 'running';
      broadcast('ps-status', { status: 'running' });
      addLog('ps', 'Wilbur signaling server detected on port 80 ✓', 'ok');
      addLog('ps', 'Waiting for UE5 streamer to connect…', 'info');

      // Live = UE5 answers a probe viewer with a WebRTC offer (stream-probe.js). The old check connected to port 8888,
      // which is Wilbur's own listener, so it said "live" before UE5 had even started loading, and the first visitor
      // of every cold launch timed out on a black player.
      const myProcess = psProcess;
      const probeStart = Date.now();
      let lastStage = '';
      StreamProbe.waitUntilReady({
        port: 80,
        totalMs: STREAM_READY_MAX_MS,
        isCancelled: () => psProcess !== myProcess || lastPSStatus !== 'running',
        onAttempt: (n, r) => {
          if (r.stage !== lastStage) {
            lastStage = r.stage;
            if (r.stage === 'offer' && !r.ready) addLog('ps', 'UE5 connected to Wilbur, still loading (no offer yet)…', 'info');
          }
        },
      }).then((res) => {
        if (res.cancelled) return;
        if (res.ready) {
          addLog('ps', `UE5 streamer ready ✓ answered a probe viewer (${Math.round((Date.now() - probeStart) / 1000)} s after Wilbur) — stream is live!`, 'ok');
        } else {
          addLog('ps', `UE5 did not answer a probe viewer within ${STREAM_READY_MAX_MS / 1000}s (last stage: ${res.last && res.last.stage}) — opening the stream anyway.`, 'err');
        }
        lastPSStatus = 'streaming';
        broadcast('ps-status', { status: 'streaming' });
        clearTimeout(unlockSafety);
        psLaunchInProgress = false;
      });
    });
    sock.on('error', () => { try { sock.destroy(); } catch(e){} });
    sock.on('timeout', () => { try { sock.destroy(); } catch(e){} });
    }, 3000);
  }

  startAttempt();
  return { ok: true };
}

let cfLaunchInProgress = false;

async function launchCF() {
  if (cfLaunchInProgress) {
    addLog('cf', 'Tunnel launch already in progress — ignoring duplicate request.', 'info');
    return { ok: false, error: 'A tunnel launch is already in progress' };
  }
  cfLaunchInProgress = true;
  const cfUnlockSafety = setTimeout(() => { cfLaunchInProgress = false; }, 45000);

  if (!fs.existsSync(CF_BAT)) {
    clearTimeout(cfUnlockSafety);
    cfLaunchInProgress = false;
    addLog('cf', 'expose_cloudflare_tunnel.bat not found at: ' + CF_BAT, 'err');
    return { ok: false, error: 'expose_cloudflare_tunnel.bat not found at: ' + CF_BAT };
  }

  const clearedStale = await killCFProcesses();
  if (clearedStale) addLog('cf', 'Cleared a lingering previous tunnel before relaunching.', 'info');

  addLog('cf', 'Starting expose_cloudflare_tunnel.bat…', 'info');
  broadcast('cf-status', { status: 'connecting' });

  // Launch CF bat in a new visible terminal — fire and forget
  const cfBatProcess = spawn('cmd.exe', ['/k', CF_BAT], {
    cwd: BAT_DIR,
    shell: false,
    stdio: 'ignore',
  });
  cfBatProcess.unref();
  cfProcess = cfBatProcess;

  lastCFStatus = 'connecting';
  broadcast('cf-status', { status: 'connecting' });
  addLog('cf', 'expose_cloudflare_tunnel.bat started (named tunnel: arkwiz-api).', 'info');

  // The tunnel now serves FIXED named routes (api.g-741studio.com,
  // stream.g-741studio.com) from config.yml — there's no random URL to
  // detect or paste anymore. We just confirm the tunnel process came up
  // by checking its own local metrics port, then mark it active.
  tunnelURL = 'https://stream.g-741studio.com';
  const net = require('net');
  let cfPolling = true;
  const pollCF = setInterval(() => {
    if (!cfPolling) { clearInterval(pollCF); return; }
    const sock = net.createConnection({ port: 20241, host: '127.0.0.1' }); // cloudflared metrics port
    sock.setTimeout(1000);
    sock.on('connect', () => {
      sock.destroy();
      if (!cfPolling) return;
      cfPolling = false;
      clearInterval(pollCF);
      lastCFStatus = 'active';
      addLog('cf', 'Tunnel connected — api.g-741studio.com / stream.g-741studio.com live.', 'ok');
      broadcast('cf-status', { status: 'active', url: tunnelURL });
      clearTimeout(cfUnlockSafety);
      cfLaunchInProgress = false;
    });
    sock.on('error', () => { try { sock.destroy(); } catch(e){} });
    sock.on('timeout', () => { try { sock.destroy(); } catch(e){} });
  }, 2000);

  setTimeout(() => {
    if (cfPolling) {
      cfPolling = false;
      clearInterval(pollCF);
      addLog('cf', 'Could not confirm tunnel connection — check the terminal window.', 'info');
    }
  }, 30000);

  return { ok: true };
}

async function stopPS() {
  psLaunchInProgress = false; // a manual stop always clears this, regardless of the safety timer
  broadcast('ps-status', { status: 'stopping' });
  addLog('ps', 'Stopping stream…', 'info');

  await killPSProcesses();

  lastPSStatus = 'stopped';
  broadcast('ps-status', { status: 'stopped' });
  addLog('ps', 'Stream stopped — UE5 and Wilbur confirmed killed.', 'ok');
  resetRoom();
  endLobbyTurnIfActive();
  return { ok: true };
}

async function stopCF() {
  cfLaunchInProgress = false;
  broadcast('cf-status', { status: 'stopping' });
  addLog('cf', 'Closing tunnel…', 'info');

  await killCFProcesses();
  tunnelURL = '';

  lastCFStatus = 'stopped';
  broadcast('cf-status', { status: 'stopped', url: '' });
  addLog('cf', 'Tunnel closed.', 'ok');
  return { ok: true };
}

// Nuclear option for when something's genuinely stuck — kills everything
// unconditionally and resets all in-memory state (lobby queue, current turn,
// room/control state), independent of whatever the launcher currently thinks
// is running.
async function forceReset() {
  psLaunchInProgress = false;
  cfLaunchInProgress = false;
  addLog('ps', 'Force reset requested — clearing all processes and state.', 'info');
  await Promise.all([killPSProcesses(), killCFProcesses()]);
  lastPSStatus = 'stopped';
  lastCFStatus = 'stopped';
  tunnelURL = '';
  broadcast('ps-status', { status: 'stopped' });
  broadcast('cf-status', { status: 'stopped', url: '' });
  lobbyQueue = [];
  clearTurnTimer();
  currentTurn = null;
  resetRoom();
  addLog('ps', 'Force reset complete — clean slate.', 'ok');
  return { ok: true };
}

// Checks cloudflared's own local metrics port - the same signal launchCF()
// uses to confirm the tunnel came up in the first place - to verify it's
// still alive later on, not just when it started.
function isCFHealthy() {
  return new Promise(resolve => {
    const net = require('net');
    const sock = net.createConnection({ port: 20241, host: '127.0.0.1' });
    sock.setTimeout(1500);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => { try { sock.destroy(); } catch (e) {} resolve(false); });
    sock.on('timeout', () => { try { sock.destroy(); } catch (e) {} resolve(false); });
  });
}

// ── HEALTH CHECK — catch drift between assumed and actual state ──
// Nothing above ever rechecks its own assumptions once a status is set, so a
// UE5 crash or a manually-closed terminal window used to leave the UI lying
// about state indefinitely (showing "streaming" forever with nothing behind
// it). This periodically verifies against the real OS process list and
// self-corrects — the launcher never again reports a truth it hasn't checked.
setInterval(async () => {
  // 'starting' is deliberately excluded too — UE5 genuinely isn't running yet
  // during the TURN fetch + Wilbur boot delay that precedes it (~10-15s), and
  // this fired mid-startup during testing, incorrectly declaring a crash and
  // resetting status back to 'stopped' before UE5 ever got the chance to
  // launch. Only 'running' and 'streaming' mean UE5 is expected to exist.
  if (lastPSStatus !== 'running' && lastPSStatus !== 'streaming') return;
  const stillUp = await isProcessRunning(UE5_IMAGE);
  if (!stillUp) {
    addLog('ps', 'UE5 process is gone but was never stopped through the launcher — correcting status.', 'err');
    lastPSStatus = 'stopped';
    psProcess = null;
    broadcast('ps-status', { status: 'stopped' });
    resetRoom();
    endLobbyTurnIfActive();
    return;
  }

  // UE5 itself is still alive, but if the tunnel exposing it has silently
  // died (its terminal window closed manually, or it crashed on its own),
  // every visitor sees an unreachable "Connection Lost" while the launcher
  // keeps insisting the session is fine - this exact drift is what let the
  // Wilbur RTC connection stay dead indefinitely after a manual close,
  // since nothing here was watching the tunnel's own health at all before.
  // A full reset gives the next visitor a genuinely clean launch instead of
  // inheriting a UE5 instance nothing can reach anymore.
  if (lastCFStatus === 'active' && !(await isCFHealthy())) {
    addLog('cf', 'Tunnel metrics port unreachable but status said active — forcing a full reset.', 'err');
    await forceReset();
  }
}, 8000);

// ── SESSION MODE ─────────────────────────────────────────────
// 'turns'  — today's default: public visitors queue via /api/lobby/*, each
//            gets a confirmed, exclusive 15-minute turn, then the next
//            queued visitor is served. Good for unattended public access.
// 'free'   — no queue, no forced turn timer. Meant for when you (or an
//            agent) are actively driving a session yourself and want it to
//            just stay up — multi-viewer coordination is handled entirely
//            by the room/raise-hand system instead of the lobby.
let sessionMode = 'turns';

function setSessionMode(mode) {
  if (mode !== 'turns' && mode !== 'free') return { ok: false, error: 'mode must be "turns" or "free"' };
  sessionMode = mode;
  addLog('ps', `Session mode set to "${mode}".`, 'ok');
  broadcast('session-mode', { mode });
  return { ok: true, mode };
}

// ── LOBBY QUEUE ──────────────────────────────────────────────
// Only one UE5 instance runs at a time, so once it's busy, new visitors
// queue up and get served back-to-back in fixed 15-minute turns instead
// of just hitting "already running" and giving up. When it's someone's
// turn they get a short window to confirm they're still there before
// we skip to the next person, so an abandoned tab doesn't burn a slot.
const SESSION_DURATION_MS = 15 * 60 * 1000;
const CONFIRM_GRACE_MS = 30 * 1000;
const MAX_QUEUE_LENGTH = 20;
const JOIN_COOLDOWN_MS = 5 * 1000;

let lobbyQueue = [];       // [{id, name, joinedAt, userAgent, device}]
let currentTurn = null;    // {id, name, status: 'confirming'|'active', deadline, userAgent, device}
let turnTimer = null;
const lastJoinByIP = new Map();

// ── UPDATE & RESTART — the admin panel's button (updater.js) ──
// Tells how many changes are ahead of the code this process started with, and pulls + restarts on request. The panel's two routes are on the admin-key
// list further down. The exit is the same self-healing pattern as the Dev Console merge below: listener_service.bat relaunches this process in ~5 s.
function runCmd(cmd, args, { cwd = BAT_DIR, timeout = 20000, env } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false, child;
    const finish = (code) => { if (done) return; done = true; clearTimeout(t); resolve({ code, stdout: out, stderr: err }); };
    try { child = spawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, windowsHide: true }); }   // fixed argument lists only, never anything from a request
    catch (e) { return resolve({ code: -1, stdout: '', stderr: e.message }); }
    const t = setTimeout(() => { try { child.kill(); } catch (e) { /* already gone */ } finish(-2); }, timeout);
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { err += e.message; finish(-1); });
    child.on('close', (code) => finish(code));
  });
}
let Up = null;
try { Up = require('./updater.js'); } catch (e) { console.error('Updater not loaded: ' + e.message); }
const updateBusy = () => (lastPSStatus !== 'stopped' ? 'a client session is running' : currentTurn || lobbyQueue.length ? 'visitors are in the queue or in a turn' : room.participants.size ? 'someone is in the room' : null);
const updater = Up ? Up.createUpdater({
  run: runCmd, dir: BAT_DIR, busy: updateBusy,
  restart: () => { addLog('lobby', 'Admin panel: update applied, restarting the launcher.', 'info'); process.exit(0); },
  log: (m) => addLog('lobby', 'Admin panel: ' + m, 'info'),
  restartDelayMs: 2500,   // room for the Dev Console's "Restart PC 1" to restart PC 1's node agent after the pull and before this process exits (remote-restart.js)
}) : null;
if (updater) updater.start();

// ── SESSION LOG — durable record of who connected, on what, and how the
// launch actually went. Requested after a real iOS visit couldn't be
// diagnosed: the backend already tracked launch success/timing, but never
// captured what device made the request, and never wrote either to
// anything that survived past the in-memory log's last-30-entries window.
// One JSON line per concluded session (not committed to git - runtime data,
// see .gitignore), covering both outcomes that actually matter: the launch
// never came up, or it did and ran to completion.
const SESSION_LOG_FILE = path.join(BAT_DIR, 'session-log.jsonl');
function logSessionEvent(record) {
  try {
    fs.appendFileSync(SESSION_LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
  } catch (e) { /* logging must never be why a session fails */ }
}

// Deliberately simple regex parsing, not a full UA-database library - this
// only needs to answer "what OS/browser was this" for a handful of real
// combinations (iOS/Android/desktop x Safari/Chrome/Firefox/Edge), not every
// device that has ever existed.
function parseUserAgent(ua) {
  ua = ua || '';
  let os = 'Unknown', osVersion = '', deviceType = 'desktop', m;

  if ((m = ua.match(/iPhone OS (\d+)_(\d+)/)) || (m = ua.match(/CPU OS (\d+)_(\d+)/))) {
    os = 'iOS'; osVersion = `${m[1]}.${m[2]}`; deviceType = 'mobile';
  } else if ((m = ua.match(/iPad.*?OS (\d+)_(\d+)/))) {
    os = 'iPadOS'; osVersion = `${m[1]}.${m[2]}`; deviceType = 'tablet';
  } else if ((m = ua.match(/Android (\d+(?:\.\d+)?)/))) {
    os = 'Android'; osVersion = m[1]; deviceType = /Mobile/.test(ua) ? 'mobile' : 'tablet';
  } else if ((m = ua.match(/Windows NT (\d+\.\d+)/))) {
    os = 'Windows'; osVersion = m[1];
  } else if ((m = ua.match(/Mac OS X (\d+[_.]\d+)/))) {
    os = 'macOS'; osVersion = m[1].replace('_', '.');
  } else if (/Linux/.test(ua)) {
    os = 'Linux';
  }

  let browser = 'Unknown', browserVersion = '';
  if ((m = ua.match(/EdgA?\/(\d+)/))) { browser = 'Edge'; browserVersion = m[1]; }
  else if ((m = ua.match(/OPR\/(\d+)/))) { browser = 'Opera'; browserVersion = m[1]; }
  else if ((m = ua.match(/CriOS\/(\d+)/))) { browser = 'Chrome'; browserVersion = m[1]; }
  else if ((m = ua.match(/FxiOS\/(\d+)/))) { browser = 'Firefox'; browserVersion = m[1]; }
  else if ((m = ua.match(/Chrome\/(\d+)/))) { browser = 'Chrome'; browserVersion = m[1]; }
  else if ((m = ua.match(/Firefox\/(\d+)/))) { browser = 'Firefox'; browserVersion = m[1]; }
  else if ((m = ua.match(/Version\/(\d+)[.\d]*.*Safari/))) { browser = 'Safari'; browserVersion = m[1]; }

  return { os, osVersion, deviceType, browser, browserVersion };
}

function genTicketId() {
  return crypto.randomBytes(8).toString('hex');
}

function clearTurnTimer() {
  if (turnTimer) { clearTimeout(turnTimer); turnTimer = null; }
}

function advanceQueue() {
  clearTurnTimer();
  if (lobbyQueue.length === 0) {
    currentTurn = null;
    return;
  }
  const next = lobbyQueue.shift();
  currentTurn = { id: next.id, name: next.name, status: 'confirming', deadline: Date.now() + CONFIRM_GRACE_MS, userAgent: next.userAgent, device: next.device, deviceId: next.deviceId };
  // The confirm-tap grace period exists to protect the NEXT person in line
  // from losing real wait time to someone who bailed right after joining.
  // With nobody behind them, there's no one for a wasted launch to cost -
  // skip straight to launching instead of making a solo visitor tap
  // "confirm" for a queue that, for them, doesn't actually exist.
  if (lobbyQueue.length === 0) {
    startTurn(next.id, next.name);
    return;
  }
  addLog('lobby', `Ticket up for ${next.name || 'a visitor'} — waiting to confirm (30s)`, 'info');
  turnTimer = setTimeout(() => {
    addLog('lobby', `${currentTurn.name || 'Visitor'} didn't confirm in time, skipping`, 'info');
    advanceQueue();
  }, CONFIRM_GRACE_MS);
}

// Called whenever a session ends, whether via the 15-min timer or an
// admin manually stopping it early — either way the slot is free now.
function endLobbyTurnIfActive() {
  if (currentTurn && currentTurn.status === 'active') {
    clearTurnTimer();
    currentTurn = null;
    advanceQueue();
  }
}

function lobbyStatusFor(id) {
  if (currentTurn && currentTurn.id === id) {
    return {
      state: currentTurn.status, // 'confirming' | 'active'
      // deadline isn't set until the stream actually confirms live (see
      // watchLaunchOutcome) — null here means "still launching", not "no
      // time left", so this can't collapse to NaN/0 while a visitor's
      // launch is still in flight.
      msLeft: currentTurn.deadline ? Math.max(0, currentTurn.deadline - Date.now()) : null,
      launching: currentTurn.status === 'active' && !currentTurn.deadline,
      position: 0,
      queueLength: lobbyQueue.length,
      psStatus: lastPSStatus,
    };
  }
  const idx = lobbyQueue.findIndex(t => t.id === id);
  if (idx === -1) return null;
  return {
    state: 'waiting',
    position: idx + 1, // ahead: currentTurn holder + anyone earlier in queue
    queueLength: lobbyQueue.length,
    psStatus: lastPSStatus,
  };
}

function joinLobby(lead, ip, userAgent) {
  const name = (lead.name || '').slice(0, 80);
  const deviceId = (lead.deviceId || '').slice(0, 100);
  if (sessionMode === 'free') {
    return { ok: true, free: true, psStatus: lastPSStatus, message: 'Open session — no queue, connect directly.' };
  }
  // Same device, still holding a ticket (queued, confirming, or already
  // active) - hand back that ticket instead of creating a second one. This
  // is purely about accidental self-duplication (a double-click, two tabs,
  // a refresh-resubmit) putting one visitor in line behind themselves, not
  // a lifetime cap - once a device's turn actually concludes, its ticket is
  // gone from both of these and a later join creates a normal new one.
  if (deviceId) {
    if (currentTurn && currentTurn.deviceId === deviceId) {
      return { ok: true, id: currentTurn.id, resumed: true };
    }
    const existing = lobbyQueue.find(t => t.deviceId === deviceId);
    if (existing) {
      return { ok: true, id: existing.id, resumed: true };
    }
  }
  const now = Date.now();
  const lastJoin = lastJoinByIP.get(ip) || 0;
  if (now - lastJoin < JOIN_COOLDOWN_MS) {
    return { ok: false, error: 'Please wait a few seconds before trying again' };
  }
  if (lobbyQueue.length >= MAX_QUEUE_LENGTH) {
    return { ok: false, error: 'Queue is full right now, please try again later' };
  }
  lastJoinByIP.set(ip, now);
  const id = genTicketId();
  const device = parseUserAgent(userAgent);
  lobbyQueue.push({ id, name, joinedAt: now, userAgent, device, deviceId });
  addLog('lobby', `${name || 'A visitor'} joined the queue (position ${lobbyQueue.length})`, 'info');
  logLead(lead, device);
  if (!currentTurn) advanceQueue();
  return { ok: true, id };
}

// Every real "Request Session" submission, captured at request time (not
// just at session-conclusion like session-log.jsonl already does) - this is
// the actual lead list: who asked, what they wanted to see, and whether
// their email came from a Google-verified sign-in or was just typed in.
// Google's own picture URL is used as-is elsewhere (nav avatar) - nothing
// here downloads or re-hosts it, so there's no image storage to maintain.
const LEADS_LOG_FILE = path.join(BAT_DIR, 'leads-log.jsonl');
function logLead(lead, device) {
  const name = (lead.name || '').slice(0, 80);
  const email = (lead.email || '').slice(0, 200);
  if (!name && !email) return; // nothing worth recording - both fields are optional
  try {
    fs.appendFileSync(LEADS_LOG_FILE, JSON.stringify({
      ts: new Date().toISOString(),
      name, email,
      emailVerified: !!(lead.google && lead.google.verified),
      googleSub: (lead.google && lead.google.sub) || null,
      company: (lead.company || '').slice(0, 200),
      message: (lead.message || '').slice(0, 1000),
      device,
    }) + '\n');
  } catch (e) { /* logging must never be why a join fails */ }
}

// The hero "Let's talk" bar - a much lower-friction inquiry than the full
// Request Session form (no name/email, just a one-line "I want this for my
// business" type message). Deliberately its own log and its own tiny
// route, NOT routed through joinLobby()/logLead() - an inquiry here must
// never create a queue ticket or consume a turn, it's a business lead, not
// a demo request.
const INQUIRIES_LOG_FILE = path.join(BAT_DIR, 'inquiries-log.jsonl');
function logInquiry(message, ip, device) {
  const clean = (message || '').trim().slice(0, 500);
  if (!clean) return false;
  try {
    fs.appendFileSync(INQUIRIES_LOG_FILE, JSON.stringify({
      ts: new Date().toISOString(),
      message: clean,
      ip, device,
    }) + '\n');
    return true;
  } catch (e) {
    return false;
  }
}

// ── QUOTE REQUESTS ───────────────────────────────────────────
// The "Get a quote" questionnaire on the public site (archviz/cotizar.html). Unlike the one-line inquiry bar it is a structured brief
// (who they are, the project, what exists to build from, how they will use it, when, how to reach them), so it gets its own route, its
// own log and a prospect in the sales CRM. The route is public and unauthenticated: every value is allow-listed or clipped, a honeypot
// field quietly drops bots, and one visitor can only file a handful an hour. The page also works while this route does not exist yet
// (it falls back to /api/inquiry), so the site can ship before the launcher is restarted.
const QUOTES_LOG_FILE = path.join(BAT_DIR, 'quotes-log.jsonl');
const QUOTE_MAX_BODY = 16 * 1024;
const QUOTE_LIMIT_PER_HOUR = 6;        // recorded quotes per visitor per hour
const QUOTE_LIMIT_ALL_PER_HOUR = 120;  // and in total, so a flood cannot fill the CRM
const QUOTE_ENUMS = {
  role: ['developer', 'studio', 'agent', 'brokerage', 'other'],
  region: ['mx', 'us', 'latam', 'other'],
  stage: ['concept', 'design', 'presale', 'building', 'delivered'],
  units: ['1', '2-3', '4-10', '10+', 'masterplan'],
  volume: ['1-10', '10-40', '40+', 'unknown'],
  timing: ['asap', '30d', '1-3m', 'later', 'date'],
  lang: ['es', 'en'],
};
const QUOTE_SOURCES = ['bim', 'sketchup', 'model3d', 'cad', 'pdf', 'sketch'];
const QUOTE_USES = ['in_person', 'remote_link', 'white_label', 'lead_capture', 'team'];
const QUOTE_TIERS = ['Creator', 'Studio', 'Agent Pro', 'Brokerage'];
const quoteStamps = new Map();         // visitor key -> timestamps of that visitor's recorded quotes
let quoteAllStamps = [];

function quoteClip(s, n, multiline) {
  const t = String(s == null ? '' : s).replace(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, ' ');
  return t.trim().slice(0, n);
}

// Behind the Cloudflare tunnel every request arrives from the local connector, so the real visitor is in CF-Connecting-IP. That header is
// believed only when the connection itself is local (it really came through the tunnel); from anywhere else it is ignored. Only a hash is kept.
function quoteVisitorKey(req) {
  const peer = req.socket.remoteAddress || '';
  const local = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  const real = local ? String(req.headers['cf-connecting-ip'] || '').split(',')[0].trim() : '';
  return crypto.createHash('sha256').update(real || peer || 'unknown').digest('hex').slice(0, 16);
}

// Returns { q } (clean), { bot: true } (the honeypot was filled in) or { error } (the visitor can fix it).
function sanitizeQuote(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Invalid request' };
  if (quoteClip(raw.website, 50)) return { bot: true };                     // a human never sees this field
  const pick = (v, list) => (list.includes(String(v)) ? String(v) : null);
  const many = (v, list) => [...new Set((Array.isArray(v) ? v : []).map(String).filter((x) => list.includes(x)))].slice(0, 8);
  const c = raw.contact && typeof raw.contact === 'object' ? raw.contact : {};
  const p = raw.project && typeof raw.project === 'object' ? raw.project : {};
  const name = quoteClip(c.name, 80);
  const email = quoteClip(c.email, 200).toLowerCase();
  const digits = String(c.whatsapp == null ? '' : c.whatsapp).replace(/\D/g, '');
  if (!name) return { error: 'Please tell us your name' };
  if (email && !/^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s.]{2,}$/.test(email)) return { error: 'That email does not look right' };
  if (digits && (digits.length < 8 || digits.length > 15)) return { error: 'That phone number does not look right' };
  if (!email && !digits) return { error: 'Please leave an email or a WhatsApp number' };
  const role = pick(raw.role, QUOTE_ENUMS.role);
  if (!role) return { error: 'Please choose who you are' };
  const timing = pick(raw.timing, QUOTE_ENUMS.timing) || 'later';
  let date = null;
  if (timing === 'date') { const m = /^\d{4}-\d{2}-\d{2}$/.exec(String(raw.date || '')); if (m && !isNaN(Date.parse(m[0]))) date = m[0]; }
  return { q: {
    role, region: pick(raw.region, QUOTE_ENUMS.region) || 'mx', stage: pick(raw.stage, QUOTE_ENUMS.stage), units: pick(raw.units, QUOTE_ENUMS.units),
    sources: many(raw.sources, QUOTE_SOURCES), uses: many(raw.uses, QUOTE_USES), volume: pick(raw.volume, QUOTE_ENUMS.volume), timing, date,
    pilot: raw.pilot === true, recommended: pick(raw.recommended, QUOTE_TIERS),
    effort: Number.isInteger(raw.effort) && raw.effort >= 1 && raw.effort <= 4 ? raw.effort : null,
    lang: pick(raw.lang, QUOTE_ENUMS.lang) || 'es',
    project: { name: quoteClip(p.name, 120), location: quoteClip(p.location, 120) },
    contact: { name, email, whatsapp: digits ? '+' + digits : '', company: quoteClip(c.company, 120) },
    message: quoteClip(raw.message, 800, true),
    deviceId: /^[A-Za-z0-9._-]{1,100}$/.test(String(raw.deviceId || '')) ? String(raw.deviceId) : '',
  } };
}

function quoteSummary(q, id) {
  const lines = [
    'Quote request ' + id + ' (' + new Date().toISOString().slice(0, 10) + ')',
    'Role: ' + q.role + ' · Region: ' + q.region + ' · Stage: ' + (q.stage || '-') + ' · Units: ' + (q.units || '-'),
    'Sources: ' + (q.sources.join(', ') || '-') + ' · Uses: ' + (q.uses.join(', ') || '-') + ' · Volume: ' + (q.volume || '-') + ' · Timing: ' + q.timing + (q.date ? ' ' + q.date : ''),
    'Recommended plan: ' + (q.recommended || '-') + ' · Digitalization effort: ' + (q.effort ? q.effort + '/4' : '-') + ' · Founding pilot: ' + (q.pilot ? 'yes' : 'no') + ' · Reply in: ' + q.lang,
  ];
  if (q.project.name) lines.push('Project: ' + q.project.name);
  if (q.contact.company) lines.push('Company: ' + q.contact.company);
  if (q.message) lines.push('Message: ' + q.message);
  return lines.join('\n');
}

function quoteAllowed(key, now) {
  const hourAgo = now - 3600000;
  quoteAllStamps = quoteAllStamps.filter((t) => t > hourAgo);
  const mine = (quoteStamps.get(key) || []).filter((t) => t > hourAgo);
  quoteStamps.set(key, mine);
  if (quoteStamps.size > 5000) for (const [k, v] of quoteStamps) if (!v.length) quoteStamps.delete(k);
  return mine.length < QUOTE_LIMIT_PER_HOUR && quoteAllStamps.length < QUOTE_LIMIT_ALL_PER_HOUR;
}

// Writes the quote to its log and to the CRM: one prospect per person, so a second request from the same email or WhatsApp number
// within a week adds to that prospect instead of creating a duplicate.
function recordQuote(q, visitor, device) {
  const id = 'q_' + crypto.randomBytes(5).toString('hex'), now = Date.now();
  fs.appendFileSync(QUOTES_LOG_FILE, JSON.stringify({ ts: new Date(now).toISOString(), id, ...q, visitor, device }) + '\n');
  const notes = quoteSummary(q, id);
  const recent = prospects.find((p) => p.source === 'Quote form' && now - Date.parse(p.createdAt) < 7 * 86400000
    && ((q.contact.email && String(p.contact).includes(q.contact.email)) || (q.contact.whatsapp && String(p.contact).includes(q.contact.whatsapp))));
  if (recent) {
    recent.notes = (recent.notes ? recent.notes + '\n\n' : '') + notes;
    recent.updatedAt = new Date(now).toISOString();
  } else {
    prospects.push(newProspect({ name: q.contact.company || q.contact.name, location: q.project.location, decisionMaker: q.contact.name,
      contact: [q.contact.name, q.contact.email, q.contact.whatsapp].filter(Boolean).join(' · '), source: 'Quote form', notes }));
  }
  saveSalesData();
  return { id, duplicate: !!recent };
}

// ── LAUNCHER APP DOWNLOAD ────────────────────────────────────
// The installer of the G741 Launcher desktop app (about 110 MB) is served from here and not from the website: it is far too big for the
// website's repository, and the Cortex page's own sign-in check runs in the browser, which is not access control. The real check is
// here. The owner's Google ID token is verified (signature against Google's published keys, audience, issuer, expiry, a nonce this server
// issued that works once, a verified e-mail, and the owner's address). A good token earns a one-time ticket that lasts 60 seconds, and the
// ticket downloads the newest installer. Someone who fails the check learns nothing about the file.
const APP_OWNER_EMAIL = 'erickgalvez4@gmail.com';
const APP_GOOGLE_CLIENT_ID = '343999682508-581976edlnan5gff56npk6uvr8mgmetu.apps.googleusercontent.com';
const APP_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const APP_JWKS_FILE = process.env.G741_APP_JWKS_FILE || '';        // tests only: Google's keys read from a file instead of the network
const APP_INSTALLER_DIR = process.env.G741_INSTALLER_DIR || path.join(BAT_DIR, '..', '..', 'G741Launcher', 'dist');
const APP_INSTALLER_RE = /^G741-Launcher-Setup-(\d+)\.(\d+)\.(\d+)\.exe$/;   // the only file names that are ever served
const APP_NONCE_TTL_MS = 5 * 60 * 1000;
const APP_TICKET_TTL_MS = 60 * 1000;
const APP_MAX_BODY = 8 * 1024;
const APP_LIMIT_NONCE = 20;            // nonces per visitor per hour
const APP_LIMIT_TICKET = 10;           // ticket attempts per visitor per hour, good or bad
const appNonces = new Map();           // nonce -> expiry
const appTickets = new Map();          // ticket -> expiry
const appStamps = { nonce: new Map(), ticket: new Map() };
let appJwks = { keys: [], at: 0, tried: 0 };

function appJson(res, code, obj, extra) {
  if (res.headersSent) return;
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...extra });
  res.end(JSON.stringify(obj));
}
function appSweep(now) {
  for (const [k, e] of appNonces) if (e <= now) appNonces.delete(k);
  for (const [k, e] of appTickets) if (e <= now) appTickets.delete(k);
}
function appAllowed(kind, key, limit, now) {
  const hourAgo = now - 3600000, mine = (appStamps[kind].get(key) || []).filter((t) => t > hourAgo);
  appStamps[kind].set(key, mine);
  if (appStamps[kind].size > 5000) for (const [k, v] of appStamps[kind]) if (!v.length) appStamps[kind].delete(k);
  if (mine.length >= limit) return false;
  mine.push(now);
  return true;
}

function appFetchJwks() {
  return new Promise((resolve, reject) => {
    if (APP_JWKS_FILE) { try { return resolve(JSON.parse(fs.readFileSync(APP_JWKS_FILE, 'utf8'))); } catch (e) { return reject(e); } }
    const r = require('https').get(APP_JWKS_URL, { timeout: 8000 }, (resp) => {
      let b = ''; resp.setEncoding('utf8');
      resp.on('data', (d) => { b += d; if (b.length > 100000) { resp.destroy(); reject(new Error('too large')); } });
      resp.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
  });
}
// Google rotates its signing keys: keep them for an hour, and look again (at most once a minute) when a token names a key we do not have.
async function appJwk(kid) {
  const now = Date.now();
  const known = now - appJwks.at < 3600000 ? appJwks.keys.find((x) => x.kid === kid) : null;
  if (known) return known;
  if (now - appJwks.at >= 3600000 || now - appJwks.tried >= 60000) {
    appJwks.tried = now;
    try { const doc = await appFetchJwks(); if (doc && Array.isArray(doc.keys)) appJwks = { keys: doc.keys, at: Date.now(), tried: now }; } catch (e) { /* keep what we had */ }
  }
  return appJwks.keys.find((x) => x.kid === kid) || null;
}

// Resolves { email } or rejects with an Error whose .code says which check failed.
async function verifyAppToken(token, nonce) {
  const fail = (code) => { const e = new Error(code); e.code = code; return e; };
  const dec = (p) => Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const parts = String(token == null ? '' : token).split('.');
  if (parts.length !== 3 || parts.some((p) => !p || !/^[A-Za-z0-9_-]+$/.test(p))) throw fail('malformed');
  let header, payload;
  try { header = JSON.parse(dec(parts[0]).toString('utf8')); payload = JSON.parse(dec(parts[1]).toString('utf8')); } catch (e) { throw fail('malformed'); }
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') throw fail('malformed');
  if (header.alg !== 'RS256') throw fail('bad_algorithm');                     // never "none", never a shared-secret algorithm
  if (typeof header.kid !== 'string' || !header.kid) throw fail('unknown_key');
  const jwk = await appJwk(header.kid);
  if (!jwk || jwk.kty !== 'RSA') throw fail('unknown_key');
  let ok = false;
  try { ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), dec(parts[2])); } catch (e) { ok = false; }
  if (!ok) throw fail('bad_signature');
  const t = Math.floor(Date.now() / 1000);
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(payload.iss)) throw fail('bad_issuer');
  const aud = Array.isArray(payload.aud) ? (payload.aud.length === 1 ? payload.aud[0] : null) : payload.aud;
  if (aud !== APP_GOOGLE_CLIENT_ID) throw fail('bad_audience');
  if (typeof payload.exp !== 'number' || payload.exp <= t - 60) throw fail('expired');
  if (typeof payload.iat !== 'number' || payload.iat > t + 60) throw fail('not_yet_valid');
  if (t - payload.iat > 600) throw fail('too_old');                              // a token from an earlier sign-in is not this one
  const a = Buffer.from(typeof payload.nonce === 'string' ? payload.nonce : ''), b = Buffer.from(String(nonce));
  if (!a.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail('bad_nonce');
  if (payload.email_verified !== true && payload.email_verified !== 'true') throw fail('email_unverified');
  if (typeof payload.email !== 'string' || payload.email.toLowerCase() !== APP_OWNER_EMAIL) throw fail('wrong_account');
  return { email: payload.email.toLowerCase() };
}

// The newest installer by version, found by a fixed file-name pattern: nothing the visitor sends ever reaches the file system.
function appInstaller() {
  let names; try { names = fs.readdirSync(APP_INSTALLER_DIR); } catch (e) { return null; }
  const found = names.map((n) => { const m = APP_INSTALLER_RE.exec(n); return m ? { name: n, v: [+m[1], +m[2], +m[3]] } : null; }).filter(Boolean)
    .sort((x, y) => (y.v[0] - x.v[0]) || (y.v[1] - x.v[1]) || (y.v[2] - x.v[2]));
  for (const f of found) {
    const full = path.join(APP_INSTALLER_DIR, f.name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.size > 0 && fs.realpathSync(full).startsWith(fs.realpathSync(APP_INSTALLER_DIR) + path.sep)) return { name: f.name, full, size: st.size, version: f.v.join('.'), builtAt: st.mtime.toISOString() };
    } catch (e) { /* try the next one */ }
  }
  return null;
}

function leaveLobby(id) {
  const before = lobbyQueue.length;
  lobbyQueue = lobbyQueue.filter(t => t.id !== id);
  return { ok: lobbyQueue.length !== before };
}

// Shared by confirmTurn() (the manual "Sigo aquí" tap, used whenever there's
// real contention to protect) and advanceQueue()'s solo fast-path (nothing
// to protect when nobody else is waiting) - everything past "this ticket is
// allowed to launch now" is identical either way.
function startTurn(id, name) {
  clearTurnTimer();
  currentTurn.status = 'active';
  currentTurn.deadline = null; // clear the leftover 30s confirm-grace deadline from advanceQueue()
  // No deadline set yet — the real 15-minute clock only starts once the
  // stream actually confirms live (see watchLaunchOutcome below). Launch can
  // legitimately take 20-40s+ with the retry logic, and can fail outright;
  // charging that against the visitor's session, or leaving their "turn"
  // occupying the queue for the full 15 minutes on a launch that never came
  // up, both wasted real queue time for the next person for no reason.
  const confirmedName = name || 'Visitor';
  addLog('lobby', `${confirmedName} confirmed — launching…`, 'ok');
  resetRoom();
  launchPS();
  watchLaunchOutcome(id, confirmedName);
}

function confirmTurn(id) {
  if (sessionMode === 'free') return { ok: false, error: 'Free mode has no turn queue to confirm.' };
  if (!currentTurn || currentTurn.id !== id || currentTurn.status !== 'confirming') {
    return { ok: false, error: 'Not your turn, or it already expired' };
  }
  startTurn(id, currentTurn.name);
  return { ok: true };
}

// Polls the real launch outcome instead of assuming launchPS() succeeded
// just because it returned — that promise resolves as soon as the attempt
// is *kicked off*, not once Wilbur/UE5 are actually confirmed live.
function watchLaunchOutcome(turnId, name) {
  const startedAt = Date.now();
  const MAX_WAIT_MS = STREAM_READY_MAX_MS + 60000; // past launchPS()'s ~40s Wilbur retry ceiling + the UE5 readiness probe
  const check = setInterval(() => {
    const stillThisTurn = currentTurn && currentTurn.id === turnId && currentTurn.status === 'active';
    if (!stillThisTurn) { clearInterval(check); return; } // turn already ended some other way

    if (lastPSStatus === 'streaming') {
      clearInterval(check);
      const launchMs = Date.now() - startedAt;
      const { userAgent, device } = currentTurn;
      currentTurn.deadline = Date.now() + SESSION_DURATION_MS;
      addLog('lobby', `${name}'s stream is live — 15 minute turn starts now`, 'ok');
      turnTimer = setTimeout(() => {
        addLog('lobby', `${currentTurn ? (currentTurn.name || 'Visitor') : 'Session'}'s 15 minutes are up`, 'info');
        logSessionEvent({ name, userAgent, device, outcome: 'completed', launchMs, sessionMs: SESSION_DURATION_MS });
        stopPS();
      }, SESSION_DURATION_MS);
      return;
    }

    if (lastPSStatus === 'stopped' || Date.now() - startedAt > MAX_WAIT_MS) {
      clearInterval(check);
      addLog('lobby', `${name}'s launch never came up — releasing their turn to the next person in queue.`, 'err');
      logSessionEvent({ name, userAgent: currentTurn.userAgent, device: currentTurn.device, outcome: 'launch_failed', launchMs: Date.now() - startedAt });
      endLobbyTurnIfActive();
    }
  }, 2000);
}

// ── ROOM — in-session participants, raised hands, camera control ──
// Multiple people can watch the same running turn (Wilbur doesn't stop
// extra viewers from connecting once a stream is live) — this tracks who's
// actually present, logs occupancy over time, and arbitrates who currently
// drives the shared camera. First person to join a turn is the "host" (the
// agent/seller); everyone after is a "guest" (buyer) who can raise a hand
// and be granted control, then hand it back.
const ROOM_HEARTBEAT_TIMEOUT_MS = 20 * 1000;
const ROOM_PRUNE_INTERVAL_MS = 10 * 1000;

let room = {
  participants: new Map(), // id -> {id, name, role, joinedAt, lastSeen, raisedHand}
  hostId: null,
  controllerId: null,
  everHadParticipant: false, // guards against ending a turn before anyone's even connected yet
};
let occupancyLog = [];

function logOccupancy(event, name) {
  const entry = { ts: new Date().toISOString(), event, name, count: room.participants.size };
  occupancyLog.push(entry);
  if (occupancyLog.length > 500) occupancyLog.shift();
  addLog('room', `${name || 'Someone'} ${event} — ${room.participants.size} in session`, 'info');
}

function resetRoom() {
  room.participants.clear();
  room.hostId = null;
  room.controllerId = null;
  room.everHadParticipant = false;
}

// Called after someone leaves (explicitly or via heartbeat timeout) - if the
// room has genuinely gone from "had someone" to "has no one", there's no
// reason to keep charging the rest of the 15 minutes against the queue.
// everHadParticipant guards the real launch window before anyone's browser
// has connected yet, where the room is legitimately empty but the turn has
// obviously not ended.
function endTurnIfRoomNowEmpty() {
  if (!room.everHadParticipant || room.participants.size > 0) return;
  if (currentTurn && currentTurn.status === 'active' && currentTurn.deadline) {
    addLog('lobby', `${currentTurn.name || 'Visitor'}'s session emptied out early - ending their turn now instead of waiting out the full 15 minutes.`, 'info');
    logSessionEvent({
      name: currentTurn.name, userAgent: currentTurn.userAgent, device: currentTurn.device,
      outcome: 'ended_early_empty_room',
      sessionMs: SESSION_DURATION_MS - Math.max(0, currentTurn.deadline - Date.now()),
    });
    stopPS();
  }
}

function promoteNextHost() {
  const next = [...room.participants.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
  if (next) {
    room.hostId = next.id;
    room.controllerId = next.id;
    next.role = 'host';
    next.raisedHand = false;
  } else {
    room.hostId = null;
    room.controllerId = null;
  }
}

function roomJoin(name) {
  const id = genTicketId();
  const isFirst = room.participants.size === 0;
  const p = { id, name: (name || '').slice(0, 40) || 'Guest', role: isFirst ? 'host' : 'guest', joinedAt: Date.now(), lastSeen: Date.now(), raisedHand: false };
  room.participants.set(id, p);
  room.everHadParticipant = true;
  if (isFirst) { room.hostId = id; room.controllerId = id; }
  logOccupancy('joined', p.name);
  return { ok: true, id, role: p.role };
}

function roomHeartbeat(id) {
  const p = room.participants.get(id);
  if (p) p.lastSeen = Date.now();
  return { ok: !!p };
}

function roomLeave(id) {
  const p = room.participants.get(id);
  if (!p) return { ok: false };
  room.participants.delete(id);
  logOccupancy('left', p.name);
  if (room.controllerId === id || room.hostId === id) promoteNextHost();
  endTurnIfRoomNowEmpty();
  return { ok: true };
}

function roomRaiseHand(id, raised) {
  const p = room.participants.get(id);
  if (!p) return { ok: false, error: 'Not in session' };
  if (id === room.controllerId) return { ok: false, error: 'Already in control' };
  p.raisedHand = !!raised;
  return { ok: true };
}

function roomGrantControl(granterId, targetId) {
  if (granterId !== room.controllerId) return { ok: false, error: 'Only the current controller can grant control' };
  const target = room.participants.get(targetId);
  if (!target) return { ok: false, error: 'That participant is no longer here' };
  room.controllerId = targetId;
  target.raisedHand = false;
  addLog('room', `Control granted to ${target.name}`, 'ok');
  return { ok: true };
}

function roomReleaseControl(id) {
  if (id !== room.controllerId || id === room.hostId) return { ok: false, error: 'Nothing to release' };
  const p = room.participants.get(id);
  room.controllerId = room.hostId;
  addLog('room', `${p ? p.name : 'Guest'} handed control back to host`, 'info');
  return { ok: true };
}

function roomState() {
  return {
    hostId: room.hostId,
    controllerId: room.controllerId,
    count: room.participants.size,
    participants: [...room.participants.values()].map(p => ({ id: p.id, name: p.name, role: p.role, raisedHand: p.raisedHand })),
  };
}

// Prune anyone whose tab went away without a clean /leave call (closed tab,
// lost connection, crash) so a ghost participant never blocks control forever.
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of room.participants) {
    if (now - p.lastSeen > ROOM_HEARTBEAT_TIMEOUT_MS) {
      room.participants.delete(id);
      logOccupancy('timed out', p.name);
      if (room.controllerId === id || room.hostId === id) promoteNextHost();
    }
  }
  endTurnIfRoomNowEmpty();
}, ROOM_PRUNE_INTERVAL_MS);

// ── QA TEST CASE STORE — persisted, versioned, cross-device ──
// Previously the only way to add/edit a test case was hand-editing
// testdata.js and pushing to git - fine for occasional updates, not for
// active weekly testing. This makes the case library live: reads are
// public (it's just test documentation), writes require QA_KEY. Every
// update pushes the PREVIOUS version of the case into qaHistory before
// overwriting, so nothing is ever silently lost to an edit - the whole
// point of "versioned, with history" the dashboard needs.
const QA_DATA_FILE = path.join(BAT_DIR, 'qa-data.json');
let qaCases = [];
let qaHistory = {}; // { [caseId]: [ { ...previousSnapshot, versionedAt } ] }
let qaBugs = [];
let qaRegressions = []; // regression runs the verifier suggests: [{ id, at, cluster, caseIds, reason, status: suggested|started|dismissed, name }]
let qaReports = []; // reports: a named set of tickets filed together + a stamp (new|working|closed) that moves them; see bridge/reports.js
let qaSeeded = [];  // ids of the QA cases shipped with the launcher (qa-seed/) that this library has already been offered; see qa-seed.js
// The ticket model (fix notes, verification, the fix queue). If the file is missing the board answers 503 instead of the launcher failing to start.
let Tk = null;
try { Tk = require('./bridge/tickets'); } catch (e) { console.error('Ticket module not loaded: ' + e.message); }
// Reports over the tickets (the Files room in the Virtual Team office, the QA console's Reports view). Optional like the ticket module.
let Rp = null;
try { Rp = require('./bridge/reports'); } catch (e) { console.error('Reports module not loaded: ' + e.message); }
// Turns a merged pull request's "### Fix note: bug_..." sections into fix notes on the tickets. Optional: without it merges work as before.
let FixNote = null;
try { FixNote = require('./bridge/fixnote'); } catch (e) { console.error('Fix-note module not loaded: ' + e.message); }

function loadQaData() {
  try {
    const parsed = JSON.parse(fs.readFileSync(QA_DATA_FILE, 'utf8'));
    qaCases = Array.isArray(parsed.cases) ? parsed.cases : [];
    qaHistory = parsed.history && typeof parsed.history === 'object' ? parsed.history : {};
    qaBugs = Array.isArray(parsed.bugs) ? parsed.bugs : [];
    qaRegressions = Array.isArray(parsed.regressions) ? parsed.regressions : [];
    qaReports = Array.isArray(parsed.reports) ? parsed.reports : [];
    qaSeeded = Array.isArray(parsed.seeded) ? parsed.seeded.filter((x) => typeof x === 'string') : [];
  } catch (e) {
    qaCases = [];
    qaHistory = {};
    qaBugs = [];
    qaRegressions = [];
    qaReports = [];
  }
  if (Tk) qaBugs = qaBugs.map(Tk.normalize);   // tickets from before fix notes existed get their defaults
  if (Rp) qaReports = qaReports.map(Rp.normalize);
}
function saveQaData() {
  try {
    fs.writeFileSync(QA_DATA_FILE, JSON.stringify({ cases: qaCases, history: qaHistory, bugs: qaBugs, regressions: qaRegressions, reports: qaReports, seeded: qaSeeded }, null, 2));
  } catch (e) { /* saving must never crash a request */ }
}
loadQaData();
// QA cases shipped with the launcher (qa-seed/*.json): each one this library has never had is added once; one it had (even if deleted since) is left alone.
try {
  const s = require('./qa-seed.js').seed({ cases: qaCases, seeded: qaSeeded, dir: path.join(BAT_DIR, 'qa-seed') });
  if (s.added.length || s.seeded.length !== qaSeeded.length) {
    qaCases = s.cases; qaSeeded = s.seeded; saveQaData();
    if (s.added.length) console.log('[QA] Added ' + s.added.length + ' case(s) shipped with the launcher: ' + s.added.join(', '));
  }
} catch (e) { console.error('QA cases shipped with the launcher were not added: ' + e.message); }

// ── DEV CONSOLE — voice-to-commit relay ───────────────────────
// Dispatch creates a GitHub issue (title/body carry the transcript). A
// pre-configured claude.ai routine, wired to fire on "issue opened" via a
// GitHub webhook, picks it up off this host entirely: reads the issue,
// implements the change, and opens a draft PR whose body includes
// "Closes #N". This relay's whole job is: create the issue, poll GitHub
// for the resulting PR, hand back its diff, and merge it on confirm.
// The launcher repo is the one exception - merging its PR doesn't make
// anything live by itself (this is a long-running process, not a static
// site), so a merge there also pulls + restarts this process, relying on
// the same self-healing listener_service.bat wrapper that already
// relaunches it whenever it exits.
const DEVCONSOLE_KEY_FILE = path.join(BAT_DIR, 'devconsole.key');
let DEVCONSOLE_KEY;
if (fs.existsSync(DEVCONSOLE_KEY_FILE)) {
  DEVCONSOLE_KEY = fs.readFileSync(DEVCONSOLE_KEY_FILE, 'utf8').trim();
} else {
  DEVCONSOLE_KEY = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(DEVCONSOLE_KEY_FILE, DEVCONSOLE_KEY);
}
function isDevConsoleAuthed(req) {
  if (passes && passes.valid(req.headers['x-devconsole-key'], 'devconsole')) return true;  // a Dev Console pass from the G741 app
  return req.headers['x-devconsole-key'] === DEVCONSOLE_KEY;
}

// ── SALES / PROSPECTS — pilot-outreach CRM ──────────────────────
// Tracks the CDMX pilot-outreach list (name, site, location, decision
// maker, status, call schedule) so it lives in one place instead of a
// scattered notes file. This is exactly as sensitive as the rest of the
// devconsole data (prospect names/contacts, not public), so it's gated by
// the same DEVCONSOLE_KEY rather than minting a fourth secret — reads
// included, unlike the QA cases below, which are non-sensitive test docs.
const SALES_DATA_FILE = path.join(BAT_DIR, 'sales-data.json');
let prospects = [];
function loadSalesData() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SALES_DATA_FILE, 'utf8'));
    prospects = Array.isArray(parsed.prospects) ? parsed.prospects : [];
  } catch (e) {
    prospects = [];
  }
}
function saveSalesData() {
  try {
    fs.writeFileSync(SALES_DATA_FILE, JSON.stringify({ prospects }, null, 2));
  } catch (e) { /* saving must never crash a request */ }
}
loadSalesData();
function newProspect(input) {
  const now = new Date().toISOString();
  return {
    id: 'p_' + crypto.randomBytes(6).toString('hex'),
    name: String((input && input.name) || '').trim(),
    site: String((input && input.site) || '').trim(),
    location: String((input && input.location) || '').trim(),
    contact: String((input && input.contact) || '').trim(),
    decisionMaker: String((input && input.decisionMaker) || '').trim(),
    source: String((input && input.source) || 'Instagram ad').trim(),
    status: 'new',
    called: false,
    calledAt: null,
    scheduledCall: null,
    demoBuilt: false,
    fitScore: null,
    notes: String((input && input.notes) || '').trim(),
    createdAt: now,
    updatedAt: now,
  };
}

// 1-4 knob for how readily the agent stops to ask a ❓ QUESTION instead of
// just proceeding (see the routine's own system prompt, which defines what
// each level means to it). Chosen per-dispatch in the console, not fixed -
// a quick copy tweak and a real data-flow change warrant very different
// amounts of hand-holding.
const DISAMBIGUATION_LABELS = { 1: 'Decide for me', 2: 'Minimal', 3: 'Balanced', 4: 'Thorough' };
function disambiguationLine(level) {
  const n = [1, 2, 3, 4].includes(level) ? level : 3;
  return `Disambiguation level: ${n}/4 (${DISAMBIGUATION_LABELS[n]})`;
}

// GitHub token this relay uses to create issues / poll PRs / merge - a
// fine-grained PAT scoped to Issues + Pull requests (read/write) on just
// the repos below. Not auto-generated like the keys above: it has to come
// from GitHub's own UI (Settings > Developer settings > Fine-grained
// tokens), so this just reads whatever file you put it in.
const DEVCONSOLE_GITHUB_KEY_FILE = path.join(BAT_DIR, 'devconsole-github.key');
let DEVCONSOLE_GITHUB_KEY = '';
if (fs.existsSync(DEVCONSOLE_GITHUB_KEY_FILE)) {
  DEVCONSOLE_GITHUB_KEY = fs.readFileSync(DEVCONSOLE_GITHUB_KEY_FILE, 'utf8').trim();
}

// Add the launcher repo here once its routine + webhook are set up the
// same way the website one is (see the devconsole plan notes).
const DEVCONSOLE_REPOS = {
  website: 'ErickGalvez/ARCHVIZ',
};

function ghHeaders(extra) {
  return {
    'Authorization': `token ${DEVCONSOLE_GITHUB_KEY}`,
    'Accept': 'application/vnd.github+json',
    'Content-Type': 'application/json',
    ...extra,
  };
}
async function ghCreateIssue(repo, title, body) {
  const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers: ghHeaders(),
    body: JSON.stringify({ title, body, labels: ['devconsole'] }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub issue creation failed');
  return data;
}
async function ghFindLinkedPR(repo, issueNumber) {
  const q = encodeURIComponent(`repo:${repo} is:pr "Closes #${issueNumber}" in:body`);
  const res = await fetch(`https://api.github.com/search/issues?q=${q}`, { headers: ghHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub search failed');
  return (data.items && data.items[0]) || null;
}
async function ghGetDiff(repo, prNumber) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    headers: ghHeaders({ Accept: 'application/vnd.github.v3.diff' }),
  });
  if (!res.ok) throw new Error('GitHub diff fetch failed');
  return res.text();
}
async function ghGetComments(repo, issueNumber) {
  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`, { headers: ghHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub comments fetch failed');
  return data;
}
async function ghGetIssue(repo, issueNumber) {
  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}`, { headers: ghHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub issue fetch failed');
  return data;
}
async function ghCloseIssue(repo, issueNumber, comment) {
  if (comment) {
    await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`, {
      method: 'POST', headers: ghHeaders(), body: JSON.stringify({ body: comment }),
    });
  }
  await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}`, {
    method: 'PATCH', headers: ghHeaders(), body: JSON.stringify({ state: 'closed' }),
  });
}
// Finds the routine's own "❓ QUESTION:" comment, if it asked one instead
// of opening a PR (see the routine's own system prompt) - only meaningful
// while no PR exists yet, since a real PR means it went ahead and answered
// its own ambiguity charitably.
async function ghFindQuestion(repo, issueNumber) {
  const comments = await ghGetComments(repo, issueNumber);
  for (let i = comments.length - 1; i >= 0; i--) {
    if (/QUESTION:/i.test(comments[i].body || '')) return comments[i].body;
  }
  return null;
}
async function ghGraphQL(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: ghHeaders(),
    body: JSON.stringify({ query, variables }),
  });
  const data = await res.json();
  if (!res.ok || data.errors) throw new Error((data.errors && data.errors[0].message) || 'GitHub GraphQL request failed');
  return data.data;
}
async function ghMergePR(repo, prNumber) {
  // Auto-created PRs are opened as drafts (see the routine's own auto-PR
  // setting) so the live-preview/diff review step has something concrete to
  // show before anything is mergeable - GitHub refuses to merge a draft
  // directly, so "Push to Commit" un-drafts it as part of the same action
  // rather than making the human do a separate GitHub-side step first.
  // NOTE: PATCH /pulls/{n} with draft:false looks like it works (200, no
  // error) but silently no-ops - confirmed by testing. Un-drafting is only
  // real via this GraphQL mutation, which needs the PR's node_id, not its
  // number.
  const prRes = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, { headers: ghHeaders() });
  const prData = await prRes.json();
  if (!prRes.ok) throw new Error(prData.message || 'Could not look up PR before merging');
  if (prData.draft) {
    await ghGraphQL(
      'mutation($id:ID!){ markPullRequestReadyForReview(input:{pullRequestId:$id}) { pullRequest { isDraft } } }',
      { id: prData.node_id }
    );
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}/merge`, {
    method: 'PUT',
    headers: ghHeaders(),
    body: JSON.stringify({ merge_method: 'squash' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub merge failed');
  return data;
}
async function ghGetPR(repo, prNumber) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, { headers: ghHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub PR fetch failed');
  return data;
}
// After a merge: if the pull request's description carries fix notes ("### Fix note: bug_..."), record them on those tickets with the merge commit as the fix,
// and let Vera look at them. Best effort: the caller catches every failure, because a note that cannot be recorded must never undo or hide a merge.
async function recordMergeFixNotes(repoKey, repo, prNumber, sha) {
  const pr = await ghGetPR(repo, prNumber);
  if (!/fix note\s*:\s*bug_/i.test(pr.body || '')) return 0;
  const diff = await ghGetDiff(repo, prNumber);
  const out = FixNote.recordFromMerge({ tickets: qaBugs, Tk, body: pr.body, diff, sha: String(sha || ''), repoKey });
  if (out.recorded.length) {
    saveQaData();
    for (const r of out.recorded) { try { if (bridgeRoutes && bridgeRoutes.verifier) bridgeRoutes.verifier.sweep({ only: r.ticketId }); } catch (e) { /* the nightly sweep will find it */ } }
  }
  addLog('bridge', 'PR #' + prNumber + ' fix notes: ' + out.recorded.length + ' recorded, ' + out.skipped.length + ' skipped', 'info');
  return out.recorded.length;
}
// GitHub itself is the durable, host-independent record of every real merge -
// devconsole-log.jsonl is a local, gitignored file that only exists on
// whichever host wrote it, so a brand-new or replacement host (see the
// primary/backup host setup) starts with none of it. This lets /history
// backfill from GitHub directly so the most recent real commits are never
// lost just because a different host happens to be answering right now.
async function ghListRecentMerges(repo, limit) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${Math.min(Math.max(limit, 10), 50)}`, { headers: ghHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'GitHub PR list fetch failed');
  return data.filter(pr => pr.merged_at);
}
// Reverts an already-merged PR by opening a fresh PR that undoes it, via the
// same GraphQL mutation GitHub's own "Revert" button uses (no equivalent in
// the plain REST API). Opened as a draft like every other auto-created PR
// here, so it goes through the same review-diff-then-push path as anything
// else - Undo is "prepare a revert for review," not "push straight to main."
async function ghRevertPR(repo, prNumber) {
  const pr = await ghGetPR(repo, prNumber);
  if (!pr.merged) throw new Error('That PR was never merged - nothing to revert');
  const result = await ghGraphQL(
    'mutation($id:ID!,$title:String!,$body:String){ revertPullRequest(input:{pullRequestId:$id, title:$title, body:$body, draft:true}) { revertPullRequest { number url } } }',
    { id: pr.node_id, title: `Revert "${pr.title}"`, body: `This reverts PR #${prNumber} via the Dev Console's Undo button.\n\nOriginal PR: ${pr.html_url}` }
  );
  const revertPR = result.revertPullRequest && result.revertPullRequest.revertPullRequest;
  if (!revertPR) throw new Error('GitHub did not return a revert PR - it may not be revertible (conflicts with later changes)');
  return revertPR;
}

const DEVCONSOLE_LOG_FILE = path.join(BAT_DIR, 'devconsole-log.jsonl');
function logDevConsoleEvent(record) {
  try {
    fs.appendFileSync(DEVCONSOLE_LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
  } catch (e) { /* logging must never be why a dispatch fails */ }
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');   // decode across chunk boundaries (accents / n-tilde split between two chunks would otherwise be garbled)
    req.on('data', d => { body += d; if (body.length > 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
  });
}

// ── HTTP SERVER ──────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-qa-key, x-devconsole-key, x-g741-pass',
};

// A request made on this PC itself, not one that came through the Cloudflare tunnel (whose connector is also local, but Cloudflare stamps cf-ray on
// everything that crossed its edge, the same mark the admin panel's gate uses).
function isLocalDirect(req) {
  const peer = req.socket.remoteAddress || '';
  return (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') && !req.headers['cf-ray'] && !req.headers['cf-connecting-ip'];
}

// ── BRIDGE — device manager + Task-IO ────────────────────────────
// Lives in ./bridge/ (see bridge/README.md). Reuses this file's Dev Console key
// check and CORS headers. It never spawns a process - the node agents on each PC
// do the real work and this only talks to them over signed HTTP - so it adds
// nothing to the kill-routine surface above. If it fails to load, the launcher
// carries on without it.
let bridgeRoutes = null;
try {
  // Named with /index.js on purpose: bridge.json sits next to this file, and require('./bridge') finds a FILE (bridge.json) before it looks at the
  // folder, so the bridge silently failed to load ("init is not a function") from the moment that config file existed.
  bridgeRoutes = require('./bridge/index.js').init({
    dir: BAT_DIR,
    isAuthed: isDevConsoleAuthed,
    cors: CORS_HEADERS,
    log: (m, t) => addLog('bridge', m, t || 'info'),
    getProspects: () => prospects,
    getBugs: () => qaBugs,
    tickets: Tk ? { list: () => qaBugs, get: (id) => qaBugs.find((x) => x.id === id) || null, save: saveQaData } : null,
    getCases: () => qaCases,
    regressions: { list: () => qaRegressions, add: (r) => { qaRegressions.unshift(r); qaRegressions.length = Math.min(qaRegressions.length, 100); saveQaData(); } },
    getRenderState: () => lastPSStatus,   // stopped | starting | running | streaming: this PC is rendering a client unless it is 'stopped'
  });
} catch (e) { addLog('bridge', 'Bridge not loaded: ' + e.message, 'warn'); }

// The stream's state closes the Logs tab's open session once the stream has stopped (logs.js).
if (logs) { const t = setInterval(() => { try { logs.sessionTick(lastPSStatus); } catch (e) { /* never stop the launcher */ } }, 5000); if (t.unref) t.unref(); }

// ── LAUNCHERS CARD — the Dev Console's Restart PC 1 / PC 2 / all and Start Agents (remote-restart.js) ──
// This launcher restarts only through the updater above (fast-forward pull, checks, refused while a session is live); the node agents through the hub.
let remote = null;
try { remote = require('./remote-restart.js').createRemote({ updater, hub: () => (bridgeRoutes ? bridgeRoutes.hub : null), busy: updateBusy, log: (m) => addLog('lobby', 'Dev Console: ' + m, 'info') }); }
catch (e) { console.error('Remote restart not loaded: ' + e.message); }

const server = http.createServer((req, res) => {
  const url = req.url;
  const parsedUrl = new URL(req.url, 'http://localhost');

  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  // /api/bridge/* and /api/taskio/* (Dev Console key). Returns true once it has answered.
  if (bridgeRoutes && bridgeRoutes.handle(req, res, parsedUrl)) return;

  // Admin-only routes — anything that stops/kills processes or manages the
  // tunnel. Not called by the public landing page, only by the local
  // launcher-client.html admin UI, which sends the key automatically.
  // /api/launch-ps belongs here too: launchPS() tears down any running
  // UE5/Wilbur pair before relaunching, so left open, anyone on the internet
  // could cut a live visitor's session off with one request. The public flow
  // never calls it over HTTP - startTurn() calls launchPS() directly.
  const ADMIN_ROUTES = ['/api/launch-ps', '/api/launch-cf', '/api/stop-ps', '/api/stop-cf', '/api/stop-all', '/api/set-url', '/api/force-reset', '/api/session-mode/set', '/api/pass/revoke-all', '/api/update/status', '/api/update/apply', '/api/logs', '/api/update/app'];
  if (ADMIN_ROUTES.includes(parsedUrl.pathname) && !isAdmin(req, parsedUrl)) {
    res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    return;
  }
  if (parsedUrl.pathname === '/events' && !isAdmin(req, parsedUrl)) {
    res.writeHead(401);
    res.end('Unauthorized');
    return;
  }

  // ── PASSES — the G741 app signs a website page in with a pass instead of a typed key (passes.js) ──
  // Issued only on this PC (never through Cloudflare) and only for the REAL key of that scope, so a pass can never mint another pass.
  if (parsedUrl.pathname.startsWith('/api/pass/')) {
    const passJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify(obj)); };
    if (!passes) { passJson(503, { ok: false, error: 'Passes are not loaded on this host (passes.js).' }); return; }
    if (parsedUrl.pathname === '/api/pass/issue' && req.method === 'POST') {
      if (!isLocalDirect(req)) { passJson(403, { ok: false, error: 'Passes are issued only on this PC, by the G741 app.' }); return; }
      readJsonBody(req).then((b) => {
        const scope = b && typeof b.scope === 'string' ? b.scope : '';
        const realKey = { devconsole: () => req.headers['x-devconsole-key'] === DEVCONSOLE_KEY, qa: () => req.headers['x-qa-key'] === QA_KEY, owner: () => req.headers['x-admin-key'] === ADMIN_KEY };
        if (!Object.prototype.hasOwnProperty.call(realKey, scope)) { passJson(400, { ok: false, error: 'Unknown scope' }); return; }
        if (!realKey[scope]()) { passJson(401, { ok: false, error: 'Unauthorized' }); return; }
        const p = passes.issue(scope);
        addLog('lobby', 'G741 app: a ' + scope + ' pass was issued (12 hours).', 'info');
        passJson(200, { ok: true, pass: p.pass, scope: p.scope, expiresAt: p.expiresAt });
      }).catch(() => passJson(400, { ok: false, error: 'Invalid JSON body' }));
      return;
    }
    if (parsedUrl.pathname === '/api/pass/check' && req.method === 'GET') {        // Cortex asks this: is my owner pass still good?
      const p = passes.check(req.headers['x-g741-pass']);
      passJson(p ? 200 : 401, p ? { ok: true, scope: p.scope, expiresAt: p.expiresAt } : { ok: false, error: 'No valid pass' });
      return;
    }
    if (parsedUrl.pathname === '/api/pass/revoke' && req.method === 'POST') {      // a page signing itself out: ends only the pass it holds
      passJson(200, { ok: true, revoked: passes.revoke(req.headers['x-g741-pass']) });
      return;
    }
    if (parsedUrl.pathname === '/api/pass/revoke-all' && req.method === 'POST') {  // admin key (ADMIN_ROUTES): the app's "Sign out every page"
      const n = passes.revokeAll();
      addLog('lobby', 'G741 app: every page was signed out (' + n + ' pass' + (n === 1 ? '' : 'es') + ').', 'info');
      passJson(200, { ok: true, revoked: n });
      return;
    }
  }

  // ── QA TEST CASE API — read is public, writes need x-qa-key ──
  if (parsedUrl.pathname === '/api/qa/cases' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ cases: qaCases }));
    return;
  }

  if (parsedUrl.pathname === '/api/qa/cases/history' && req.method === 'GET') {
    const id = parsedUrl.searchParams.get('id') || '';
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ history: qaHistory[id] || [] }));
    return;
  }

  // One-time bulk seed from testdata.js's existing array, run by the
  // dashboard itself the first time it finds the store empty - avoids
  // hand-copying 50+ cases into this file. Refuses to run if cases already
  // exist, so it can never be used to silently clobber real data.
  if (parsedUrl.pathname === '/api/qa/cases/seed' && req.method === 'POST') {
    if (!isQaAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      if (qaCases.length > 0) {
        res.writeHead(409, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Store already seeded - refusing to overwrite existing cases' }));
        return;
      }
      try {
        const { cases } = JSON.parse(body || '{}');
        if (!Array.isArray(cases)) throw new Error('cases must be an array');
        qaCases = cases;
        saveQaData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, count: qaCases.length }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/qa/cases/create' && req.method === 'POST') {
    if (!isQaAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { case: newCase } = JSON.parse(body || '{}');
        if (!newCase || !newCase.id) throw new Error('missing case.id');
        if (qaCases.some(c => c.id === newCase.id)) {
          res.writeHead(409, { 'Content-Type': 'application/json', ...CORS_HEADERS });
          res.end(JSON.stringify({ ok: false, error: `${newCase.id} already exists` }));
          return;
        }
        qaCases.push(newCase);
        saveQaData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, case: newCase }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/qa/cases/update' && req.method === 'POST') {
    if (!isQaAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { case: updated, note } = JSON.parse(body || '{}');
        if (!updated || !updated.id) throw new Error('missing case.id');
        const idx = qaCases.findIndex(c => c.id === updated.id);
        if (idx === -1) {
          res.writeHead(404, { 'Content-Type': 'application/json', ...CORS_HEADERS });
          res.end(JSON.stringify({ ok: false, error: `${updated.id} not found` }));
          return;
        }
        const previous = qaCases[idx];
        if (!qaHistory[updated.id]) qaHistory[updated.id] = [];
        qaHistory[updated.id].push({ ...previous, versionedAt: new Date().toISOString(), note: note || '' });
        qaCases[idx] = updated;
        saveQaData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, case: updated, versions: qaHistory[updated.id].length }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  // ── QA BUG TRACKER — the ticket board ──
  // Reads are public like the cases, but without the thread: a fix note describes how the system works inside, so the comments, root
  // causes and code snippets only come back for a request that carries the QA key. Every write needs the key. The model (fix notes,
  // verification, the fix queue) is bridge/tickets.js; these routes only check the key, parse the body and call it.
  if (parsedUrl.pathname.startsWith('/api/qa/bugs') || parsedUrl.pathname.startsWith('/api/qa/regressions') || parsedUrl.pathname.startsWith('/api/qa/reports')) {
    const qaJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify(obj)); };
    if (!Tk) { qaJson(503, { ok: false, error: 'The ticket module is not loaded on this host (bridge/tickets.js)' }); return; }
    const p = parsedUrl.pathname;
    // ── REPORTS — a set of tickets filed together, and the stamp that moves them (new | working | closed) ──
    // Closed to everyone without a key (a report shows fix notes, which describe the inside of the system). Either key opens it: the QA key (the QA
    // console) or the Dev Console key (the Virtual Team office, where the Files room lives). The model is bridge/reports.js.
    if (p === '/api/qa/reports' || p.startsWith('/api/qa/reports/')) {
      if (!Rp) { qaJson(503, { ok: false, error: 'The reports module is not loaded on this host (bridge/reports.js)' }); return; }
      if (!isQaAuthed(req) && !isDevConsoleAuthed(req)) { qaJson(401, { ok: false, error: 'Unauthorized' }); return; }
      const byId = () => new Map(qaBugs.map((x) => [x.id, x]));
      if (req.method === 'GET' && p === '/api/qa/reports') { qaJson(200, { ok: true, reports: qaReports.map((r) => Rp.summary(r, byId(), Tk)) }); return; }
      if (req.method === 'GET' && p === '/api/qa/reports/detail') {
        const r = qaReports.find((x) => x.id === String(parsedUrl.searchParams.get('id') || ''));
        qaJson(r ? 200 : 404, r ? { ok: true, report: Rp.detail(r, byId(), Tk) } : { ok: false, error: 'Not found' }); return;
      }
      if (req.method !== 'POST') { qaJson(404, { ok: false, error: 'Not found' }); return; }
      readJsonBody(req).then((b) => {
        const rep = () => qaReports.find((x) => x.id === String((b && b.id) || ''));
        const missing = () => qaJson(404, { ok: false, error: 'Not found' });
        const who = (b && b.by) || (isQaAuthed(req) ? 'QA console' : 'Dev Console');
        if (p === '/api/qa/reports/create') {
          const made = Rp.create({ ...b, by: who });
          qaReports.unshift(made); qaReports.length = Math.min(qaReports.length, 200); saveQaData();
          return qaJson(200, { ok: true, report: Rp.detail(made, byId(), Tk) });
        }
        if (p === '/api/qa/reports/update') {
          const r = rep(); if (!r) return missing();
          Rp.patch(r, b.patch); saveQaData();
          return qaJson(200, { ok: true, report: Rp.detail(r, byId(), Tk) });
        }
        if (p === '/api/qa/reports/stamp') {
          const r = rep(); if (!r) return missing();
          const out = Rp.stamp(r, String(b.stamp || ''), { tickets: qaBugs, Tk, by: who, note: b.note, force: b.force === true });
          if (!out.ok) return qaJson(out.blocking ? 409 : 400, out);
          saveQaData();
          return qaJson(200, { ...out, report: Rp.detail(r, byId(), Tk) });
        }
        if (p === '/api/qa/reports/delete') {
          qaReports = qaReports.filter((x) => x.id !== String((b && b.id) || '')); saveQaData();
          return qaJson(200, { ok: true });
        }
        return qaJson(404, { ok: false, error: 'Not found' });
      }).catch((e) => qaJson(400, { ok: false, error: e && e.message ? e.message : 'Invalid body' }));
      return;
    }
    if (req.method === 'GET' && p === '/api/qa/bugs') {
      const full = isQaAuthed(req);
      qaJson(200, { bugs: qaBugs.map(full ? Tk.fullView : Tk.publicView), full });
      return;
    }
    if (req.method === 'GET' && p === '/api/qa/regressions') { qaJson(200, { regressions: qaRegressions }); return; }
    if (req.method !== 'POST') { qaJson(404, { ok: false, error: 'Not found' }); return; }
    if (!isQaAuthed(req)) { qaJson(401, { ok: false, error: 'Unauthorized' }); return; }
    readJsonBody(req).then((b) => {
      const bug = () => qaBugs.find((x) => x.id === String((b && b.id) || ''));
      const missing = () => qaJson(404, { ok: false, error: 'Not found' });
      if (p === '/api/qa/bugs/create') {
        const made = Tk.create(b);
        qaBugs.unshift(made); saveQaData();
        return qaJson(200, { ok: true, bug: Tk.fullView(made) });
      }
      if (p === '/api/qa/bugs/update') {
        const t = bug(); if (!t) return missing();
        Tk.patch(t, b.patch, { by: b.by }); saveQaData();
        return qaJson(200, { ok: true, bug: Tk.fullView(t) });
      }
      if (p === '/api/qa/bugs/comment') {
        const t = bug(); if (!t) return missing();
        const c = Tk.addComment(t, b); saveQaData();
        return qaJson(200, { ok: true, comment: c, bug: Tk.fullView(t) });
      }
      if (p === '/api/qa/bugs/fix') {
        const t = bug(); if (!t) return missing();
        const c = Tk.addFix(t, b); saveQaData();
        if (bridgeRoutes && bridgeRoutes.verifier) { try { bridgeRoutes.verifier.sweep({ only: t.id, priority: 3 }); } catch (e) { addLog('bridge', 'verifier: ' + e.message, 'warn'); } }
        return qaJson(200, { ok: true, comment: c, bug: Tk.fullView(t) });
      }
      if (p === '/api/qa/bugs/verify') {
        const t = bug(); if (!t) return missing();
        const c = Tk.addVerification(t, { ...b, by: b.by || 'Owner', role: 'Owner', method: 'manual' }); saveQaData();
        return qaJson(200, { ok: true, comment: c, bug: Tk.fullView(t) });
      }
      if (p === '/api/qa/bugs/recheck') {
        const t = bug(); if (!t) return missing();
        const c = Tk.requestRecheck(t, b); saveQaData();
        if (bridgeRoutes && bridgeRoutes.verifier) { try { bridgeRoutes.verifier.sweep({ only: t.id, priority: 3 }); } catch (e) { addLog('bridge', 'verifier: ' + e.message, 'warn'); } }
        return qaJson(200, { ok: true, comment: c, bug: Tk.fullView(t) });
      }
      if (p === '/api/qa/bugs/delete') {
        qaBugs = qaBugs.filter((x) => x.id !== String((b && b.id) || '')); saveQaData();
        return qaJson(200, { ok: true });
      }
      if (p === '/api/qa/regressions/update') {
        const r = qaRegressions.find((x) => x.id === String((b && b.id) || '')); if (!r) return missing();
        if (['suggested', 'started', 'dismissed'].includes(b.status)) r.status = b.status;
        if (typeof b.run === 'string') r.run = b.run.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
        saveQaData();
        return qaJson(200, { ok: true, regression: r });
      }
      return qaJson(404, { ok: false, error: 'Not found' });
    }).catch((e) => qaJson(400, { ok: false, error: e && e.message ? e.message : 'Invalid body' }));
    return;
  }

  // ── BANNER — captured session frame, public read / admin-key write ──
  if (parsedUrl.pathname === '/api/banner' && req.method === 'GET') {
    if (!fs.existsSync(BANNER_FILE)) {
      res.writeHead(404, CORS_HEADERS);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache, must-revalidate', ...CORS_HEADERS });
    fs.createReadStream(BANNER_FILE).pipe(res);
    return;
  }

  if (parsedUrl.pathname === '/api/banner/upload' && req.method === 'POST') {
    if (!isAdmin(req, parsedUrl)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { image } = JSON.parse(body || '{}');
        const match = /^data:image\/png;base64,(.+)$/.exec(image || '');
        if (!match) throw new Error('image must be a base64 PNG data URL');
        fs.writeFileSync(BANNER_FILE, Buffer.from(match[1], 'base64'));
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message || 'Invalid body' }));
      }
    });
    return;
  }

  // ── DEV CONSOLE ROUTES ──────────────────────────────────────
  // Newest first. Only the newest `full` runs carry their per-check results
  // (the infra map needs those for "last job run" on each test); older runs
  // are summaries, which keeps the response small however long the history gets.
  if (parsedUrl.pathname === '/api/autotests/runs' && req.method === 'GET') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit'), 10) || 10, 60);
    const full = Math.min(parseInt(parsedUrl.searchParams.get('full'), 10) || 3, limit);
    let runs = [];
    try {
      if (fs.existsSync(AUTOTEST_RUNS_FILE)) {
        runs = fs.readFileSync(AUTOTEST_RUNS_FILE, 'utf8').split('\n').filter(Boolean).slice(-200)
          .map(line => { try { return JSON.parse(line); } catch (e) { return null; } })
          .filter(Boolean);
      }
    } catch (e) { /* an unreadable history file is "no history", not a 500 */ }
    // Newest first by timestamp, not by file order, so a clock change or a hand-edited file can't misreport "last run".
    runs = runs.sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0)).slice(0, limit)
      .map((run, i) => (i < full ? run : { ...run, results: undefined }));
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ ok: true, runs }));
    return;
  }

  if (parsedUrl.pathname === '/api/devconsole/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ ok: true, githubConfigured: !!DEVCONSOLE_GITHUB_KEY }));
    return;
  }

  // Reads devconsole-log.jsonl (every dispatch/commit this relay has ever
  // made) and hands back the most recent entries, newest first, each
  // annotated with a real GitHub URL so the console can render a clickable
  // history without the client needing to know repo mappings itself.
  if (parsedUrl.pathname === '/api/devconsole/history' && req.method === 'GET') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit'), 10) || 50, 200);
        let lines = [];
        if (fs.existsSync(DEVCONSOLE_LOG_FILE)) {
          lines = fs.readFileSync(DEVCONSOLE_LOG_FILE, 'utf8').split('\n').filter(Boolean);
        }
        const localEvents = lines.slice(-limit).reverse().map(line => {
          let record;
          try { record = JSON.parse(line); } catch (e) { return null; }
          const repo = DEVCONSOLE_REPOS[record.repo];
          if (record.type === 'dispatch' && repo && record.issueNumber) {
            record.url = `https://github.com/${repo}/issues/${record.issueNumber}`;
          } else if (record.type === 'commit' && repo && record.pr) {
            record.url = `https://github.com/${repo}/pull/${record.pr}`;
          }
          return record;
        }).filter(Boolean);

        // Backfill real merges GitHub knows about that the local log
        // doesn't - a fresh host, a cleared log, or one that simply predates
        // a given merge would otherwise make that commit vanish from
        // history entirely rather than just lose its extra local detail
        // (category, the original dispatch transcript).
        const knownPRs = new Set(localEvents.filter(e => e.type === 'commit').map(e => `${e.repo}:${e.pr}`));
        const backfilled = [];
        for (const [repoKey, repo] of Object.entries(DEVCONSOLE_REPOS)) {
          try {
            const merges = await ghListRecentMerges(repo, 10);
            merges.forEach(pr => {
              const key = `${repoKey}:${pr.number}`;
              if (knownPRs.has(key)) return;
              backfilled.push({ type: 'commit', repo: repoKey, pr: pr.number, merged: true, ts: pr.merged_at, url: pr.html_url, title: pr.title, category: null, source: 'github' });
            });
          } catch (e) { /* one repo's fetch failing shouldn't blank the whole history */ }
        }

        const events = localEvents.concat(backfilled)
          .sort((a, b) => new Date(b.ts) - new Date(a.ts))
          .slice(0, limit);

        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, events }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  if (parsedUrl.pathname === '/api/devconsole/dispatch' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const { repo: repoKey, summary, transcript, category, disambiguation } = await readJsonBody(req);
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo) throw new Error(`Unknown repo target: ${repoKey}`);
        if (!DEVCONSOLE_GITHUB_KEY) throw new Error('No GitHub key configured on the host (devconsole-github.key is missing)');
        if (!transcript || !transcript.trim()) throw new Error('Empty transcript');
        const title = (summary || transcript).slice(0, 120);
        // Functional changes carry real behavioral risk that cosmetic ones
        // don't (a bad color choice is a one-click undo; a broken lobby-queue
        // edge case can strand a real visitor) - this extra context asks the
        // agent to actually think about that instead of treating every
        // dispatch the same way.
        const contextNote = category === 'functional'
          ? 'This is a FUNCTIONAL change (behavior/logic, not just visual). Be careful: consider edge cases, avoid breaking existing flows, and call out any behavior change or risk clearly in the PR description.\n\n'
          : '';
        const body = `**Dispatched from the ArchViz Dev Console**\n\n${disambiguationLine(disambiguation)}\n\n${contextNote}${transcript}`;
        const issue = await ghCreateIssue(repo, title, body);
        logDevConsoleEvent({ type: 'dispatch', repo: repoKey, issueNumber: issue.number, title, transcript, category: category || null, disambiguation: disambiguation || null });
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, issueNumber: issue.number, issueUrl: issue.html_url }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  if (parsedUrl.pathname === '/api/devconsole/status' && req.method === 'GET') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const repoKey = parsedUrl.searchParams.get('repo');
        const issueNumber = parsedUrl.searchParams.get('issue');
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo || !issueNumber) throw new Error('repo and issue are required');
        const pr = await ghFindLinkedPR(repo, issueNumber);
        const question = pr ? null : await ghFindQuestion(repo, issueNumber);
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, pr: pr ? { number: pr.number, url: pr.html_url, state: pr.state, draft: pr.pull_request && pr.pull_request.draft } : null, question, issueUrl: `https://github.com/${repo}/issues/${issueNumber}` }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  if (parsedUrl.pathname === '/api/devconsole/diff' && req.method === 'GET') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const repoKey = parsedUrl.searchParams.get('repo');
        const prNumber = parsedUrl.searchParams.get('pr');
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo || !prNumber) throw new Error('repo and pr are required');
        const diff = await ghGetDiff(repo, prNumber);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
        res.end(diff);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  // Security-check dispatches don't open a PR — the routine posts its
  // findings as a comment on the issue instead (see the routine's own
  // system prompt's [SECURITY-CODE]/[SECURITY-INFRA] handling). The console
  // polls this instead of /status for those two dispatch types.
  if (parsedUrl.pathname === '/api/devconsole/comments' && req.method === 'GET') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const repoKey = parsedUrl.searchParams.get('repo');
        const issueNumber = parsedUrl.searchParams.get('issue');
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo || !issueNumber) throw new Error('repo and issue are required');
        const comments = await ghGetComments(repo, issueNumber);
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, comments: comments.map(c => ({ body: c.body, createdAt: c.created_at, author: c.user && c.user.login })) }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  // Answering a ❓ QUESTION comment doesn't reply on the same thread - the
  // webhook trigger only fires on a new issue being opened, and the agent's
  // own comments/PRs post under the same GitHub identity as a human would,
  // so there's no reliable way to tell "the agent's question" apart from "a
  // human's answer" on an issue_comment event without real loop risk.
  // Bundling the original request + question + answer into a fresh issue
  // reuses the exact dispatch path already proven to work, with none of that
  // risk - it just closes the old issue pointing at the new one.
  if (parsedUrl.pathname === '/api/devconsole/answer' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const { repo: repoKey, issue: issueNumber, question, answer, disambiguation, originalTranscript, priorQA } = await readJsonBody(req);
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo || !issueNumber) throw new Error('repo and issue are required');
        if (!answer || !answer.trim()) throw new Error('Empty answer');
        const original = await ghGetIssue(repo, issueNumber);
        const title = `Follow-up: ${original.title}`.slice(0, 120);
        // originalTranscript + priorQA (threaded through the console's own
        // chat state across every round) are strongly preferred over
        // original.body: if this issue is ITSELF already a prior follow-up,
        // its body already contains a full "Original request / Claude
        // asked / Human's answer" block - re-embedding that wholesale on a
        // second or third round would nest and grow with every round
        // instead of staying flat. Listing every round's Q&A explicitly
        // (rather than only the latest one) keeps deeper disambiguation
        // chains from losing context an earlier round already settled.
        // original.body is only a fallback for a resumed session that lost
        // this client-side state (e.g. an old tab that never got the field).
        const rounds = (Array.isArray(priorQA) ? priorQA : []).concat([{ question: question || '(unspecified)', answer }]);
        const qaText = rounds.map((r, i) => `${i + 1}. Q: ${r.question}\n   A: ${r.answer}`).join('\n');
        const body = originalTranscript ? [
          '**Follow-up dispatched from the ArchViz Dev Console — this continues a previous request.**',
          '',
          disambiguationLine(disambiguation),
          '',
          `Original request:\n${originalTranscript}`,
          '',
          'Clarification so far:',
          qaText,
          '',
          'Please proceed with the original request using all of this context.',
        ].join('\n') : [
          '**Follow-up dispatched from the ArchViz Dev Console — this continues a previous request.**',
          '',
          disambiguationLine(disambiguation),
          '',
          `Original request:\n${original.body || ''}`,
          '',
          `Claude asked:\n${question || '(see #' + issueNumber + ')'}`,
          '',
          `Human's answer:\n${answer}`,
          '',
          'Please proceed with the original request using this clarification.',
        ].join('\n');
        const newIssue = await ghCreateIssue(repo, title, body);
        await ghCloseIssue(repo, issueNumber, `Answered — continuing as #${newIssue.number}.`);
        logDevConsoleEvent({ type: 'dispatch', repo: repoKey, issueNumber: newIssue.number, title, transcript: `[follow-up to #${issueNumber}] ${answer}`, disambiguation: disambiguation || null });
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, issueNumber: newIssue.number, issueUrl: newIssue.html_url }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  if (parsedUrl.pathname === '/api/devconsole/commit' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const { repo: repoKey, pr: prNumber, category } = await readJsonBody(req);
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo || !prNumber) throw new Error('repo and pr are required');
        const result = await ghMergePR(repo, prNumber);
        logDevConsoleEvent({ type: 'commit', repo: repoKey, pr: prNumber, merged: result.merged, category: category || null });
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, merged: result.merged }));
        if (result.merged && Tk && FixNote && (repoKey === 'website' || repoKey === 'launcher')) {
          recordMergeFixNotes(repoKey, repo, prNumber, result.sha).catch((e) => addLog('bridge', 'fix notes from PR #' + prNumber + ': ' + e.message, 'warn'));
        }
        if (repoKey === 'launcher') {
          // Pull the merge locally and exit - listener_service.bat's retry
          // loop relaunches this process fresh with the new code, same
          // self-healing pattern already used everywhere else on the host.
          exec('git pull', { cwd: BAT_DIR, timeout: EXEC_TIMEOUT_MS }, () => {
            addLog('lobby', 'Dev Console: launcher repo updated, restarting to pick up the change.', 'info');
            setTimeout(() => process.exit(0), 500);
          });
        }
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  // The Dev Console's Launchers card: restart PC 1 / PC 2 / both ({pc}: 1, 2 or left out), and start the local model on the free PCs.
  // Dev Console key. What they may do, and the limits, are in remote-restart.js.
  if ((parsedUrl.pathname === '/api/devconsole/restart-launchers' || parsedUrl.pathname === '/api/devconsole/start-agents') && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    if (!remote) { res.writeHead(503, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Remote restart is not loaded on this launcher (remote-restart.js).' })); return; }
    readJsonBody(req).then((b) => (parsedUrl.pathname === '/api/devconsole/start-agents' ? remote.startAgents() : remote.restart(b))).then((r) => {
      res.writeHead(r.status, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify(r.body));
    }).catch((e) => { res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 160) })); });
    return;
  }

  // Prepares a revert of an already-merged PR (as a fresh draft PR) so it can
  // go through the exact same review-diff-then-push path as any other
  // change - Undo never pushes straight to main. See ghRevertPR().
  if (parsedUrl.pathname === '/api/devconsole/undo' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    (async () => {
      try {
        const { repo: repoKey, pr: prNumber } = await readJsonBody(req);
        const repo = DEVCONSOLE_REPOS[repoKey];
        if (!repo || !prNumber) throw new Error('repo and pr are required');
        const revertPR = await ghRevertPR(repo, prNumber);
        logDevConsoleEvent({ type: 'undo', repo: repoKey, originalPr: prNumber, pr: revertPR.number });
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, pr: { number: revertPR.number, url: revertPR.url, state: 'open' } }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })();
    return;
  }

  // ── SALES / PROSPECTS API — devconsole-key gated, reads included ──
  if (parsedUrl.pathname === '/api/sales/prospects' && req.method === 'GET') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ prospects }));
    return;
  }

  if (parsedUrl.pathname === '/api/sales/prospects/create' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const prospect = newProspect(JSON.parse(body || '{}'));
        prospects.push(prospect);
        saveSalesData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, prospect }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  // One prospect per line ("Name | Site | Location") — pasting ~40 leads by
  // hand one at a time isn't realistic. Blank fields are fine; fill in later.
  if (parsedUrl.pathname === '/api/sales/prospects/bulk-create' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { lines } = JSON.parse(body || '{}');
        if (!Array.isArray(lines)) throw new Error('lines must be an array');
        const created = lines
          .map(line => {
            const [name, site, location] = String(line).split('|').map(s => (s || '').trim());
            return newProspect({ name, site, location });
          })
          .filter(p => p.name || p.site);
        prospects.push(...created);
        saveSalesData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, count: created.length }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/sales/prospects/update' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { id, patch } = JSON.parse(body || '{}');
        const idx = prospects.findIndex(p => p.id === id);
        if (idx === -1) {
          res.writeHead(404, { 'Content-Type': 'application/json', ...CORS_HEADERS });
          res.end(JSON.stringify({ ok: false, error: 'Not found' }));
          return;
        }
        const allowed = ['name', 'site', 'location', 'contact', 'decisionMaker', 'source', 'status', 'called', 'calledAt', 'scheduledCall', 'demoBuilt', 'fitScore', 'notes'];
        allowed.forEach(key => {
          if (patch && Object.prototype.hasOwnProperty.call(patch, key)) prospects[idx][key] = patch[key];
        });
        prospects[idx].updatedAt = new Date().toISOString();
        saveSalesData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, prospect: prospects[idx] }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/sales/prospects/delete' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { id } = JSON.parse(body || '{}');
        prospects = prospects.filter(p => p.id !== id);
        saveSalesData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  // Spreads every prospect with no call booked yet across the coming work
  // week (Mon-Fri, business-hours slots, capped per day) instead of leaving
  // a flat list with no order to work through.
  if (parsedUrl.pathname === '/api/sales/prospects/distribute' && req.method === 'POST') {
    if (!isDevConsoleAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const opts = JSON.parse(body || '{}');
        const perDay = Number(opts.perDay) > 0 ? Number(opts.perDay) : 6;
        const startHour = 10;
        const targets = prospects.filter(p => !p.scheduledCall && p.status !== 'won' && p.status !== 'lost');

        let cursor = new Date();
        cursor.setHours(0, 0, 0, 0);
        cursor.setDate(cursor.getDate() + 1);
        const isWeekend = d => d.getDay() === 0 || d.getDay() === 6;
        while (isWeekend(cursor)) cursor.setDate(cursor.getDate() + 1);

        let daySlot = 0;
        targets.forEach(p => {
          if (daySlot >= perDay) {
            cursor.setDate(cursor.getDate() + 1);
            while (isWeekend(cursor)) cursor.setDate(cursor.getDate() + 1);
            daySlot = 0;
          }
          const slot = new Date(cursor);
          slot.setHours(startHour + daySlot, 0, 0, 0);
          p.scheduledCall = slot.toISOString();
          p.updatedAt = new Date().toISOString();
          daySlot++;
        });
        saveSalesData();
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: true, scheduled: targets.length }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Invalid body' }));
      }
    });
    return;
  }

  // Serve SSE stream
  if (parsedUrl.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...CORS_HEADERS,
    });
    res.write('retry: 3000\n\n');

    // Send current state immediately on connect
    res.write('event: ps-status\ndata: ' + JSON.stringify({ status: psProcess ? lastPSStatus : 'stopped' }) + '\n\n');
    res.write('event: cf-status\ndata: ' + JSON.stringify({ status: cfProcess ? lastCFStatus : 'stopped', url: tunnelURL }) + '\n\n');
    res.write('event: session-mode\ndata: ' + JSON.stringify({ mode: sessionMode }) + '\n\n');
    if (tunnelURL) {
      res.write('event: cf-status\ndata: ' + JSON.stringify({ status: 'active', url: tunnelURL }) + '\n\n');
    }

    // Send existing logs
    [...psLog, ...cfLog].slice(-30).forEach(entry => {
      res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
    });

    clients.push(res);
    req.on('close', () => { clients = clients.filter(c => c !== res); });
    return;
  }

  // API endpoints
  if (url === '/api/launch-ps' && req.method === 'POST') {
    launchPS().then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/lobby/join' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let lead = {};
      try { lead = JSON.parse(body || '{}'); } catch (e) {}
      const ip = req.socket.remoteAddress || 'unknown';
      const result = joinLobby(lead, ip, req.headers['user-agent']);
      res.writeHead(result.ok ? 200 : 429, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/inquiry' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let data = {};
      try { data = JSON.parse(body || '{}'); } catch (e) {}
      const ip = req.socket.remoteAddress || 'unknown';
      const device = parseUserAgent(req.headers['user-agent']);
      const ok = logInquiry(data.message, ip, device);
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ ok }));
    });
    return;
  }

  if (url === '/api/quote' && req.method === 'POST') {
    let body = '', big = false;
    req.setEncoding('utf8');            // never split a multi-byte character between chunks
    req.on('data', (d) => {
      if (big) return;
      body += d;
      if (body.length > QUOTE_MAX_BODY) {
        big = true; body = '';
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close', ...CORS_HEADERS });
        res.end(JSON.stringify({ ok: false, error: 'Too large' }), () => req.destroy());   // answer first, then drop the connection
      }
    });
    req.on('end', () => {
      if (big) return;
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify(obj)); };
      let raw;
      try { raw = JSON.parse(body || '{}'); } catch (e) { return send(400, { ok: false, error: 'Invalid request' }); }
      const r = sanitizeQuote(raw);
      if (r.bot) return send(200, { ok: true, id: 'q_' + crypto.randomBytes(5).toString('hex') });   // looks like success, stores nothing
      if (r.error) return send(400, { ok: false, error: r.error });
      const visitor = quoteVisitorKey(req), now = Date.now();
      if (!quoteAllowed(visitor, now)) return send(429, { ok: false, error: 'Too many requests. Please try again later or write to us.' });
      try {
        const out = recordQuote(r.q, visitor, parseUserAgent(req.headers['user-agent']));
        quoteStamps.get(visitor).push(now); quoteAllStamps.push(now);
        addLog('quote', 'Quote request ' + out.id + ' (' + r.q.role + (r.q.pilot ? ', pilot' : '') + ')', 'info');
        send(200, { ok: true, id: out.id });
      } catch (e) { send(500, { ok: false, error: 'Could not save your request. Please email us.' }); }
    });
    return;
  }

  // The launcher app's installer: nonce -> Google sign-in (in the browser) -> verified here -> one-time ticket -> file. See "LAUNCHER APP DOWNLOAD".
  if (parsedUrl.pathname === '/api/app/nonce' && req.method === 'POST') {
    req.on('data', () => {});
    req.on('end', () => {
      const now = Date.now(); appSweep(now);
      if (!appAllowed('nonce', quoteVisitorKey(req), APP_LIMIT_NONCE, now) || appNonces.size >= 500) return appJson(res, 429, { ok: false, error: 'Too many requests. Try again later.', code: 'busy' });
      const nonce = crypto.randomBytes(24).toString('hex');
      appNonces.set(nonce, now + APP_NONCE_TTL_MS);
      appJson(res, 200, { ok: true, nonce });
    });
    return;
  }
  if (parsedUrl.pathname === '/api/app/download-ticket' && req.method === 'POST') {
    let body = '', big = false;
    req.setEncoding('utf8');
    req.on('data', (d) => {
      if (big) return;
      body += d;
      if (body.length > APP_MAX_BODY) { big = true; body = ''; res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Too large' }), () => req.destroy()); }
    });
    req.on('end', () => {
      if (big) return;
      (async () => {
        const now = Date.now(); appSweep(now);
        let raw; try { raw = JSON.parse(body || '{}'); } catch (e) { return appJson(res, 400, { ok: false, error: 'Invalid request', code: 'invalid' }); }
        const credential = raw && typeof raw.credential === 'string' ? raw.credential : '', nonce = raw && typeof raw.nonce === 'string' ? raw.nonce : '';
        if (!credential || !nonce) return appJson(res, 400, { ok: false, error: 'Missing credential', code: 'invalid' });
        if (!appAllowed('ticket', quoteVisitorKey(req), APP_LIMIT_TICKET, now)) return appJson(res, 429, { ok: false, error: 'Too many attempts. Try again later.', code: 'busy' });
        const expiry = appNonces.get(nonce); appNonces.delete(nonce);              // one use, whatever happens next
        if (!expiry || expiry <= now) return appJson(res, 401, { ok: false, error: 'That sign-in expired. Try again.', code: 'bad_nonce' });
        try { await verifyAppToken(credential, nonce); }
        catch (e) { const wrong = e.code === 'wrong_account'; return appJson(res, wrong ? 403 : 401, { ok: false, error: wrong ? 'This download is for the owner only.' : 'That sign-in could not be verified. Try again.', code: e.code || 'invalid' }); }
        const inst = appInstaller();
        if (!inst) return appJson(res, 404, { ok: false, error: 'The installer is not on this host yet.', code: 'no_installer' });
        const ticket = crypto.randomBytes(16).toString('hex');
        appTickets.set(ticket, now + APP_TICKET_TTL_MS);
        addLog('app', 'Launcher installer ticket issued (' + inst.name + ')', 'info');
        appJson(res, 200, { ok: true, url: '/api/app/download?t=' + ticket, file: inst.name, size: inst.size, version: inst.version });
      })().catch(() => appJson(res, 500, { ok: false, error: 'Something went wrong on our side.', code: 'error' }));
    });
    return;
  }
  if (parsedUrl.pathname === '/api/app/download' && req.method === 'GET') {
    const now = Date.now(); appSweep(now);
    const t = parsedUrl.searchParams.get('t') || '';
    const valid = /^[0-9a-f]{32}$/.test(t) && (appTickets.get(t) || 0) > now;
    appTickets.delete(t);                                                           // a ticket works once
    const inst = valid ? appInstaller() : null;
    if (!inst) { res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', ...CORS_HEADERS }); return res.end('Not found'); }
    addLog('app', 'Launcher installer downloaded (' + inst.name + ')', 'info');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': inst.size, 'Content-Disposition': 'attachment; filename="' + inst.name + '"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...CORS_HEADERS });
    const stream = fs.createReadStream(inst.full);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  if (parsedUrl.pathname === '/api/lobby/status' && req.method === 'GET') {
    const id = parsedUrl.searchParams.get('id') || '';
    const status = lobbyStatusFor(id);
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify(status || { state: 'unknown' }));
    return;
  }

  if (url === '/api/lobby/confirm' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let id = '';
      try { id = JSON.parse(body || '{}').id || ''; } catch (e) {}
      const result = confirmTurn(id);
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/lobby/leave' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let id = '';
      try { id = JSON.parse(body || '{}').id || ''; } catch (e) {}
      const result = leaveLobby(id);
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/room/join' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let name = '';
      try { name = JSON.parse(body || '{}').name || ''; } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(roomJoin(name)));
    });
    return;
  }

  if (url === '/api/room/heartbeat' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let id = '';
      try { id = JSON.parse(body || '{}').id || ''; } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(roomHeartbeat(id)));
    });
    return;
  }

  if (url === '/api/room/leave' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let id = '';
      try { id = JSON.parse(body || '{}').id || ''; } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(roomLeave(id)));
    });
    return;
  }

  if (url === '/api/room/raise-hand' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let id = '', raised = true;
      try { const b = JSON.parse(body || '{}'); id = b.id || ''; raised = b.raised !== false; } catch (e) {}
      const result = roomRaiseHand(id, raised);
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/room/grant-control' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let granterId = '', targetId = '';
      try { const b = JSON.parse(body || '{}'); granterId = b.granterId || ''; targetId = b.targetId || ''; } catch (e) {}
      const result = roomGrantControl(granterId, targetId);
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/room/release-control' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let id = '';
      try { id = JSON.parse(body || '{}').id || ''; } catch (e) {}
      const result = roomReleaseControl(id);
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/room/state' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify(roomState()));
    return;
  }

  if (url === '/api/launch-cf' && req.method === 'POST') {
    launchCF().then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/stop-ps' && req.method === 'POST') {
    stopPS().then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/stop-cf' && req.method === 'POST') {
    stopCF().then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/session-mode' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ mode: sessionMode }));
    return;
  }

  if (url === '/api/session-mode/set' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let mode = '';
      try { mode = JSON.parse(body || '{}').mode || ''; } catch (e) {}
      const result = setSessionMode(mode);
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/force-reset' && req.method === 'POST') {
    forceReset().then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (url === '/api/set-url' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { url: u } = JSON.parse(body);
        if (u && u.includes('trycloudflare')) {
          tunnelURL = u.trim();
          broadcast('cf-status', { status: 'active', url: tunnelURL });
          addLog('cf', 'Tunnel URL set: ' + tunnelURL, 'ok');
        }
      } catch(e) {}
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url === '/api/stop-all' && req.method === 'POST') {
    // This used to also kill launcher-server.js itself 2 seconds after
    // responding — meaning the UI would show "ready to launch" right as the
    // entire backend was about to disappear, so the next Launch click hit a
    // dead server. Stop All now does exactly what its name says: stop the
    // stream and tunnel, nothing else. The admin server stays up so
    // launch/stop can be repeated indefinitely in one session. To actually
    // shut the launcher down, close its terminal window or Ctrl+C it.
    Promise.all([stopPS(), stopCF()]).then(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url === '/api/tunnel-url') {
    const os = require('os');
    const logFile = path.join(os.tmpdir(), 'archviz_cf_log.txt');
    let foundURL = tunnelURL;
    if (!foundURL && fs.existsSync(logFile)) {
      try {
        const data = fs.readFileSync(logFile, 'utf8');
        const match = data.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match) foundURL = match[0];
      } catch(e) {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ url: foundURL }));
    return;
  }

  if (url === '/api/api-tunnel-url') {
    // Returns the URL of the launcher API tunnel (port 3000 tunnel)
    // so the landing page can auto-discover it if needed
    const os = require('os');
    const apiLogFile = path.join(os.tmpdir(), 'archviz_cf_api_log.txt');
    let apiURL = '';
    if (fs.existsSync(apiLogFile)) {
      try {
        const data = fs.readFileSync(apiLogFile, 'utf8');
        const match = data.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match) apiURL = match[0];
      } catch(e) {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ url: apiURL }));
    return;
  }

  // The panel's Update & restart: how far behind this process is, and the action. Both need the admin key (ADMIN_ROUTES).
  if (parsedUrl.pathname === '/api/update/status' && req.method === 'GET') {          // pathname, not url: the panel asks with ?fresh=1
    if (!updater) { res.writeHead(503, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'The updater is not loaded on this host (updater.js).' })); return; }
    updater.check({ fresh: parsedUrl.searchParams.get('fresh') === '1' }).then((info) => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ ...info, busy: info.ok ? updateBusy() : null }));
    }).catch((e) => { res.writeHead(500, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 160) })); });
    return;
  }
  // The G741 app's About section and its own "Install updates": the newest app installer on this host (G741Launcher\dist), as its version, size and
  // build time only (admin key, ADMIN_ROUTES). The file itself is never handed out here: only after the owner's Google sign-in (/api/app/download-ticket).
  if (parsedUrl.pathname === '/api/update/app' && req.method === 'GET') {
    const inst = appInstaller();
    if (!inst) { res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, code: 'no_installer', error: 'No G741 app installer on this host yet (G741Launcher\\dist).' })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS });
    res.end(JSON.stringify({ ok: true, version: inst.version, size: inst.size, builtAt: inst.builtAt }));
    return;
  }
  if (parsedUrl.pathname === '/api/update/apply' && req.method === 'POST') {
    if (!updater) { res.writeHead(503, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'The updater is not loaded on this host (updater.js).' })); return; }
    readJsonBody(req).then((b) => updater.apply({ force: !!b && b.force === true, restart: !b || b.restart !== false })).then((r) => {
      res.writeHead(r.ok ? 200 : r.busy ? 409 : 400, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify(r));
    }).catch((e) => { res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 160) })); });
    return;
  }

  // The terminals' logs (logs.js). /api/logs is for the G741 app's Logs tab (admin key, on ADMIN_ROUTES above): a session, a type or view, words,
  // and a cursor to follow it live. /api/qa/logs is for the QA console's "Get logs" on a run case (QA key): every line in a time window.
  if ((parsedUrl.pathname === '/api/logs' || parsedUrl.pathname === '/api/qa/logs') && req.method === 'GET') {
    const qaRoute = parsedUrl.pathname === '/api/qa/logs';
    if (qaRoute && !isQaAuthed(req)) { res.writeHead(401, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'Unauthorized' })); return; }
    if (!logs) { res.writeHead(503, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: 'The log reader is not loaded on this launcher (logs.js).' })); return; }
    const params = Object.fromEntries(parsedUrl.searchParams);
    (qaRoute ? logs.qa(params) : logs.query(params)).then((r) => {
      res.writeHead(r.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS }); res.end(JSON.stringify(r.body));
    }).catch((e) => { res.writeHead(500, { 'Content-Type': 'application/json', ...CORS_HEADERS }); res.end(JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 160) })); });
    return;
  }

  if (url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({
      ps: lastPSStatus,
      cf: lastCFStatus,
      tunnelURL,
      roomCount: room.participants.size,
      sessionMode,
      hostName: HOST_NAME
    }));
    return;
  }

  // Serve launcher UI — LOCAL ACCESS ONLY. This page embeds the real
  // ADMIN_KEY directly in its HTML/JS source. This same server is tunneled
  // publicly as api.g-741studio.com, and this route had no gate at all: any
  // visitor could load it over the public tunnel, view-source, and get full
  // admin control (stop-all, force-reset, tunnel management). Cloudflare
  // stamps every request that actually traversed its edge with a `cf-ray`
  // header — a direct local request never has one — so that's used here to
  // block the admin page specifically from the public path while leaving
  // local access (how you actually use this panel) completely unaffected.
  if (url === '/' || url === '/index.html') {
    if (req.headers['cf-ray']) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const uiPath = path.join(BAT_DIR, 'launcher-client.html');
    if (fs.existsSync(uiPath)) {
      const html = fs.readFileSync(uiPath, 'utf8').replace('__ADMIN_KEY__', ADMIN_KEY);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end('launcher-client.html not found — place it next to launcher-server.js');
    }
    return;
  }

  // With the CORS headers on purpose: a route this build does not have (an old launcher, a bridge that failed to load) must reach a page as a 404 it can explain,
  // not as a blocked response that every page reports as "can't reach the launcher API".
  res.writeHead(404, { 'Content-Type': 'text/plain', ...CORS_HEADERS });
  res.end('Not found');
});

// If the port cannot be taken (the previous process still holds it for a moment after a restart), exit: listener_service.bat relaunches in 5 seconds and tries again.
// Left to the catch-all below, the process stayed alive with nothing listening - a launcher that looked up and answered nobody (the API returned 503 until it was killed by hand).
server.on('error', (err) => {
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    console.error('[Server] Cannot listen on port ' + PORT + ' (' + err.code + '): exiting so the watchdog starts it again.');
    setTimeout(() => process.exit(1), 500);
  } else console.error('[Server] Server error:', err && err.message);
});

// Local control port (127.0.0.1:3010, not routed by the tunnel): stream controls for processes on this PC without the
// admin key, e.g. `node launcherctl.js status`. Accepted requests go to the same handler as port 3000.
const { createLocalControlServer, LOCAL_CONTROL_PORT } = require('./local-control');
createLocalControlServer((req, res) => server.emit('request', req, res), { log: (m) => console.log('[Local control] ' + m) });

server.listen(PORT, () => {
  console.log('');
  console.log('  ArchViz Stream Launcher');
  console.log('  ---------------------------------');
  console.log('  Open: http://localhost:' + PORT);
  console.log('  Press Ctrl+C to stop');
  console.log('');
});

// Prevent unhandled errors from crashing the server
process.on('uncaughtException', err => {
  console.error('[Server] Uncaught error (non-fatal):', err.message);
});
process.on('unhandledRejection', err => {
  console.error('[Server] Unhandled rejection (non-fatal):', err);
});

process.on('SIGINT', async () => {
  // Now that stopPS/stopCF are async and actually verify the kill, awaiting
  // them here matters — exiting immediately used to race the taskkill calls,
  // sometimes leaving Wilbur or UE5 orphaned on Ctrl+C.
  await Promise.all([stopPS(), stopCF()]);
  process.exit(0);
});

// Keep Node alive regardless of child process state
setInterval(() => {}, 1000 * 60 * 60);
