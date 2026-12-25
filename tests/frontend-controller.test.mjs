// Pins the page controller against injected browser fakes and a fake live
// socket: Start creates and resumes the AudioContext inside the click, sends the
// selected model and is pending until the session arrives; SESSION_RUNNING
// opens the takeover confirmation, which sends the session and epoch it shows
// and follows a newer epoch until confirmed; the mic captures and PCM goes out
// only while this page controls a live session; model audio plays only on the
// controller; losing control silences the page synchronously; a dropped socket
// silences the page and, on reconnect, takes back the session it controlled
// without a prompt only where the epoch shows that no other device's control
// can be displaced, sending a refused reclaim again when the step to the next
// `state` still shows that (keeping a mic pause: the reclaim sends
// keepPause:true), and not after a Stop that went unanswered; Stop and the mic
// toggle come only from the controller; errors and endings land in the store
// and the transcript; one EventSource feeds the host link and conductor
// updates. The reclaim is also run against the real live hub, so the page and
// the backend agree on the rule, frame order included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAppController } from '../frontend/src/lib/controller.js';
import { settingsLocked, micButtonView } from '../frontend/src/lib/controls.js';
import { createLiveHub } from '../src/liveHub.js';
import { MODELS as HUB_MODELS } from '../src/models.js';

const tick = () => new Promise((r) => setImmediate(r));
const entriesOf = (tr) => tr.getIds().map((id) => tr.getEntry(id));
async function until(fn, what) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await tick(); }
  throw new Error(`timed out waiting for ${what}`);
}

const MODELS = [{ id: 'm1', label: 'One' }, { id: 'm2', label: 'Two', hint: 'slow' }];

