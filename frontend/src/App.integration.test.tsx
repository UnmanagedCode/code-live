// Pins the real page (App over the real controller) against the real backend,
// its live hub, fake Gemini and fake host: every socket the page opens is the
// same-origin api/live; a session started from the page carries mic PCM to
// Gemini, plays model audio, and shows transcripts and tool calls; a second
// page mirrors the session with its history and can take it over after
// confirming, which silences the first. It also pins the mic pause end to end
// (the button and pill follow the session's pause; frames captured while
// paused, and the partial chunk before it, are never sent), the mic lifecycle
// (at most one capture per session however start, resume and stop interleave
// with a pending getUserMedia or worklet load, and every capture a stop or
// failure leaves behind is released), the single primary button, the
// new-session divider, and the voice and instructions controls: locked while a
// session exists, and what they save reaches the next minted setup.
// The browser's audio and microphone are injected into the controller. A click
// commits its render before the next line (flushSync), as a browser does
// before it paints.
import { test, beforeAll as before, afterAll as after, afterEach, onTestFinished } from 'vitest';
import assert from 'node:assert/strict';
import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import WebSocket from 'ws';
import { App } from './App';
import { createAppController } from './lib/controller.js';
import { liveUrl } from './lib/liveChannel.js';
import { START_WINDOW_MS } from '../../src/liveHub.js';
import { startFakeGemini } from '../../tests/fakes/fakeGemini.mjs';
import * as fakeHost from '../../tests/fakes/fakeHost.mjs';
import * as helpers from '../../tests/helpers.mjs';

// The node-side harness is untyped JS; its handles are used as `any` here.
const { startFakeHost } = fakeHost as any;
const { startApp, waitFor, nodeFetch, SENTINEL_KEY, CONDUCTOR_A } = helpers as any;

const RATE = 16000; // equals Gemini's input rate, so downsample is the identity
type FakeTrack = { stopped: boolean; stop(): void };
type FakeStream = { tracks: FakeTrack[]; getTracks(): FakeTrack[] };
type Deferred<T> = { promise: Promise<T>; resolve: (v?: any) => void; reject: (e: unknown) => void };

const nodes: any[] = []; // AudioWorkletNode stubs, one per capture built
const streams: any[] = []; // fake MediaStreams handed out by the default getUserMedia
const played: any[] = []; // buffer sources the players started
const opened: string[] = []; // the URL of every WebSocket a page opened
const dialed: WebSocket[] = []; // those sockets, in order
const settleOnTeardown: { d: Deferred<any>; fallback?: () => unknown }[] = [];
const defaultGum = async () => fakeStream();
const defaultLoadModule = async () => {};
let gum: (c?: unknown) => Promise<unknown> = defaultGum;
let loadModule: () => Promise<unknown> = defaultLoadModule;
let gumCalls = 0;
let moduleCalls = 0;
let clockShift = 0; // the hub's clock moves one start window per test, so its start limit never binds across tests
let gemini: any;
let host: any;
let app: any;
let root: Root;
const $ = (id: string) => document.getElementById(id) as any;
const click = (el: HTMLElement) => flushSync(() => el.click());

function fakeStream(): FakeStream {
  const track = { stopped: false, stop() { this.stopped = true; } };
  const stream = { tracks: [track], getTracks() { return this.tracks; } };
  streams.push(stream);
  return stream;
}

// A promise a test settles by hand; `fallback` builds the value teardown resolves it with.
function deferred<T = unknown>(fallback?: () => T): Deferred<T> {
  const d = {} as Deferred<T>;
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  settleOnTeardown.push({ d, fallback });
  return d;
}

// A browser's WebSocket, recording the URL each page dials.
class RecordingWebSocket extends WebSocket {
  constructor(url: string) {
    super(url);
    opened.push(String(url));
    dialed.push(this);
  }
}

