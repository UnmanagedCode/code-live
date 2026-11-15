// Pins: the watch bridge (/api/watch) is a thin audio pipe to a backend-held
// Gemini Live session. Upstream PCM reaches Gemini as realtimeInput audio (only
// once `ready`); Gemini audio, turn and tool events come back as the documented
// frames in order; conductor updates are injected as the page's text; a dropped
// socket is resumable once for the grace period with a rotating single-use token,
// updates made meanwhile are queued (bounded, with a drop note); an Origin, a
// wrong path or a bad frame is refused; one watch session exists at a time; and
// no frame or log line carries the Gemini key, the resume token or Authorization.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { formatAnnouncement } from '../frontend/src/lib/announcements.js';
import { MODELS } from '../src/models.js';
import { RESUME_TOKEN_RE, MAX_AUDIO_FRAME_BYTES } from '../src/watchProtocol.js';
import { DROPPED_MARKER } from '../src/watchBridge.js';
import { createWatchUpgrade } from '../src/watchUpgrade.js';
import { startFakeGemini } from './fakes/fakeGemini.mjs';
import { startFakeHost } from './fakes/fakeHost.mjs';
import { startApp, req, sseClient, callTool, waitFor, SENTINEL_KEY, CONDUCTOR_A, WORKER } from './helpers.mjs';

const PREFIX = SENTINEL_KEY.slice(0, 12);
const allFrames = []; // every frame any client in this file received
const logs = []; // every line the bridge and transport logged

// Timers the test fires by hand.
function fakeTimers() {
  const queue = [];
  return {
    setTimeout(fn) { const h = { fn, unref() {} }; queue.push(h); return h; },
    clearTimeout(h) { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1); },
    fire() { for (const h of queue.splice(0)) h.fn(); },
    pending: () => queue.length,
  };
}
function fakeIntervals() {
  let fn = null;
  return {
    setInterval(f) { fn = f; return { unref() {} }; },
    clearInterval() { fn = null; },
    tick() { fn?.(); },
  };
}

// A fake watch: a `ws` client that records frames.
function watchClient(app, { query = '', headers = {}, autoPong = true, path = '/api/watch' } = {}) {
  const ws = new WebSocket(app.url.replace('http', 'ws') + path + query, { headers, autoPong });
  const frames = [];
  ws.on('error', () => {});
  ws.on('message', (data, binary) => {
    const f = binary ? { binary: true, data: Buffer.from(data) } : { binary: false, data: JSON.parse(data.toString('utf8')) };
    frames.push(f);
    allFrames.push(binary ? f.data.toString('latin1') : data.toString('utf8'));
  });
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  const refused = new Promise((resolve) => ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); }));
  const opened = new Promise((resolve) => ws.on('open', resolve));
  const json = (type) => (f) => !f.binary && f.data.type === type;
  const find = (pred) => frames.find((f) => !f._used && pred(f));
  return {
    ws,
    frames,
    closed,
    refused,
    opened,
    async next(pred, what = 'a frame') {
      const f = await waitFor(() => find(pred), { what });
      f._used = true;
      return f;
    },
    async nextJson(type) { return (await this.next(json(type), `a ${type} frame`)).data; },
    ready() { return this.nextJson('ready'); },
    types: () => frames.map((f) => (f.binary ? 'binary' : f.data.type)),
  };
}

async function setup(t, { watch = {}, watchUpgrade = {}, key = true } = {}) {
  const gemini = await startFakeGemini();
  const host = await startFakeHost({ instances: [CONDUCTOR_A, WORKER] });
  const app = await startApp({ gemini, host, watch: { log: (l) => logs.push(l), ...watch }, watchUpgrade: { log: (l) => logs.push(l), ...watchUpgrade } });
  if (key) assert.equal((await req(`${app.url}/api/settings/api-key`, { method: 'PUT', body: { apiKey: SENTINEL_KEY } })).status, 200);
  const clients = [];
  const connect = (opts) => { const c = watchClient(app, opts); clients.push(c); return c; };
  t.after(async () => {
    for (const c of clients) c.ws.terminate();
    await app.stop();
    await host.close();
    await gemini.close();
  });
  const mints = () => gemini.requests.filter((r) => r.url === '/v1beta/auth_tokens');
  return { gemini, host, app, connect, mints };
}