function fakeEnv({ routes = {}, gum } = {}) {
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const base = {
    'GET api/models': () => json(200, { models: MODELS }),
    'GET api/settings': () => json(200, { apiKey: { set: true, tail: 'abcd' }, voice: null, customPrompt: '', customPromptMax: 100 }),
    'GET api/voices': () => json(200, { voices: [] }),
    ...routes,
  };
  const fetches = [];
  const fetchImpl = async (url, init) => {
    const key = `${init.method} ${url}`;
    fetches.push(key);
    return (base[key] ?? (() => json(404, { error: 'not found' })))();
  };

  const sockets = [];
  class FakeSocket {
    listeners = {};
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
    emit(t, ev = {}) { for (const fn of this.listeners[t] ?? []) fn(ev); }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
    open() { this.emit('open'); }
    server(frame) { this.emit('message', { data: JSON.stringify(frame) }); }
    binary(buf) { this.emit('message', { data: buf }); }
    drop() { this.emit('close', { code: 1006 }); }
    frames() { return this.sent.filter((m) => !(m instanceof Uint8Array)); }
    audio() { return this.sent.filter((m) => m instanceof Uint8Array); }
  }
  const retries = [];
  const channelTimers = { setTimeout: (fn) => { retries.push(fn); return fn; }, clearTimeout: () => {} };

  const eventSources = [];
  class FakeEventSource {
    listeners = {};
    constructor(url) { this.url = url; eventSources.push(this); }
    addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
    emit(t, data) { for (const fn of this.listeners[t] ?? []) fn({ data: JSON.stringify(data), lastEventId: '' }); }
    close() {}
  }

  const contexts = [];
  const sources = [];
  class FakeAudioContext {
    sampleRate = 16000;
    currentTime = 0;
    resumes = 0;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    constructor() { contexts.push(this); }
    async resume() { this.resumes++; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createBuffer(channels, length, rate) {
      const data = new Float32Array(length);
      return { channels, length, rate, duration: length / rate, getChannelData: () => data };
    }
    createBufferSource() {
      const src = { buffer: null, stopped: false, onended: null, connect() {}, start(at) { this.startedAt = at; }, stop() { this.stopped = true; } };
      sources.push(src);
      return src;
    }
  }
  const nodes = [];
  class FakeNode { port = {}; constructor() { nodes.push(this); } connect() {} disconnect() {} }
  const tracks = [];
  const mediaDevices = {
    getUserMedia: (c) => {
      if (gum) return gum(c);
      const track = { stopped: false, stop() { this.stopped = true; } };
      tracks.push(track);
      return Promise.resolve({ getTracks: () => [track] });
    },
  };
  const env = { fetchImpl, WebSocketImpl: FakeSocket, EventSourceImpl: FakeEventSource, AudioContextImpl: FakeAudioContext, AudioWorkletNodeImpl: FakeNode, mediaDevices, liveUrl: 'ws://h/api/live', channelTimers };
  return { env, fetches, sockets, retries, eventSources, contexts, sources, nodes, tracks };
}

const session = (patch = {}) => ({ id: 's1', model: 'm1', phase: 'live', hasController: true, epoch: 1, micPaused: false, startedAt: 0, graceRemainingMs: null, ...patch });

async function build(opts) {
  const f = fakeEnv(opts);
  const c = createAppController(f.env);
  await until(() => c.store.get().models.length > 0 || c.store.get().modelsError, 'models');
  await until(() => c.settings.store.get().settled, 'settings');
  const ws = () => f.sockets.at(-1);
  // The backend's frames to this page, sent the way the hub sends them.
  const state = (s, role = 'viewer') => ws().server({ type: 'state', session: s, role });
  const open = (s = null, role) => { ws().open(); state(s, role); };
  return { c, ...f, ws, state, open, get: () => c.store.get() };
}

// This page starts a session and becomes its live controller with a running mic.
async function control(t, patch = {}) {
  t.open();
  t.c.start();
  t.state(session(patch), 'controller');
  await until(() => t.nodes.length > 0 && t.nodes.at(-1).port.onmessage, 'mic started');
}

const micChunk = (t) => t.nodes.at(-1).port.onmessage({ data: new Float32Array(1600).fill(0.5) }); // 100 ms at 16 kHz
const modelAudio = (t) => t.ws().binary(new Int16Array(2400).buffer); // 100 ms at 24 kHz

test('Start creates and resumes the AudioContext in the click, sends the selected model and is pending until the session arrives', async () => {
  const t = await build();
  t.open();
  t.c.setModel('m2');
  t.c.start();
  assert.deepEqual([t.contexts.length, t.contexts[0].resumes], [1, 1], 'created and resumed synchronously, inside the click');
  assert.deepEqual(t.ws().frames(), [{ type: 'start', model: 'm2' }]);
  assert.equal(t.get().pending, 'start');
  t.c.start();
  assert.equal(t.ws().frames().length, 1, 'a second click while pending sends nothing');
  t.state(session({ model: 'm2', phase: 'starting' }), 'controller');
  assert.deepEqual([t.get().pending, t.get().role, t.get().session.model], [null, 'controller', 'm2']);
});

test('Start sends nothing while the channel is not open or a session exists; the first model is selected once loaded', async () => {
  const t = await build();
  assert.equal(t.get().modelId, 'm1');
  assert.equal(t.get().channel, 'connecting');
  t.c.start();
  t.open(session());
  t.c.start();
  assert.deepEqual([t.ws().frames(), t.get().pending], [[], null]);
});

test('the store follows state frames: session, role and pause; settings lock while any session exists', async () => {
  const t = await build();
  t.open();
  const seen = [];
  t.c.store.subscribe(() => seen.push(t.get().session));
  t.state(session({ micPaused: true }));
  assert.deepEqual([t.get().role, t.get().micPaused], ['viewer', true]);
  t.state(session({ epoch: 2 }), 'controller');
  assert.deepEqual([t.get().role, t.get().micPaused], ['controller', false]);
  t.state(null);
  assert.deepEqual([t.get().session, t.get().role], [null, 'viewer']);
  assert.deepEqual(seen.map(settingsLocked), [true, true, false]);
});

test('SESSION_RUNNING opens the confirmation for that session; Cancel closes it; Take over on a viewer opens it', async () => {
  const t = await build();
  t.open();
  t.c.start();
  t.ws().server({ type: 'error', code: 'SESSION_RUNNING', message: 'running', sessionId: 's1', epoch: 3 });
  assert.deepEqual([t.get().pending, t.get().confirm], [null, { sessionId: 's1', epoch: 3 }]);
  t.c.cancelTakeover();
  assert.equal(t.get().confirm, null);
  t.state(session({ epoch: 4 }));
  t.c.requestTakeover();
  assert.deepEqual(t.get().confirm, { sessionId: 's1', epoch: 4 });
  assert.deepEqual(t.ws().frames(), [{ type: 'start', model: 'm1' }], 'opening the confirmation sends nothing');
});

test('the confirm panel sends the epoch it showed', async () => {
  const t = await build();
  t.open(session({ epoch: 3 }));
  t.c.requestTakeover();
  t.state(session({ epoch: 4, hasController: false }));
  assert.deepEqual(t.get().confirm, { sessionId: 's1', epoch: 4 }, 'a newer epoch before confirming updates the panel');
  t.c.confirmTakeover();
  assert.deepEqual(t.ws().frames(), [{ type: 'takeover', sessionId: 's1', epoch: 4 }]);
  assert.deepEqual([t.get().confirm, t.get().pending], [null, 'takeover']);
  assert.equal(t.contexts.length, 1, 'the confirming click creates the AudioContext');
  t.state(session({ epoch: 5 }));
  assert.deepEqual([t.ws().frames().length, t.get().pending], [1, 'takeover'], 'a newer epoch after confirming sends nothing more');
  t.ws().server({ type: 'error', code: 'STALE_TAKEOVER', message: 'stale' });
  assert.equal(t.get().pending, null);
  assert.equal(entriesOf(t.c.transcript).at(-1).body, 'Another device took control first.');

  t.c.requestTakeover();
  t.state(session({ id: 's2', epoch: 1 }));
  assert.equal(t.get().confirm, null, 'another session closes the panel');
  t.c.requestTakeover();
  t.state(null);
  assert.equal(t.get().confirm, null, 'the session ending closes the panel');
});

test('only the controller of a live session captures the mic and sends PCM; a pause or a starting phase sends none; reconnecting keeps sending', async () => {
  const t = await build();
  t.open(session());
  await tick();
  assert.equal(t.nodes.length, 0, 'a viewer opens no microphone');
  t.c.requestTakeover();
  t.c.confirmTakeover();
  t.state(session({ epoch: 2, phase: 'starting' }), 'controller');
  await tick();
  assert.equal(t.nodes.length, 0, 'no capture before Gemini is live');
  t.state(session({ epoch: 2 }), 'controller');
  await until(() => t.nodes.length === 1 && t.nodes[0].port.onmessage, 'mic started');
  micChunk(t);
  const sent = t.ws().audio();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].byteLength, 3200, '100 ms of 16 kHz PCM16');
  t.state(session({ epoch: 2, micPaused: true }), 'controller');
  micChunk(t);
  t.state(session({ epoch: 2, phase: 'reconnecting' }), 'controller');
  micChunk(t);
  assert.equal(t.ws().audio().length, 2, 'mic audio keeps flowing while Gemini reconnects: the backend buffers it');
  assert.equal(t.tracks[0].stopped, false, 'the capture keeps running through a resume');
  t.state(session({ epoch: 2 }), 'controller');
  assert.equal(t.nodes.length, 1, 'state changes start no second capture');
});