// The browser a page runs against: fetch over node:http to the real backend,
// the ws package as its WebSocket, and audio/mic stubs.
function browserEnv(baseUrl: string, extra = {}) {
  return {
    fetchImpl: ((u: string, o: any) => nodeFetch(new URL(u, baseUrl + '/'), o)) as unknown as typeof fetch,
    WebSocketImpl: RecordingWebSocket,
    liveUrl: liveUrl(baseUrl + '/'),
    EventSourceImpl: class { addEventListener() {} },
    AudioContextImpl: class {
      sampleRate = RATE;
      currentTime = 0;
      destination = {};
      audioWorklet = { addModule: () => { moduleCalls++; return loadModule(); } };
      resume = async () => {};
      createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
      createBuffer(channels: number, length: number, rate: number) {
        const data = new Float32Array(length);
        return { channels, length, rate, duration: length / rate, getChannelData: () => data };
      }
      createBufferSource() {
        const src = { buffer: null, stopped: false, onended: null, connect() {}, start() {}, stop() { this.stopped = true; } };
        played.push(src);
        return src;
      }
    },
    AudioWorkletNodeImpl: class {
      port = {};
      disconnected = false;
      constructor() { nodes.push(this); }
      connect() {}
      disconnect() { this.disconnected = true; }
    },
    mediaDevices: { getUserMedia: (c: unknown) => { gumCalls++; return gum(c); } },
    ...extra,
  };
}

before(async () => {
  gemini = await startFakeGemini();
  host = await startFakeHost({ instances: [CONDUCTOR_A] });
  app = await startApp({ gemini, host, fetchImpl: nodeFetch, live: { now: () => Date.now() + clockShift } });
  await app.deps.keyStore.set(SENTINEL_KEY);
  const controller = createAppController(browserEnv(app.url));
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(<StrictMode><App controller={controller} /></StrictMode>));
  await waitFor(() => $('model').options.length > 0, { what: 'model options' });
  await waitFor(() => $('settings-voice').options.length > 1, { what: 'voice options' });
  await waitFor(() => !$('primary').disabled, { what: 'the live socket open' });
});

// Every test ends with no session: stop what it left running and settle what it abandoned.
afterEach(async () => {
  gemini.setConnectMode('ok');
  gemini.setMintFailure(null);
  if ($('primary').dataset.action === 'stop') await hangUp();
  gum = defaultGum;
  loadModule = defaultLoadModule;
  for (const { d, fallback } of settleOnTeardown.splice(0)) d.resolve(fallback?.());
  clockShift += START_WINDOW_MS;
  await new Promise<void>((r) => setImmediate(r));
});

after(async () => {
  root.unmount();
  await app.stop();
  await host.close();
  await gemini.close();
});

// Clicks Stop and resolves once the session has ended.
async function hangUp() {
  assert.equal($('primary').textContent, 'Stop');
  click($('primary'));
  await waitFor(() => $('primary').dataset.action === 'start', { what: 'session ended' });
}

// Clicks Start and resolves with the Gemini socket once the session is live,
// without waiting for a mic (its getUserMedia may be held open by the test).
async function connectPending() {
  const sockets = gemini.sessions.length;
  assert.equal($('primary').textContent, 'Start');
  click($('primary'));
  await waitFor(() => $('state').textContent === 'live', { what: 'state live' });
  return gemini.session(sockets);
}

// Clicks Start and resolves with the live Gemini socket and the mic's worklet node.
async function connectLive() {
  const mics = nodes.length;
  const socket = await connectPending();
  await waitFor(() => nodes.length > mics && nodes.at(-1).port.onmessage, { what: 'mic started' });
  return { socket, node: nodes.at(-1) };
}

// Makes Gemini hand the session over (handle, then goAway) and resolves with the
// resumed socket once the session is live again.
async function resume(socket: any) {
  const next = gemini.sessions.length;
  socket.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  socket.send({ goAway: { timeLeft: '5s' } });
  const resumed = await gemini.session(next);
  await waitFor(() => $('state').textContent === 'live', { what: 'state live after resume' });
  return resumed;
}