const pcm = (n, seed = 1) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + seed) % 251));
const audioPart = (buf) => ({ inlineData: { mimeType: 'audio/pcm;rate=24000', data: buf.toString('base64') } });
const audioMsgs = (s) => s.messages.filter((m) => m.realtimeInput?.audio);
const textMsgs = (s) => s.messages.filter((m) => m.realtimeInput?.text !== undefined).map((m) => m.realtimeInput.text);
const resumptionUpdate = (s, handle) => s.send({ sessionResumptionUpdate: { newHandle: handle, resumable: true } });
// Gemini frames are handled in order, so once the marker's frame arrived everything sent before it was processed.
async function barrier(s, c) { s.send({ serverContent: { interrupted: true } }); await c.nextJson('interrupted'); }

test('audio up: PCM reaches Gemini as 16 kHz realtimeInput, but only after ready', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.opened;
  c.ws.send(pcm(3200, 9)); // before ready: discarded
  const ready = await c.ready();
  assert.equal(ready.model, MODELS[0].id);
  assert.equal(ready.resumed, false);
  assert.match(ready.resumeToken, RESUME_TOKEN_RE);
  assert.deepEqual([ready.inputRate, ready.outputRate], [16000, 24000]);
  const frame = pcm(3200, 3);
  c.ws.send(frame);
  const s = await gemini.session(0);
  const m = await s.next((x) => x.realtimeInput?.audio);
  assert.deepEqual(m.realtimeInput.audio, { data: frame.toString('base64'), mimeType: 'audio/pcm;rate=16000' });
  assert.equal(audioMsgs(s).length, 1, 'the frame sent before ready never reached Gemini');
});

test('the model query picks the model', async (t) => {
  const { connect, mints } = await setup(t);
  const c = connect({ query: '?model=gemini-3.1-flash-live-preview' });
  assert.equal((await c.ready()).model, 'gemini-3.1-flash-live-preview');
  assert.equal(mints()[0].body.bidiGenerateContentSetup.model, 'models/gemini-3.1-flash-live-preview');
});

test('audio down: speaking, then the decoded bytes; turn_complete unless IN_PROGRESS', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  const a = pcm(480, 1);
  const b = pcm(1000, 2);
  s.send({ serverContent: { modelTurn: { parts: [audioPart(a)] } } });
  s.send({ serverContent: { modelTurn: { parts: [audioPart(b)] } } });
  s.send({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } });
  await barrier(s, c);
  assert.deepEqual(c.types(), ['ready', 'speaking', 'binary', 'binary', 'interrupted'], 'one speaking per turn; IN_PROGRESS sends no turn_complete');
  assert.deepEqual(c.frames.filter((f) => f.binary).map((f) => f.data), [a, b]);
  s.send({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
  await c.nextJson('turn_complete');
  s.send({ serverContent: { modelTurn: { parts: [audioPart(a)] } } });
  await c.nextJson('speaking');
});

test('interrupted arrives after the audio that preceded it', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  s.send({ serverContent: { modelTurn: { parts: [audioPart(pcm(960))] } } });
  s.send({ serverContent: { interrupted: true } });
  await c.nextJson('interrupted');
  assert.deepEqual(c.types().slice(1), ['speaking', 'binary', 'interrupted']);
});