test('model audio plays only while this page controls the session', async () => {
  const t = await build();
  t.open(session());
  t.c.requestTakeover();
  t.c.confirmTakeover();
  t.ws().server({ type: 'error', code: 'STALE_TAKEOVER', message: 'stale' });
  assert.equal(t.contexts.length, 1, 'this viewer has a player');
  modelAudio(t);
  assert.equal(t.sources.length, 0, 'a viewer plays nothing');
  t.state(session({ epoch: 2 }), 'controller');
  modelAudio(t);
  modelAudio(t);
  assert.deepEqual(t.sources.map((s) => [s.buffer.rate, s.buffer.length, s.startedAt]), [[24000, 2400, 0], [24000, 2400, 0.1]]);
  t.ws().server({ type: 'interrupted' });
  assert.ok(t.sources.every((s) => s.stopped), 'an interruption flushes the player');
});

test('on controller→viewer the player is flushed and the mic stopped before the handler returns', async () => {
  const t = await build();
  await control(t);
  modelAudio(t);
  assert.equal(t.sources[0].stopped, false);
  t.state(session({ epoch: 2 }), 'viewer');
  assert.equal(t.sources[0].stopped, true, 'queued audio stopped');
  assert.equal(t.tracks[0].stopped, true, 'the microphone released');
  assert.equal(t.nodes[0].port.onmessage, null, 'the worklet detached');
  assert.equal(entriesOf(t.c.transcript).at(-1).body, 'Another device took control. You are viewing.');
  modelAudio(t);
  assert.equal(t.sources.length, 1, 'audio after the handover is not played');
});