const mints = () => gemini.requests.filter((r: any) => r.url === '/v1beta/auth_tokens').length;
const dividers = () => $('transcript').querySelectorAll('[data-kind="divider"]');
const transcriptHas = (text: string, el = $('transcript')) => el.textContent.includes(text);
const startedAfter = (mics: number) => waitFor(() => nodes.length > mics && nodes.at(-1).port.onmessage, { what: 'mic started' });
const frame = (n: number, value: number) => ({ data: new Float32Array(n).fill(value) });
const pcm = (b64: string) => { const b = Buffer.from(b64, 'base64'); return [...new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2)]; };
const audioChunks = (socket: any): number[][] => socket.messages.filter((m: any) => m.realtimeInput?.audio).map((m: any) => pcm(m.realtimeInput.audio.data));
const modelAudio = (socket: any) => socket.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(4800).toString('base64') } }] } } });
const waitPaused = (paused: boolean) => waitFor(() => $('pause').getAttribute('aria-pressed') === String(paused), { what: `pause ${paused}` });

// A second page on its own controller and root, which never redials once closed.
async function secondPage() {
  const first = dialed.length;
  const controller = createAppController(browserEnv(app.url, { channelTimers: { setTimeout() {}, clearTimeout() {} } }));
  const sock = dialed[first];
  const container = document.createElement('div');
  document.body.append(container);
  const root2 = createRoot(container);
  flushSync(() => root2.render(<App controller={controller} />));
  const q = (id: string) => container.querySelector(`#${id}`) as any;
  await waitFor(() => q('primary') && !q('primary').disabled, { what: 'second page open' });
  const close = async () => {
    root2.unmount();
    container.remove();
    const closed = new Promise((r) => sock.once('close', r));
    sock.close();
    await closed;
  };
  return { controller, q, close };
}

test('every socket the page opens is same-origin api/live', async () => {
  const { socket, node } = await connectLive();
  for (let i = 0; i < 3; i++) node.port.onmessage(frame(700, 0.125));
  await waitFor(() => audioChunks(socket).length === 1, { what: 'audio reached Gemini' });
  modelAudio(socket);
  await hangUp();
  const page = new URL(app.url);
  assert.ok(opened.length >= 1);
  for (const u of opened) {
    const url = new URL(u);
    assert.deepEqual([url.protocol, url.host, url.pathname, url.search], ['ws:', page.host, '/api/live', ''], u);
  }
});

test('Start from the page: mic PCM reaches Gemini as realtimeInput, model audio plays, transcript, tool call and approval show', async () => {
  const { socket, node } = await connectLive();
  for (let i = 0; i < 3; i++) node.port.onmessage(frame(700, 0.125));
  await waitFor(() => audioChunks(socket).length === 1, { what: 'audio reached Gemini' });
  assert.equal(audioChunks(socket)[0].length, 2100, 'the three frames that filled the first 100 ms chunk');
  assert.ok(audioChunks(socket)[0].every((x) => x === 4096), 'the samples the mic captured');

  const before = played.length;
  modelAudio(socket);
  await waitFor(() => played.length === before + 1, { what: 'model audio played' });

  socket.send({ serverContent: { inputTranscription: { text: 'what is running' } } });
  socket.send({ serverContent: { outputTranscription: { text: 'Let me check.' } } });
  socket.send({ toolCall: { functionCalls: [{ id: 'c1', name: 'list_conductor_sessions', args: {} }] } });
  await socket.next((m: any) => m.toolResponse);
  socket.send({ toolCall: { functionCalls: [{ id: 'c2', name: 'approve_conductor_plan', args: { session: 'cond-a', confirmed: true } }] } });
  await socket.next((m: any) => m.toolResponse);
  await waitFor(() => $('transcript').querySelectorAll('[data-kind="tool_result"]').length === 2, { what: 'tool results shown' });
  const shown = [...$('transcript').querySelectorAll('[data-kind]')].map((e: any) => e.dataset.kind);
  for (const kind of ['you', 'gemini', 'tool_call', 'tool_result']) assert.ok(shown.includes(kind), kind);
  assert.ok(transcriptHas('what is running') && transcriptHas('Let me check.'));
  assert.ok(transcriptHas('Tool call · list_conductor_sessions') && transcriptHas('Alpha plan'));
  assert.ok(transcriptHas('Tool call · approve_conductor_plan') && transcriptHas('Tool result · approve_conductor_plan'));
});