test('tool calls round-trip through the shared tool dispatcher', async (t) => {
  const { gemini, host, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  s.send({ toolCall: { functionCalls: [{ id: 'c1', name: 'list_conductor_sessions', args: {} }] } });
  assert.deepEqual(await c.nextJson('tool'), { type: 'tool', phase: 'start', id: 'c1', name: 'list_conductor_sessions' });
  assert.deepEqual(await c.nextJson('tool'), { type: 'tool', phase: 'end', id: 'c1', name: 'list_conductor_sessions', ok: true });
  const r = await s.next((m) => m.toolResponse);
  const resp = r.toolResponse.functionResponses[0];
  assert.equal(resp.id, 'c1');
  assert.ok(resp.response.sessions.some((x) => x.sessionId === CONDUCTOR_A.id));

  s.send({ toolCall: { functionCalls: [{ id: 'c2', name: 'send_to_conductor', args: { session: 'cond-a', text: 'run it' } }] } });
  await c.nextJson('tool');
  assert.equal((await c.nextJson('tool')).ok, true);
  assert.equal(host.prompts.at(-1).text, 'run it');

  s.send({ toolCall: { functionCalls: [{ id: 'c3', name: 'no_such_tool', args: {} }] } });
  await c.nextJson('tool');
  assert.deepEqual(await c.nextJson('tool'), { type: 'tool', phase: 'end', id: 'c3', name: 'no_such_tool', ok: false, code: 'UNKNOWN_TOOL' });

  s.send({ toolCallCancellation: { ids: ['c9'] } });
  assert.deepEqual(await c.nextJson('tool'), { type: 'tool', phase: 'cancelled', ids: ['c9'] });
});

test('a finished conductor turn is injected as the page would inject it', async (t) => {
  const { gemini, host, app, connect } = await setup(t);
  const sse = sseClient(`${app.url}/api/events`);
  t.after(() => sse.close());
  await sse.ready;
  await sse.next('host');
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  assert.equal((await callTool(app, 'send_to_conductor', { session: 'cond-a', text: 'go' })).ok, true);
  host.finishTurn('cond-a', 'All green.');
  const announce = await sse.next('announce');
  const injected = await s.next((m) => m.realtimeInput?.text !== undefined);
  assert.equal(injected.realtimeInput.text, formatAnnouncement(announce.data));
  assert.match(injected.realtimeInput.text, /^CONDUCTOR UPDATE from "Alpha plan"/);
});

test('Gemini-side resumption keeps the watch socket and the conversation', async (t) => {
  const { gemini, connect, mints } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  resumptionUpdate(s, 'h1');
  s.send({ goAway: {} });
  assert.equal((await c.nextJson('state')).state, 'reconnecting');
  assert.equal((await c.nextJson('state')).state, 'live');
  assert.equal(mints()[1].body.bidiGenerateContentSetup.sessionResumption.handle, 'h1');
  assert.equal(c.ws.readyState, WebSocket.OPEN);
});

test('a dropped socket resumes with the handle and a fresh single-use token; queued updates follow ready', async (t) => {
  const { gemini, app, connect, mints } = await setup(t);
  const c1 = connect({ headers: { Authorization: 'Basic ' + Buffer.from('user:pw-SECRET-xyz').toString('base64') } });
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  c1.ws.terminate();
  assert.equal(await s0.closed, 1000, 'Gemini is closed at once, so nothing speaks into the void');
  const first = { sessionId: 'cond-a', title: 'Alpha plan', text: 'first update' };
  const second = { sessionId: 'cond-a', title: 'Alpha plan', text: 'second update' };
  app.deps.watch.announce(first);
  app.deps.watch.announce(second);

  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken, Authorization: 'Basic ' + Buffer.from('user:pw-SECRET-xyz').toString('base64') }, query: '?model=gemini-3.1-flash-live-preview' });
  const r2 = await c2.ready();
  assert.equal(r2.resumed, true);
  assert.equal(r2.model, r1.model, 'the stored model wins on a resume');
  assert.notEqual(r2.resumeToken, r1.resumeToken);
  assert.match(r2.resumeToken, RESUME_TOKEN_RE);
  assert.equal(mints()[1].body.bidiGenerateContentSetup.sessionResumption.handle, 'h1');
  const s1 = await gemini.session(1);
  await waitFor(() => textMsgs(s1).length === 2, { what: 'both queued updates' });
  assert.deepEqual(textMsgs(s1), [formatAnnouncement(first), formatAnnouncement(second)]);

  const c3 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  assert.equal((await c3.ready()).resumed, false, 'a used token starts a new conversation');
  assert.equal(await c2.closed, 4409);
});