test('Stop and the mic toggle are sent only by the controller', async () => {
  const t = await build();
  t.open(session());
  t.c.stop();
  t.c.toggleMic();
  assert.deepEqual(t.ws().frames(), []);
  t.state(session({ epoch: 2, micPaused: false }), 'controller');
  t.c.toggleMic();
  t.state(session({ epoch: 2, micPaused: true }), 'controller');
  t.c.toggleMic();
  t.c.stop();
  assert.deepEqual(t.ws().frames(), [{ type: 'mic', paused: true }, { type: 'mic', paused: false }, { type: 'stop' }]);
});

test('a dropped socket silences the page and clears the session; a reconnect reclaims a controller-less session it controlled without a prompt', async () => {
  const t = await build();
  await control(t);
  modelAudio(t);
  t.ws().drop();
  assert.deepEqual([t.get().channel, t.get().session, t.get().role], ['down', null, 'viewer']);
  assert.deepEqual([t.sources[0].stopped, t.tracks[0].stopped], [true, true]);
  t.retries.shift()();
  t.open(session({ epoch: 2, hasController: false, graceRemainingMs: 80_000 }));
  assert.deepEqual(t.ws().frames(), [{ type: 'takeover', sessionId: 's1', epoch: 2, keepPause: true }]);
  assert.equal(t.get().confirm, null, 'no confirmation is shown');
  t.state(session({ epoch: 3 }), 'controller');
  await until(() => t.nodes.length === 2, 'mic restarted');
});

// Invariant: a paused mic sends no audio through a reclaim, and the reclaim asks the backend to keep the pause.
test('a paused page that reclaims after a blip stays paused and sends no mic audio', async () => {
  for (const first of [{ epoch: 1, hasController: true }, { epoch: 2, hasController: false }]) {
    const t = await build();
    await control(t);
    t.state(session({ micPaused: true }), 'controller');
    t.ws().drop();
    t.retries.shift()();
    t.open(session({ ...first, micPaused: true }));
    assert.deepEqual(t.ws().frames(), [{ type: 'takeover', sessionId: 's1', epoch: first.epoch, keepPause: true }]);
    assert.equal(t.get().micPaused, true);
    t.state(session({ epoch: first.epoch + 1, micPaused: true }), 'controller');
    await until(() => t.nodes.length === 2 && t.nodes[1].port.onmessage, 'mic restarted');
    micChunk(t);
    assert.deepEqual(t.ws().audio(), []);
    assert.equal(t.get().micPaused, true);
    const view = micButtonView(t.get());
    assert.deepEqual([view.shown, view.pressed], [true, true]);
  }
});

function reconnect(t, first) {
  t.ws().drop();
  t.retries.shift()();
  t.open(first);
}

// Invariant: a `takeover` is sent only where no other device's control can be displaced.
test('the epoch decides what a reconnect takes back', async () => {
  // `moved` is counted from the claim's epoch.
  const rows = [
    { sent: false, moved: 0, hasController: true, take: true },
    { sent: false, moved: 0, hasController: false, take: true },
    { sent: false, moved: 1, hasController: false, take: true },
    { sent: false, moved: 1, hasController: true, take: false },
    { sent: false, moved: 2, hasController: false, take: false },
    { sent: false, moved: 2, hasController: true, take: false },
    { sent: false, moved: 3, hasController: false, take: false },
    { sent: false, moved: 0, hasController: false, id: 's2', take: false },
    { sent: true, moved: 0, hasController: true, take: true },
    { sent: true, moved: 0, hasController: false, take: true },
    { sent: true, moved: 1, hasController: false, take: true },
    { sent: true, moved: 1, hasController: true, take: false },
    { sent: true, moved: 2, hasController: false, take: true },
    { sent: true, moved: 2, hasController: true, take: false },
    { sent: true, moved: 3, hasController: false, take: false },
    { sent: true, moved: 0, hasController: false, id: 's2', take: false },
    { viewedOnly: true, sent: false, moved: 0, hasController: true, take: false },
    { viewedOnly: true, sent: false, moved: 1, hasController: false, take: false },
  ];
  for (const row of rows) {
    const label = JSON.stringify(row);
    const t = await build();
    if (row.viewedOnly) t.open(session()); else await control(t);
    let base = 1;
    if (row.sent) {
      base = 2;
      reconnect(t, session({ epoch: base, hasController: false }));
      assert.equal(t.ws().frames().length, 1, `an unanswered reclaim: ${label}`);
    }
    const epoch = base + row.moved;
    const id = row.id ?? 's1';
    reconnect(t, session({ id, epoch, hasController: row.hasController }));
    assert.deepEqual(t.ws().frames(), row.take ? [{ type: 'takeover', sessionId: id, epoch, keepPause: true }] : [], label);
    if (row.take) continue;
    t.state(session({ epoch: base, hasController: false }));
    assert.deepEqual(t.ws().frames(), [], `a later state: ${label}`);
    reconnect(t, session({ epoch: base, hasController: false }));
    assert.deepEqual(t.ws().frames(), [], `the claim is dropped: ${label}`);
  }
});