test("a second page shows the first page's session live and its history", async () => {
  const { socket } = await connectLive();
  socket.send({ serverContent: { outputTranscription: { text: 'said before the second page' }, turnComplete: true } });
  await waitFor(() => transcriptHas('said before the second page'), { what: 'history on the first page' });
  const p2 = await secondPage();
  onTestFinished(p2.close);
  await waitFor(() => p2.q('state').textContent === 'live', { what: 'second page live' });
  assert.equal(p2.q('role').textContent, 'Viewing');
  assert.equal(p2.q('primary').textContent, 'Take over');
  assert.equal(p2.q('pause'), null);
  assert.equal(p2.q('model').disabled, true);
  await waitFor(() => transcriptHas('said before the second page', p2.q('transcript')), { what: 'catch-up' });
  socket.send({ serverContent: { outputTranscription: { text: 'said after it joined' } } });
  await waitFor(() => transcriptHas('said after it joined', p2.q('transcript')) && transcriptHas('said after it joined'), { what: 'mirrored' });
  const before = played.length;
  modelAudio(socket);
  await waitFor(() => played.length === before + 1, { what: 'the controller plays' });
  await new Promise<void>((r) => setTimeout(r, 20));
  assert.equal(played.length, before + 1, 'the viewer plays nothing');
});

test('a second page takes over after confirming; the first page turns viewer and goes silent', async () => {
  const { socket, node } = await connectLive();
  const mintsBefore = mints();
  const sockets = gemini.sessions.length;
  const p2 = await secondPage();
  onTestFinished(p2.close);
  await waitFor(() => p2.q('primary').textContent === 'Take over', { what: 'Take over offered' });
  click(p2.q('primary'));
  const dialog = p2.q('takeover-confirm');
  assert.equal(dialog.getAttribute('role'), 'alertdialog');
  click(p2.q('takeover-yes'));
  await waitFor(() => p2.q('role').textContent === 'Controlling', { what: 'second page controls' });
  await waitFor(() => $('role').textContent === 'Viewing', { what: 'first page views' });
  assert.equal(streams.at(-2)?.tracks[0].stopped ?? true, true);
  assert.equal(node.port.onmessage, null, "the first page's mic is released");
  assert.ok(transcriptHas('Another device took control. You are viewing.'));
  assert.deepEqual([mints(), gemini.sessions.length], [mintsBefore, sockets], 'the same Gemini session continues');
  assert.equal($('primary').textContent, 'Take over');
  await waitFor(() => p2.q('pause') !== null, { what: 'Pause on the new controller' });
  click(p2.q('primary'));
  await waitFor(() => $('primary').dataset.action === 'start' && p2.q('primary').dataset.action === 'start', { what: 'ended on both pages' });
  modelAudio(socket);
});

test('the Pause button and pill follow the session pause', async () => {
  assert.equal($('pause'), null, 'no Pause without a session');
  assert.equal($('mic').hidden, true);
  await connectLive();
  assert.equal($('pause').disabled, false);
  assert.equal($('pause').textContent, 'Pause mic');

  click($('pause'));
  await waitPaused(true);
  assert.equal($('pause').textContent, 'Resume mic');
  assert.equal($('mic').hidden, false);

  click($('pause'));
  await waitPaused(false);
  assert.equal($('pause').textContent, 'Pause mic');
  assert.equal($('mic').hidden, true);

  click($('pause'));
  await waitPaused(true);
  await hangUp();
  assert.equal($('pause'), null);
  assert.equal($('mic').hidden, true, 'the session ending clears the pause');
});

test('while paused the capture handler discards frames, including the partial chunk before the pause', async () => {
  // 100 ms at 16 kHz is 1600 samples; frames of 700 need three pushes per chunk.
  const { socket, node } = await connectLive();
  const feed = (n: number, v: number) => node.port.onmessage(frame(n, v));

  feed(700, 0.125); feed(700, 0.125); feed(700, 0.125);
  await waitFor(() => audioChunks(socket).length === 1, { what: 'first chunk' });

  feed(700, 0.5); // partial chunk held when the pause starts
  click($('pause'));
  await socket.next((m: any) => m.realtimeInput?.audioStreamEnd);
  await waitPaused(true);
  feed(700, -0.5); // captured while paused
  click($('pause'));
  await waitPaused(false);
  feed(700, 0.25); feed(700, 0.25); feed(700, 0.25);

  await waitFor(() => audioChunks(socket).length === 2, { what: 'chunk after resume' });
  const [, afterResume] = audioChunks(socket);
  assert.equal(afterResume.length, 2100);
  assert.ok(afterResume.every((x) => x === 8192), 'only post-resume samples (0.25 -> 8192) were sent');
  assert.equal(socket.messages.filter((m: any) => m.realtimeInput?.audioStreamEnd).length, 1);
});

