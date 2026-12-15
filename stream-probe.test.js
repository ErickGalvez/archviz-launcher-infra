#!/usr/bin/env node
'use strict';
// Tests for the UE5 readiness probe (stream-probe.js) with a fake Wilbur WebSocket.
//   node stream-probe.test.js
const assert = require('assert');
const { probeOnce, waitUntilReady } = require('./stream-probe');

// Fake Wilbur: `streamerAfter` ms until a streamer is listed, `offerAfter` ms from subscribe to offer (null = never).
function fakeWilbur({ streamerAfter = 0, offerAfter = 10, refuse = false } = {}) {
  const born = Date.now();
  const log = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      setTimeout(() => (refuse ? this.onerror && this.onerror({}) : this.onopen && this.onopen()), 1);
    }
    send(s) {
      const m = JSON.parse(s); log.push(m.type);
      if (m.type === 'listStreamers') {
        const ids = Date.now() - born >= streamerAfter ? ['DefaultStreamer'] : [];
        setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ type: 'streamerList', ids }) }), 1);
      }
      if (m.type === 'subscribe' && offerAfter !== null) {
        setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ type: 'offer', sdp: 'v=0' }) }), offerAfter);
      }
    }
    close() { this.closed = true; log.push('close'); }
  }
  return { FakeWS, log };
}

(async () => {
  let w = fakeWilbur();
  let r = await probeOnce({ WS: w.FakeWS, timeoutMs: 1000 });
  assert.strictEqual(r.ready, true); assert.strictEqual(r.streamerId, 'DefaultStreamer');
  assert.deepStrictEqual(w.log, ['listStreamers', 'subscribe', 'close']);

  w = fakeWilbur({ offerAfter: null });                 // streamer listed but still loading: no offer
  r = await probeOnce({ WS: w.FakeWS, timeoutMs: 200 });
  assert.strictEqual(r.ready, false); assert.strictEqual(r.stage, 'offer');

  w = fakeWilbur({ streamerAfter: 1500 });              // UE5 not yet connected to Wilbur: keeps asking
  r = await probeOnce({ WS: w.FakeWS, timeoutMs: 3000 });
  assert.strictEqual(r.ready, true); assert.ok(w.log.filter((t) => t === 'listStreamers').length >= 2);

  w = fakeWilbur({ refuse: true });                     // Wilbur down
  r = await probeOnce({ WS: w.FakeWS, timeoutMs: 500 });
  assert.strictEqual(r.ready, false); assert.strictEqual(r.stage, 'connect');

  w = fakeWilbur({ offerAfter: null });                 // never ready: gives up after totalMs
  r = await waitUntilReady({ WS: w.FakeWS, totalMs: 400, everyMs: 50, probeTimeoutMs: 100 });
  assert.strictEqual(r.ready, false); assert.ok(r.attempts >= 2);

  let n = 0;                                            // cancelled when the launch is torn down
  r = await waitUntilReady({ WS: fakeWilbur({ offerAfter: null }).FakeWS, totalMs: 5000, everyMs: 10, probeTimeoutMs: 50, isCancelled: () => ++n > 2 });
  assert.strictEqual(r.cancelled, true);

  console.log('stream-probe: all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