// Invariant: the backend dropping the page's old socket does not cost the page its control, and no Take over is
// offered while the reclaim runs.
test('a reclaim refused because the old socket was dropped is sent again at the new epoch', async () => {
  const t = await build();
  await control(t);
  reconnect(t, session({ epoch: 1, hasController: true }));
  t.state(session({ epoch: 2, hasController: false }));
  t.ws().server({ type: 'error', code: 'STALE_TAKEOVER', message: 'stale' });
  assert.equal(t.get().pending, 'takeover', 'no Take over between the refusal and the state that judges it');
  t.state(session({ epoch: 2, hasController: false }));
  assert.deepEqual(t.ws().frames(), [1, 2].map((epoch) => ({ type: 'takeover', sessionId: 's1', epoch, keepPause: true })));
  assert.deepEqual([t.get().confirm, t.get().pending], [null, 'takeover']);
  assert.ok(!entriesOf(t.c.transcript).some((e) => e.body === 'Another device took control first.'));
  t.state(session({ epoch: 3 }), 'controller');
  assert.deepEqual([t.get().pending, t.get().role], [null, 'controller']);
});

// Invariant: a reclaim that lost to another device is not repeated, is pending until judged so, and adds no line.
test('a reclaim refused because another device won ends in viewing', async () => {
  const t = await build();
  await control(t);
  reconnect(t, session({ epoch: 2, hasController: false }));
  t.state(session({ epoch: 3 }));
  t.ws().server({ type: 'error', code: 'STALE_TAKEOVER', message: 'stale' });
  assert.equal(t.get().pending, 'takeover');
  t.state(session({ epoch: 3 }));
  assert.equal(t.ws().frames().length, 1);
  assert.deepEqual([t.get().pending, t.get().role], [null, 'viewer']);
  assert.ok(!entriesOf(t.c.transcript).some((e) => e.body === 'Another device took control first.'));
});

// Invariant: a refused reclaim was not accepted, so two steps on may mean another device had control.
test('after a refusal, two steps on with no controller is not taken', async () => {
  const t = await build();
  await control(t);
  reconnect(t, session({ epoch: 2, hasController: false }));
  t.state(session({ epoch: 4, hasController: false }));
  t.ws().server({ type: 'error', code: 'STALE_TAKEOVER', message: 'stale' });
  t.state(session({ epoch: 4, hasController: false }));
  assert.equal(t.ws().frames().length, 1);
  assert.deepEqual([t.get().pending, t.get().role], [null, 'viewer']);
});

// Invariant: the claim lasts until a `state` judges it.
test('a socket that closes before its first state keeps the claim', async () => {
  const t = await build();
  await control(t);
  t.ws().drop();
  t.retries.shift()();
  t.ws().open();
  reconnect(t, session({ epoch: 2, hasController: false }));
  assert.deepEqual(t.ws().frames(), [{ type: 'takeover', sessionId: 's1', epoch: 2, keepPause: true }]);
});

// Invariant: the page does not reopen the mic on a session the user stopped.
test('a Stop lost with its socket is not followed by a reclaim', async () => {
  for (const first of [{ epoch: 1, hasController: true }, { epoch: 2, hasController: false }]) {
    const t = await build();
    await control(t);
    t.c.stop();
    reconnect(t, session(first));
    assert.deepEqual(t.ws().frames(), [], JSON.stringify(first));
  }
});

// Invariant: a Stop suppresses the reclaim only until a `state` answers it.
test('a session after a stopped one is reclaimed', async () => {
  const t = await build();
  await control(t);
  t.c.stop();
  t.state(null);
  t.state(session({ id: 's2' }), 'controller');
  reconnect(t, session({ id: 's2', epoch: 2, hasController: false }));
  assert.deepEqual(t.ws().frames(), [{ type: 'takeover', sessionId: 's2', epoch: 2, keepPause: true }]);
});