test('a Gemini resume while getUserMedia is pending starts no second capture', async () => {
  const d = deferred(fakeStream);
  gum = () => d.promise;
  const gums = gumCalls;
  const mics = nodes.length;
  const s0 = await connectPending();
  const s1 = await resume(s0);
  assert.equal(gumCalls - gums, 1, 'the resume did not ask for the microphone again');

  d.resolve(fakeStream());
  await startedAfter(mics);
  assert.equal(nodes.length - mics, 1);
  for (const node of nodes.slice(mics)) for (let i = 0; i < 3; i++) node.port.onmessage(frame(700, 0.125));
  await waitFor(() => audioChunks(s1).length >= 1, { what: 'audio chunk' });
  await new Promise<void>((r) => setTimeout(r, 20));
  assert.equal(audioChunks(s1).length, 1);
});

test('Stop while getUserMedia is pending releases the capture once it resolves, and the next Start starts a fresh one', async () => {
  const d = deferred(fakeStream);
  gum = () => d.promise;
  const mics = nodes.length;
  const before = streams.length;
  await connectPending();
  await hangUp();

  d.resolve(fakeStream());
  await waitFor(() => streams.length > before && streams.at(-1).tracks[0].stopped, { what: 'abandoned track stopped' });
  assert.equal(nodes.length - mics, 0, 'the abandoned start builds no node');

  gum = defaultGum;
  await connectLive();
  assert.equal(nodes.length - mics, 1);
});

test('Stop while the worklet module loads stops the track once it resolves', async () => {
  const d = deferred();
  loadModule = () => d.promise;
  const mics = nodes.length;
  const modules = moduleCalls;
  const before = streams.length;
  await connectPending();
  await waitFor(() => moduleCalls > modules, { what: 'worklet load started' });
  await hangUp();

  d.resolve();
  await waitFor(() => streams.length > before && streams.at(-1).tracks[0].stopped, { what: 'track stopped' });
  assert.equal(nodes.length - mics, 0, 'the abandoned start builds no node');
});

test('the session ending while the worklet module never loads stops the track without waiting for it', async () => {
  loadModule = () => new Promise(() => {});
  const modules = moduleCalls;
  const before = streams.length;
  await connectPending();
  await waitFor(() => moduleCalls > modules, { what: 'worklet load started' });
  assert.equal(streams.length - before, 1);
  await hangUp();
  assert.equal(streams.at(-1).tracks[0].stopped, true);
});

test('Stop releases a completed capture: the track is stopped and the node released', async () => {
  const { node } = await connectLive();
  await hangUp();
  assert.equal(streams.at(-1).tracks[0].stopped, true);
  assert.equal(node.port.onmessage, null);
  assert.equal(node.disconnected, true);
});

test('a start abandoned while getUserMedia is pending stops its track even if the worklet never loads', async () => {
  const d = deferred(fakeStream);
  gum = () => d.promise;
  loadModule = () => new Promise(() => {});
  const before = streams.length;
  await connectPending();
  await hangUp();

  d.resolve(fakeStream());
  await waitFor(() => streams.length > before && streams.at(-1).tracks[0].stopped, { what: 'abandoned track stopped' });
});

test('a rejected getUserMedia reports the error and the next state starts the mic', async () => {
  gum = () => Promise.reject(new Error('Permission denied'));
  const mics = nodes.length;
  const s0 = await connectPending();
  await waitFor(() => transcriptHas('Microphone: Permission denied'), { what: 'error in the transcript' });

  gum = defaultGum;
  await resume(s0);
  await startedAfter(mics);
});

test('a failed worklet load stops the stream and does not wedge', async () => {
  loadModule = () => Promise.reject(new Error('module failed'));
  const mics = nodes.length;
  const before = streams.length;
  const s0 = await connectPending();
  await waitFor(() => transcriptHas('Microphone: module failed'), { what: 'error in the transcript' });
  assert.equal(streams.length - before, 1);
  assert.equal(streams.at(-1).tracks[0].stopped, true);

  loadModule = defaultLoadModule;
  await resume(s0);
  await startedAfter(mics);
});