test('a bounded queue keeps the newest updates and leads with the drop note', async (t) => {
  const { gemini, app, connect } = await setup(t, { watch: { maxQueued: 2 } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.terminate();
  await s0.closed;
  const a = (i) => ({ sessionId: 'cond-a', title: 'Alpha plan', text: `update ${i}` });
  for (let i = 1; i <= 4; i++) app.deps.watch.announce(a(i));
  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  await c2.ready();
  const s1 = await gemini.session(1);
  await waitFor(() => textMsgs(s1).length === 3, { what: 'marker and two updates' });
  assert.deepEqual(textMsgs(s1), [DROPPED_MARKER(2), formatAnnouncement(a(3)), formatAnnouncement(a(4))]);
  assert.ok(!DROPPED_MARKER(2).startsWith('CONDUCTOR UPDATE'));
});

test('the grace period ends a detached session', async (t) => {
  const timers = fakeTimers();
  const { gemini, connect } = await setup(t, { watch: { timers } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.terminate();
  await s0.closed;
  assert.equal(timers.pending(), 1, 'one grace timer is running');
  timers.fire();
  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  assert.equal((await c2.ready()).resumed, false);
});

test('a refused handle falls back to a fresh conversation', async (t) => {
  const { gemini, connect, mints } = await setup(t);
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  c1.ws.terminate();
  await s0.closed;
  gemini.setConnectMode('reject-once');
  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  assert.equal((await c2.ready()).resumed, false);
  assert.equal(mints().length, 3);
  assert.equal(mints()[1].body.bidiGenerateContentSetup.sessionResumption.handle, 'h1');
  assert.deepEqual(mints()[2].body.bidiGenerateContentSetup.sessionResumption, {});
});

test('a watch close 1000 ends the session and closes Gemini', async (t) => {
  const { gemini, connect } = await setup(t);
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.close(1000);
  assert.equal(await c1.closed, 1000);
  assert.equal(await s0.closed, 1000);
  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  assert.equal((await c2.ready()).resumed, false);
});

test('a peer that misses a pong is dropped and stays resumable', async (t) => {
  const intervals = fakeIntervals();
  const { gemini, connect } = await setup(t, { watchUpgrade: { timers: intervals } });
  const c1 = connect({ autoPong: false });
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  intervals.tick(); // pings
  intervals.tick(); // no pong came back
  await c1.closed;
  assert.equal(await s0.closed, 1000);
  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  assert.equal((await c2.ready()).resumed, true);
});

test('an Origin header, a wrong path and a malformed handshake are refused before any session exists', async (t) => {
  const { gemini, app, connect } = await setup(t);
  assert.equal(await connect({ headers: { Origin: 'https://evil.example' } }).refused, 403);
  assert.equal(await connect({ path: '/api/other' }).refused, 404);
  const plain = await req(`${app.url}/api/watch`);
  assert.equal(plain.status, 404, 'a plain GET (no upgrade) is not served');
  const malformed = await new Promise((resolve, reject) => {
    // An upgrade without Sec-WebSocket-Key: `ws` answers it itself.
    const r = http.request(`${app.url}/api/watch`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    r.on('error', reject);
    r.end();
  });
  assert.equal(malformed, 400);
  assert.equal(gemini.requests.length, 0, 'nothing reached Gemini');
});

test('bad frames and request values close with their codes', async (t) => {
  const { connect } = await setup(t);
  const closeCode = async (send) => {
    const c = connect();
    await c.ready();
    send(c.ws);
    return c.closed;
  };
  assert.equal(await closeCode((ws) => ws.send('hello')), 1003);
  assert.equal(await closeCode((ws) => ws.send(Buffer.alloc(3))), 1007);
  assert.equal(await closeCode((ws) => ws.send(Buffer.alloc(0))), 1007);
  assert.equal(await closeCode((ws) => ws.send(Buffer.alloc(MAX_AUDIO_FRAME_BYTES + 2))), 1009);
  const bad = connect({ query: '?model=nope' });
  const err = await bad.nextJson('error');
  assert.equal(err.code, 'UNKNOWN_MODEL');
  assert.equal(await bad.closed, 4400);
});

test('no API key: an error frame, then 4500', async (t) => {
  const { connect } = await setup(t, { key: false });
  const c = connect();
  assert.equal((await c.nextJson('error')).code, 'NO_API_KEY');
  assert.equal(await c.closed, 4500);
});

test('Gemini unreachable: the error frame carries GEMINI_ERROR', async (t) => {
  const { gemini, connect } = await setup(t);
  gemini.setMintFailure({ status: 500, body: { error: { message: 'boom' } } });
  const c = connect();
  const err = await c.nextJson('error');
  assert.equal(err.code, 'GEMINI_ERROR');
  assert.equal(await c.closed, 4500);
});

test('a second fresh connection supersedes the first', async (t) => {
  const { gemini, connect } = await setup(t);
  const c1 = connect();
  await c1.ready();
  const s0 = await gemini.session(0);
  const c2 = connect();
  await c2.ready();
  assert.equal(await c1.closed, 4409);
  assert.equal(await s0.closed, 1000, 'the superseded Gemini session is closed');
});

test('closeAll closes the watch with 1001 and ends the session', async (t) => {
  const { gemini, app, connect } = await setup(t);
  const c = connect();
  const r = await c.ready();
  const s0 = await gemini.session(0);
  app.deps.watchUpgrade.closeAll();
  assert.equal(await c.closed, 1001);
  assert.equal(await s0.closed, 1000);
  assert.ok(RESUME_TOKEN_RE.test(r.resumeToken));
});

test('a consumer with too much unsent data is closed 4508 and the bridge sees the socket go', async () => {
  const attached = [];
  const detached = [];
  const bridge = { attach: (ws, request) => { attached.push(request); ws.on('close', (code) => detached.push(code)); }, closeAll() {} };
  const up = createWatchUpgrade({ bridge, maxBufferedBytes: 100, timers: fakeIntervals(), log: () => {} });
  const stub = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closes: [],
    send(data) { this.sent.push(data); },
    close(code, reason) { this.closes.push([code, reason]); },
    terminate() { this.emit('close', 1006); },
    ping() {},
  });
  up.adopt(stub, { model: 'm', resumeToken: null });
  assert.equal(attached.length, 1);
  stub.send('a');
  stub.bufferedAmount = 100;
  stub.send('b');
  assert.deepEqual(stub.closes, [], 'at the limit is still fine');
  stub.bufferedAmount = 101;
  stub.send('c');
  stub.send('d');
  assert.deepEqual(stub.closes, [[4508, 'SLOW_CONSUMER']], 'closed once');
  assert.deepEqual(detached, [1006]);
  up.closeAll();
});

test('the page path is unchanged while a watch is attached', async (t) => {
  const { gemini, host, app, connect } = await setup(t);
  const sse = sseClient(`${app.url}/api/events`);
  t.after(() => sse.close());
  await sse.ready;
  await sse.next('host');
  const c = connect();
  await c.ready();
  await gemini.session(0);
  const token = await req(`${app.url}/api/token`, { method: 'POST', body: { model: MODELS[0].id } });
  assert.equal(token.status, 200);
  assert.match(token.json.token, /^auth_tokens\//);
  const list = await req(`${app.url}/api/tools/call`, { method: 'POST', body: { name: 'list_conductor_sessions' } });
  assert.equal(list.json.ok, true);
  await callTool(app, 'send_to_conductor', { session: 'cond-a', text: 'go' });
  host.finishTurn('cond-a', 'still announced');
  assert.equal((await sse.next('announce')).data.text, 'still announced');
});

test('nothing sent to the watch or logged carries the key, the resume token or Authorization', () => {
  assert.ok(allFrames.length > 40, 'the suite exercised many frames');
  for (const f of allFrames) {
    assert.ok(!f.includes(SENTINEL_KEY) && !f.includes(PREFIX), 'a frame leaked the key');
  }
  assert.ok(logs.length > 5, 'the bridge logged its lifecycle');
  const secrets = ['pw-SECRET-xyz', Buffer.from('user:pw-SECRET-xyz').toString('base64'), SENTINEL_KEY, PREFIX, 'Basic ', '/api/watch', 'x-code-live-resume'];
  const tokens = allFrames.flatMap((f) => (f.match(/"resumeToken":"([A-Za-z0-9_-]{43})"/) ?? []).slice(1));
  assert.ok(tokens.length >= 3, 'resume tokens were issued');
  for (const line of logs) {
    for (const s of [...secrets, ...tokens]) assert.ok(!line.includes(s), `a log line contains a secret: ${line}`);
  }
});
