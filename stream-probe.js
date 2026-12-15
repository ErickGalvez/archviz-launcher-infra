'use strict';
// Stream readiness probe: is UE5 actually able to stream yet?
//
// Why: the launcher used to call the stream "live" as soon as a TCP connect to 127.0.0.1:8888 worked. 8888 is Wilbur's
// own streamer port, which listens the moment Wilbur starts, so "live" fired before UE5 had even connected. On a cold
// start UE5 then spends ~30-60 s loading (map, ArcGIS, shaders) before it can answer a viewer with a WebRTC offer, and
// the first visitor sat on a black player until their connection timed out (log 2026-12-15 15:03: subscribe 15:03:51,
// offer 15:04:22). The second launch, warm, answered in 55 ms - hence "the first connection always times out".
//
// What it does: connects to Wilbur as a player (ws://127.0.0.1:<port>), asks for the streamer list, subscribes to the
// first streamer and waits for UE5's offer. An offer means the streamer is truly ready. It never answers the offer; it
// closes the socket, which Wilbur reports to UE5 as playerDisconnected (UE5 drops that peer).
//
// probeOnce({port, timeoutMs}) -> Promise<{ready, stage, ms, streamerId?}>   (never rejects)
// waitUntilReady({port, totalMs, everyMs, onAttempt, isCancelled}) -> Promise<{ready, attempts, ms, last}>

function probeOnce({ port = 80, host = '127.0.0.1', timeoutMs = 8000, WS = globalThis.WebSocket } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let stage = 'connect';
    let ws;
    let done = false;
    const finish = (ready, extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(listTimer);
      try { ws && ws.close(); } catch (e) {}
      resolve({ ready, stage, ms: Date.now() - t0, ...extra });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    let listTimer = null;
    if (typeof WS !== 'function') { stage = 'no_websocket'; return finish(false); }
    try { ws = new WS(`ws://${host}:${port}/`); } catch (e) { return finish(false, { error: e.message }); }
    const send = (o) => { try { ws.send(JSON.stringify(o)); } catch (e) {} };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
    ws.onopen = () => {
      stage = 'list';
      send({ type: 'listStreamers' });
      listTimer = setInterval(() => send({ type: 'listStreamers' }), 1000);   // UE5 may connect to Wilbur a bit later
    };
    let streamerId = null;
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch (e) { return; }
      if (m.type === 'streamerList' && !streamerId && Array.isArray(m.ids) && m.ids.length) {
        clearInterval(listTimer);
        streamerId = m.ids[0];
        stage = 'offer';
        send({ type: 'subscribe', streamerId });
      } else if (m.type === 'offer') {
        finish(true, { streamerId });
      }
    };
  });
}

async function waitUntilReady({ port = 80, totalMs = 240000, everyMs = 2000, probeTimeoutMs = 15000, onAttempt = () => {}, isCancelled = () => false, WS } = {}) {
  const t0 = Date.now();
  let attempts = 0;
  let last = null;
  while (Date.now() - t0 < totalMs) {
    if (isCancelled()) return { ready: false, cancelled: true, attempts, ms: Date.now() - t0, last };
    attempts++;
    last = await probeOnce({ port, timeoutMs: Math.min(probeTimeoutMs, Math.max(1000, totalMs - (Date.now() - t0))), WS });
    onAttempt(attempts, last);
    if (last.ready) return { ready: true, attempts, ms: Date.now() - t0, last };
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return { ready: false, attempts, ms: Date.now() - t0, last };
}

module.exports = { probeOnce, waitUntilReady };