test("a stale start's rejection does not clear the current one", async () => {
  const a = deferred();
  const b = deferred(fakeStream);
  const queue = [a, b];
  gum = () => queue.shift()!.promise;
  const gums = gumCalls;
  const mics = nodes.length;
  await connectPending();
  await hangUp();
  const s1 = await connectPending();

  a.reject(new Error('A denied'));
  await waitFor(() => transcriptHas('Microphone: A denied'), { what: 'A reported' });
  b.resolve(fakeStream());
  await startedAfter(mics);
  await resume(s1);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(gumCalls - gums, 2, 'the resume did not start a third capture');
  const live = nodes.slice(mics).filter((n) => n.port.onmessage && !n.disconnected);
  assert.equal(live.length, 1);
});

test('a pause during a pending start holds once the capture starts', async () => {
  const d = deferred(fakeStream);
  gum = () => d.promise;
  const mics = nodes.length;
  const socket = await connectPending();
  click($('pause'));
  await socket.next((m: any) => m.realtimeInput?.audioStreamEnd);
  await waitPaused(true);

  d.resolve(fakeStream());
  await startedAfter(mics);
  const feed = (n: number, v: number) => nodes.at(-1).port.onmessage(frame(n, v));
  feed(700, 0.5); feed(700, 0.5); feed(700, 0.5); // captured while paused
  click($('pause'));
  await waitPaused(false);
  feed(700, 0.25); feed(700, 0.25); feed(700, 0.25);

  await waitFor(() => audioChunks(socket).length >= 1, { what: 'chunk after resume' });
  assert.equal(audioChunks(socket).length, 1);
  assert.ok(audioChunks(socket)[0].every((x) => x === 8192), 'only post-resume samples were sent');
  assert.equal(socket.messages.filter((m: any) => m.realtimeInput?.audioStreamEnd).length, 1);
});

test('one button walks Start → Starting… → Stop (starting, then live) → Start', async () => {
  gemini.setConnectMode('silent'); // Gemini never completes setup until the test sends it
  const sockets = gemini.sessions.length;
  click($('primary'));
  assert.equal($('primary').textContent, 'Starting…');
  assert.equal($('primary').disabled, true);
  assert.equal($('primary').getAttribute('aria-busy'), 'true');

  await waitFor(() => $('state').textContent === 'starting', { what: 'state starting' });
  assert.deepEqual([$('primary').textContent, $('primary').disabled, $('primary').dataset.action], ['Stop', false, 'stop']);
  (await gemini.session(sockets)).send({ setupComplete: {} });
  await waitFor(() => $('state').textContent === 'live', { what: 'state live' });
  assert.equal($('primary').textContent, 'Stop');
  assert.equal($('primary').getAttribute('aria-busy'), 'false');
  assert.equal([...document.querySelectorAll('button')].filter((b) => /^(Start|Stop)/.test(b.textContent!)).length, 1);

  await hangUp();
  assert.equal($('primary').textContent, 'Start');
  assert.equal($('state').textContent, 'idle');
});

test('clicks while starting open no second session', async () => {
  const mintsBefore = mints();
  const socketsBefore = gemini.sessions.length;
  gemini.setConnectMode('silent');
  click($('primary'));
  click($('primary'));
  await waitFor(() => $('state').textContent === 'starting', { what: 'state starting' });
  (await gemini.session(socketsBefore)).send({ setupComplete: {} });
  await waitFor(() => $('state').textContent === 'live', { what: 'state live' });
  await new Promise<void>((r) => setTimeout(r, 20));
  assert.equal(mints() - mintsBefore, 1);
  assert.equal(gemini.sessions.length - socketsBefore, 1);
});