// The real hub, joined to pages over links whose frames wait until delivered. A link's two ends close separately:
// the backend goes on counting a socket the page has lost.
function liveBackend(t) {
  const hub = createLiveHub({
    mintToken: () => new Promise(() => {}), // the session stays `starting`, which is enough for control
    timers: { setTimeout: () => ({}), clearTimeout: () => {} },
    log: () => {},
  });
  t.after(() => hub.closeAll());
  const links = [];
  const flush = (queue) => { while (queue.length > 0) queue.shift()(); };
  // Attaches the page's newest socket.
  function connect(page) {
    const socket = page.ws();
    const link = { up: [], down: [], server: new EventEmitter() };
    link.server.readyState = 1;
    link.server.send = (data) => { link.down.push(() => socket.server(JSON.parse(data))); };
    link.server.close = () => { link.down.push(() => socket.drop()); };
    const record = socket.send.bind(socket);
    socket.send = (data) => {
      record(data);
      const binary = typeof data !== 'string';
      link.up.push(() => link.server.emit('message', Buffer.from(data), binary));
    };
    links.push(link);
    socket.open();
    hub.attach(link.server);
    return link;
  }
  function deliver() {
    while (links.some((l) => l.up.length + l.down.length > 0)) {
      for (const l of links) { flush(l.down); flush(l.up); }
    }
  }
  const dropPage = (page) => { page.ws().drop(); page.retries.shift()(); };
  const closeServer = (link) => { link.server.readyState = 3; link.server.emit('close', 1006); };
  return { connect, deliver, flush, dropPage, closeServer };
}

const buildPage = () => build({ routes: { 'GET api/models': () => ({ ok: true, status: 200, json: async () => ({ models: HUB_MODELS }) }) } });

async function startOn(backend) {
  const page = await buildPage();
  const link = backend.connect(page);
  backend.deliver();
  page.c.start();
  backend.deliver();
  assert.deepEqual([page.get().role, page.get().session.epoch], ['controller', 1]);
  return { page, link };
}

// Invariant: against the real hub, a page back before its old socket is dropped controls the session, and stays so.
test('real hub: a reconnect while the old socket is still counted takes control back', async (t) => {
  const backend = liveBackend(t);
  const { page, link: old } = await startOn(backend);
  backend.dropPage(page);
  backend.connect(page);
  backend.deliver();
  assert.deepEqual([page.get().role, page.get().session.epoch], ['controller', 2]);
  backend.closeServer(old);
  backend.deliver();
  assert.deepEqual([page.get().role, page.get().session.epoch], ['controller', 2]);
});

// Invariant: against the real hub, the old socket dropped while the reclaim is on the wire still ends in control.
test('real hub: the old socket closing while the takeover is in flight still ends in control', async (t) => {
  const backend = liveBackend(t);
  const { page, link: old } = await startOn(backend);
  backend.dropPage(page);
  const link = backend.connect(page);
  backend.flush(link.down);
  assert.equal(link.up.length, 1, 'the takeover is queued');
  backend.closeServer(old);
  backend.deliver();
  assert.deepEqual([page.get().role, page.get().session.epoch, page.get().pending], ['controller', 3, null]);
});

// Invariant: against the real hub, only the device that controlled last takes back, whichever returns first.
test('real hub: after another tab took over and both dropped, that tab ends in control', async (t) => {
  for (const order of ['AB', 'BA']) {
    const backend = liveBackend(t);
    const { page: a, link: oldA } = await startOn(backend);
    const b = await buildPage();
    const oldB = backend.connect(b);
    backend.deliver();
    backend.dropPage(a);
    b.c.requestTakeover();
    b.c.confirmTakeover();
    backend.deliver();
    assert.equal(b.get().role, 'controller', order);
    backend.dropPage(b);
    for (const name of order) {
      backend.connect(name === 'A' ? a : b);
      backend.deliver();
    }
    assert.deepEqual([a.get().role, b.get().role], ['viewer', 'controller'], order);
    const sent = () => [a.ws().frames().length, b.ws().frames().length];
    const before = sent();
    backend.closeServer(oldA);
    backend.closeServer(oldB);
    backend.deliver();
    assert.deepEqual(sent(), before, order);
    assert.deepEqual([a.get().role, b.get().role], ['viewer', 'controller'], order);
  }
});

