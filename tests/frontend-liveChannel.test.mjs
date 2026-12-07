// Pins the page's live socket (frontend/src/lib/liveChannel.js): the URL is
// `api/live` under the page's base, ws or wss by its scheme, and by default the
// base is the document's; text frames reach
// the handlers of their `type` only when they are a JSON object with a string
// type; binary frames reach the audio handlers; send and sendAudio write only
// while open; a dropped socket re-opens after a delay that doubles up to the cap
// and resets on an open; a superseded socket's events are ignored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveChannel, liveUrl } from '../frontend/src/lib/liveChannel.js';

function fakeEnv() {
  const sockets = [];
  class FakeWs {
    constructor(url) { this.url = url; this.sent = []; this.listeners = {}; sockets.push(this); }
    addEventListener(name, fn) { (this.listeners[name] ??= []).push(fn); }
    emit(name, ev = {}) { for (const fn of this.listeners[name] ?? []) fn(ev); }
    send(data) { this.sent.push(data); }
  }
  const pending = [];
  const timers = {
    setTimeout: (fn, ms) => { const t = { fn, ms }; pending.push(t); return t; },
    clearTimeout: (t) => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); },
  };
  const fire = () => { const t = pending.shift(); t.fn(); return t.ms; };
  return { sockets, FakeWs, timers, pending, fire };
}

function setup(opts = {}) {
  const env = fakeEnv();
  const channel = createLiveChannel({ url: 'ws://h/p/api/live', WebSocketImpl: env.FakeWs, timers: env.timers, retryMs: 100, maxRetryMs: 500, ...opts });
  const states = [];
  channel.onState((s) => states.push(s));
  return { ...env, channel, states };
}

test('the URL is api/live under the page base, ws for http and wss for https', () => {
  assert.equal(liveUrl('http://127.0.0.1:5000/plugins/code-live/'), 'ws://127.0.0.1:5000/plugins/code-live/api/live');
  assert.equal(liveUrl('https://host.example/plugins/code-live/index.html'), 'wss://host.example/plugins/code-live/api/live');
});

test("by default the socket opens on api/live under the document's base URI", (t) => {
  const had = Object.hasOwn(globalThis, 'document');
  const prev = globalThis.document;
  globalThis.document = { baseURI: 'https://cc.example/p/plugins/code-live/' };
  t.after(() => { if (had) globalThis.document = prev; else delete globalThis.document; });
  const { sockets, FakeWs, timers } = fakeEnv();
  createLiveChannel({ WebSocketImpl: FakeWs, timers });
  assert.deepEqual(sockets.map((s) => s.url), ['wss://cc.example/p/plugins/code-live/api/live']);
});

test('text frames reach the handlers of their type; malformed ones reach none', () => {
  const { sockets, channel } = setup();
  const got = [];
  channel.on('state', (f) => got.push(['state', f]));
  channel.on('error', (f) => got.push(['error', f]));
  const ws = sockets[0];
  ws.emit('open');
  for (const data of ['{nope', 'null', '[1]', '"x"', '{"type":5}', '{}']) ws.emit('message', { data });
  ws.emit('message', { data: JSON.stringify({ type: 'state', session: null }) });
  ws.emit('message', { data: JSON.stringify({ type: 'error', code: 'X' }) });
  ws.emit('message', { data: JSON.stringify({ type: 'other' }) });
  assert.deepEqual(got, [['state', { type: 'state', session: null }], ['error', { type: 'error', code: 'X' }]]);
});

test('binary frames reach the audio handlers only', () => {
  const { sockets, channel } = setup();
  const audio = [];
  const text = [];
  channel.onAudio((b) => audio.push(b));
  channel.on('audio', (f) => text.push(f));
  sockets[0].emit('open');
  const buf = new ArrayBuffer(4);
  sockets[0].emit('message', { data: buf });
  sockets[0].emit('message', { data: new Uint8Array(4) });
  assert.deepEqual([audio.length, audio[0] === buf, text.length], [1, true, 0]);
});

test('send and sendAudio write only while open', () => {
  const { sockets, channel } = setup();
  const ws = sockets[0];
  assert.equal(ws.binaryType, 'arraybuffer');
  assert.equal(channel.send({ type: 'start', model: 'm' }), false);
  channel.sendAudio(new Int16Array([1]));
  assert.equal(ws.sent.length, 0);
  ws.emit('open');
  assert.equal(channel.send({ type: 'start', model: 'm' }), true);
  const pcm = new Int16Array([1, -2, 3]).subarray(1);
  channel.sendAudio(pcm);
  assert.equal(ws.sent[0], '{"type":"start","model":"m"}');
  assert.deepEqual([...new Int16Array(ws.sent[1].slice().buffer)], [-2, 3], 'only the view, not its whole buffer');
  ws.emit('close');
  assert.equal(channel.send({ type: 'stop' }), false);
  assert.equal(ws.sent.length, 2);
});

test('a dropped socket re-opens with a doubling delay up to the cap, reset by an open', () => {
  const { sockets, channel, states, pending, fire } = setup();
  assert.equal(channel.state, 'connecting');
  sockets[0].emit('open');
  const delays = [];
  for (let i = 0; i < 5; i++) {
    sockets.at(-1).emit('close');
    delays.push(fire());
  }
  assert.deepEqual(delays, [100, 200, 400, 500, 500]);
  assert.equal(sockets.length, 6);
  assert.equal(sockets[5].url, 'ws://h/p/api/live');
  sockets[5].emit('open');
  sockets[5].emit('close');
  assert.equal(fire(), 100, 'an open resets the delay');
  assert.equal(pending.length, 0);
  assert.deepEqual(states.slice(0, 4), ['open', 'down', 'connecting', 'down']);
  assert.equal(channel.state, 'connecting');
});

test("a superseded socket's events are ignored", () => {
  const { sockets, channel, states, fire } = setup();
  const got = [];
  channel.on('state', (f) => got.push(f));
  const old = sockets[0];
  old.emit('open');
  old.emit('close');
  fire();
  const before = states.length;
  old.emit('message', { data: JSON.stringify({ type: 'state' }) });
  old.emit('open');
  old.emit('close');
  assert.deepEqual([got.length, states.length, sockets.length], [0, before, 2]);
});