test("a failed start reports the error, returns the button to Start and adds only its own session's divider", async () => {
  const before = dividers().length;
  gemini.setConnectMode('reject');
  click($('primary'));
  await waitFor(() => $('state').textContent === 'error', { what: 'state error' });
  assert.equal($('primary').textContent, 'Start');
  assert.equal($('primary').disabled, false);
  assert.ok(transcriptHas('Gemini closed the connection'));
  assert.equal(dividers().length, before + 1);

  gemini.setConnectMode('ok');
  await connectLive();
  assert.equal($('state').textContent, 'live');
});

test('Gemini closing a live session ends it and returns the button to Start', async () => {
  const { socket } = await connectLive();
  socket.close(1011, 'gone');
  await waitFor(() => $('state').textContent === 'error', { what: 'state error' });
  assert.equal($('primary').textContent, 'Start');
  assert.ok(transcriptHas('Gemini closed the connection (1011: gone)'));
});

test('a Gemini resume keeps Stop and adds no divider', async () => {
  const { socket } = await connectLive();
  const count = dividers().length;
  await resume(socket);
  assert.equal($('primary').textContent, 'Stop');
  assert.equal(dividers().length, count);
});

test('a new session keeps earlier messages and adds exactly one divider after them', async () => {
  const { socket } = await connectLive();
  socket.send({ serverContent: { outputTranscription: { text: 'first session reply' }, turnComplete: true } });
  await waitFor(() => transcriptHas('first session reply'), { what: 'reply in the transcript' });
  const n = dividers().length;

  await hangUp();
  assert.equal(dividers().length, n);
  assert.ok(transcriptHas('first session reply'));

  await connectLive();
  assert.ok(transcriptHas('first session reply'));
  assert.equal(dividers().length, n + 1);
  const entry = [...$('transcript').querySelectorAll('[data-kind]:not([data-kind="divider"])')].find((e: Element) => e.textContent!.includes('first session reply'));
  const divider = [...dividers()].at(-1);
  assert.ok(entry.compareDocumentPosition(divider) & 4 /* Node.DOCUMENT_POSITION_FOLLOWING */);
  assert.match(divider.textContent, /^New session started · /);
});

test('the voice, instructions and their Save are locked while a session exists, starting, live or reconnecting, and free again after', async () => {
  const controls = () => ['settings-voice', 'settings-prompt', 'settings-prompt-save'].map((id) => $(id).disabled);
  assert.deepEqual(controls(), [false, false, false]);
  gemini.setConnectMode('silent');
  const first = gemini.sessions.length;
  click($('primary'));
  await waitFor(() => $('state').textContent === 'starting', { what: 'state starting' });
  assert.deepEqual(controls(), [true, true, true], 'locked while starting');
  const socket = await gemini.session(first);
  socket.send({ setupComplete: {} });
  await waitFor(() => $('state').textContent === 'live', { what: 'state live' });
  assert.deepEqual(controls(), [true, true, true], 'locked while live');

  socket.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  socket.send({ goAway: { timeLeft: '5s' } });
  await waitFor(() => $('state').textContent === 'reconnecting', { what: 'state reconnecting' });
  assert.deepEqual(controls(), [true, true, true], 'locked while reconnecting');
  (await gemini.session(first + 1)).send({ setupComplete: {} });
  await waitFor(() => $('state').textContent === 'live', { what: 'state live after resume' });

  await hangUp();
  assert.deepEqual(controls(), [false, false, false]);
});

test('the saved voice and instructions reach the next minted setup', async () => {
  onTestFinished(async () => { await app.deps.prefs.setVoice(null); await app.deps.prefs.setCustomPrompt(''); });
  const voice = $('settings-voice');
  voice.value = 'Puck';
  voice.dispatchEvent(new Event('change', { bubbles: true })); // a browser's change event bubbles; React listens at the root
  $('settings-prompt').value = 'Keep every reply to one short sentence.';
  click($('settings-prompt-save'));
  await waitFor(async () => {
    const p = await app.deps.prefs.get();
    return p.voice === 'Puck' && p.customPrompt === 'Keep every reply to one short sentence.';
  }, { what: 'saved preferences' });

  await connectLive();
  const minted = gemini.requests.filter((r: any) => r.url === '/v1beta/auth_tokens');
  const setup = minted.at(-1).body.bidiGenerateContentSetup;
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
  assert.ok(setup.systemInstruction.parts[0].text.endsWith('Keep every reply to one short sentence.'));
});