test('ended: the line lands in the transcript; a failure sets endedError until the next start', async () => {
  const t = await build();
  await control(t);
  t.ws().server({ type: 'ended', sessionId: 's1', reason: 'failed', code: 'GEMINI_ERROR', detail: 'Gemini closed' });
  t.state(null);
  assert.deepEqual([t.get().endedError, t.get().session], ['Gemini closed', null]);
  assert.equal(entriesOf(t.c.transcript).at(-1).body, 'Gemini closed');
  assert.equal(t.tracks[0].stopped, true, 'the end silences the controller');
  t.c.start();
  assert.equal(t.get().endedError, null);
  t.ws().server({ type: 'error', code: 'UNKNOWN_MODEL', message: 'Unknown model' });
  assert.equal(t.get().pending, null);
  assert.deepEqual(entriesOf(t.c.transcript).at(-1).body, 'Unknown model');
});

for (const name of ['NotAllowedError', 'SecurityError']) {
  test(`a ${name} from getUserMedia sets micBlocked; a capture that starts clears it`, async () => {
    let refuse = true;
    const t = await build({ gum: () => (refuse ? Promise.reject(Object.assign(new Error('Permission denied'), { name })) : Promise.resolve({ getTracks: () => [] })) });
    t.open();
    t.c.start();
    t.state(session(), 'controller');
    await until(() => t.get().micBlocked, 'micBlocked');
    assert.equal(entriesOf(t.c.transcript).at(-1).body, 'Microphone: Permission denied');
    refuse = false;
    t.state(session({ epoch: 2 }), 'controller');
    await until(() => t.nodes.length === 1, 'capture retried on the next state');
    await tick();
    assert.equal(t.get().micBlocked, false);
  });
}

test('the session ending clears micBlocked; another microphone failure does not set it', async () => {
  let err = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
  const t = await build({ gum: () => Promise.reject(err) });
  t.open();
  t.c.start();
  t.state(session(), 'controller');
  await until(() => t.get().micBlocked, 'micBlocked');
  t.state(null);
  assert.equal(t.get().micBlocked, false);
  err = Object.assign(new Error('no device'), { name: 'NotFoundError' });
  t.c.start();
  t.state(session({ id: 's2' }), 'controller');
  await until(() => entriesOf(t.c.transcript).some((e) => e.body === 'Microphone: no device'), 'error line');
  assert.equal(t.get().micBlocked, false);
});

test('a failed models load sets modelsError and adds the transcript line; a failed settings load sets loadError', async () => {
  const fail = () => ({ ok: false, status: 503, json: async () => ({ error: 'backend restarting' }) });
  const t = await build({ routes: { 'GET api/models': fail, 'GET api/settings': fail } });
  assert.equal(t.get().modelsError, 'backend restarting');
  assert.deepEqual(t.get().models, []);
  assert.ok(entriesOf(t.c.transcript).some((e) => e.kind === 'error' && e.body === 'Loading models failed: backend restarting'));
  assert.equal(t.c.settings.store.get().loadError, 'backend restarting');
});

test('one controller opens one EventSource on api/events and one socket on its live URL; the page fetches no token', async () => {
  const t = await build();
  assert.deepEqual([t.eventSources.length, t.eventSources[0].url], [1, 'api/events']);
  assert.deepEqual(t.sockets.map((s) => s.url), ['ws://h/api/live']);
  t.eventSources[0].emit('host', { connected: true });
  assert.equal(t.get().hostConnected, true);
  t.eventSources[0].emit('host', { connected: false });
  assert.equal(t.get().hostConnected, false);
  await control(t);
  t.c.stop();
  assert.equal(t.eventSources.length, 1);
  assert.deepEqual([...new Set(t.fetches)].sort(), ['GET api/models', 'GET api/settings', 'GET api/voices'], 'only the settings reads; no token');
});

test('a conductor update over the event stream and the live socket shows once', async () => {
  const t = await build();
  t.open(session());
  const a = { id: 'a-x-1', sessionId: 'c', title: 'Alpha', text: 'done', ask: null };
  t.eventSources[0].emit('announce', a);
  t.ws().server({ type: 'announce', ...a });
  const conductor = entriesOf(t.c.transcript).filter((e) => e.kind === 'conductor');
  assert.deepEqual(conductor.map((e) => [e.label, e.body]), [['Conductor · Alpha', 'done']]);
  assert.equal(t.ws().frames().length, 0, 'the page injects nothing into the session');
});
