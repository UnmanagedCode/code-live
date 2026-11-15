// Pins: the voice endpoint (/api/voice) is a thin audio pipe to a backend-held
// Gemini Live session. Upstream PCM reaches Gemini as realtimeInput audio (only
// once `ready`); Gemini audio, turn and tool events come back as the documented
// frames in order; conductor updates are injected as the page's text; a dropped
// socket is resumable once for the grace period with a rotating token,
// updates made meanwhile are queued (bounded, with a drop note); an Origin, a
// wrong path or a bad frame is refused; one voice session exists at a time; the
// upstream leg is bounded (real-time audio rate, Gemini socket backlog, connection
// rate); and no frame or log line carries the Gemini key, the resume token or
// Authorization.
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { formatAnnouncement } from '../frontend/src/lib/announcements.js';
import { MODELS } from '../src/models.js';
import net from 'node:net';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { RESUME_TOKEN_RE, MAX_AUDIO_FRAME_BYTES, TEXT_FRAME_REASON, parseVoiceRequest, CLOSE } from '../src/voiceProtocol.js';
import { DROPPED_MARKER, RESUME_GRACE_MS, MAX_QUEUED_ANNOUNCEMENTS, AUDIO_BYTES_PER_SEC, AUDIO_BURST_BYTES, MAX_UPSTREAM_BUFFERED_BYTES, MAX_CONNECTS, CONNECT_WINDOW_MS } from '../src/voiceBridge.js';
import { createVoiceUpgrade, PING_INTERVAL_MS, MAX_BUFFERED_BYTES, CLOSE_GRACE_MS } from '../src/voiceUpgrade.js';
import { startFakeGemini } from './fakes/fakeGemini.mjs';
import { startFakeHost } from './fakes/fakeHost.mjs';
import { startApp, req, sseClient, callTool, waitFor, SENTINEL_KEY, CONDUCTOR_A, WORKER } from './helpers.mjs';

// Every test waits on sockets and events; a regression must fail fast instead of hanging.
const test = (name, fn) => nodeTest(name, { timeout: 15000 }, fn);

const PREFIX = SENTINEL_KEY.slice(0, 12);
const TRANSCRIPT_SENTINEL = 'TRANSCRIPT-SENTINEL-7f3a91'; // spoken in transcripts and sent as client text; must never reach a log
const TEXT_SENTINEL = 'CLIENT-TEXT-SENTINEL-c84d02';
const allFrames = []; // every frame any client in this file received
const logs = []; // every line the bridge and transport logged

// Timers the test fires by hand.
function fakeTimers() {
  const queue = [];
  return {
    delays: [],
    setTimeout(fn, ms) { const h = { fn, unref() {} }; this.delays.push(ms); queue.push(h); return h; },
    clearTimeout(h) { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1); },
    fire() { for (const h of queue.splice(0)) h.fn(); },
    pending: () => queue.length,
  };
}
function fakeIntervals() {
  let fn = null;
  const timeouts = [];
  return {
    intervalMs: null,
    setInterval(f, ms) { fn = f; this.intervalMs = ms; return { unref() {} }; },
    clearInterval() { fn = null; },
    tick() { fn?.(); },
    setTimeout(f, ms) { const h = { f, ms, unref() {} }; timeouts.push(h); return h; },
    timeouts,
    fireTimeouts() { for (const h of timeouts.splice(0)) h.f(); },
  };
}

// Holds Gemini token mints (and so every Live connect) until released.
function makeGate() {
  let open = Promise.resolve();
  let release = () => {};
  return { hold() { open = new Promise((r) => { release = r; }); }, release() { release(); }, wait: () => open };
}

// A fake voice client: a `ws` client that records frames.
function voiceClient(app, { query = '', headers = {}, autoPong = true, path = '/api/voice', perMessageDeflate = false } = {}) {
  const ws = new WebSocket(app.url.replace('http', 'ws') + path + query, { headers, autoPong, perMessageDeflate });
  const frames = [];
  ws.on('error', () => {});
  ws.on('message', (data, binary) => {
    const f = binary ? { binary: true, data: Buffer.from(data) } : { binary: false, data: JSON.parse(data.toString('utf8')) };
    frames.push(f);
    allFrames.push(binary ? f.data.toString('latin1') : data.toString('utf8'));
  });
  const closeInfo = { reason: null };
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => { closeInfo.reason = reason.toString('utf8'); resolve(code); }));
  const refused = new Promise((resolve) => ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); }));
  const opened = new Promise((resolve) => ws.on('open', resolve));
  const json = (type) => (f) => !f.binary && f.data.type === type;
  const find = (pred) => frames.find((f) => !f._used && pred(f));
  return {
    ws,
    frames,
    closed,
    closeInfo,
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

async function setup(t, { voice = {}, voiceUpgrade = {}, key = true } = {}) {
  const gemini = await startFakeGemini();
  const host = await startFakeHost({ instances: [CONDUCTOR_A, WORKER] });
  const gate = makeGate();
  const clock = { t: 1000, now: () => clock.t };
  let appRef;
  const mintToken = async (modelId, resumeHandle) => { await gate.wait(); return appRef.deps.gemini.mintToken({ modelId, resumeHandle }); };
  const app = await startApp({ gemini, host, voice: { log: (l) => logs.push(l), now: clock.now, mintToken, ...voice }, voiceUpgrade: { log: (l) => logs.push(l), ...voiceUpgrade } });
  appRef = app;
  if (key) assert.equal((await req(`${app.url}/api/settings/api-key`, { method: 'PUT', body: { apiKey: SENTINEL_KEY } })).status, 200);
  const clients = [];
  const connect = (opts) => { const c = voiceClient(app, opts); clients.push(c); return c; };
  t.after(async () => {
    for (const c of clients) c.ws.terminate();
    await app.stop();
    await host.close();
    await gemini.close();
  });
  const mints = () => gemini.requests.filter((r) => r.url === '/v1beta/auth_tokens');
  return { gemini, host, app, connect, mints, gate, clock };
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
  s.send({ serverContent: { modelTurn: { parts: [audioPart(pcm(960, 2))] } } });
  await waitFor(() => c.frames.length === 6, { what: 'the next turn' });
  assert.deepEqual(c.types().slice(1), ['speaking', 'binary', 'interrupted', 'speaking', 'binary'], 'the turn after an interruption announces itself');
});

const transcripts = (c) => c.frames.filter((f) => !f.binary && f.data.type === 'transcript').map((f) => f.data);

test('the endpoint is /api/voice and /api/watch is gone', async (t) => {
  const { connect, mints } = await setup(t);
  assert.equal((await connect().ready()).resumed, false, '/api/voice reaches ready');
  const mintsBefore = mints().length;
  assert.equal(await connect({ path: '/api/watch' }).refused, 404, 'no alias for the old path');
  assert.equal(mints().length, mintsBefore, 'the refused upgrade minted nothing');
});

test('transcripts of both speakers reach the client as role-tagged increments, verbatim and in Gemini order', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  s.send({ serverContent: { inputTranscription: { text: 'Hel' } } });
  s.send({ serverContent: { inputTranscription: { text: 'lo' } } });
  s.send({ serverContent: { outputTranscription: { text: ' Hi' } } });
  s.send({ serverContent: { inputTranscription: { text: TRANSCRIPT_SENTINEL } } });
  await barrier(s, c);
  assert.deepEqual(transcripts(c), [
    { type: 'transcript', role: 'user', text: 'Hel' },
    { type: 'transcript', role: 'user', text: 'lo' },
    { type: 'transcript', role: 'model', text: ' Hi' },
    { type: 'transcript', role: 'user', text: TRANSCRIPT_SENTINEL },
  ]);
});

test('transcript chunks precede the turn closer carried in the same Gemini message', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  const both = { inputTranscription: { text: 'u' }, outputTranscription: { text: 'm' } };
  s.send({ serverContent: { modelTurn: { parts: [audioPart(pcm(480))] }, ...both, turnComplete: true } });
  await c.nextJson('turn_complete');
  assert.deepEqual(c.types().slice(1), ['speaking', 'binary', 'transcript', 'transcript', 'turn_complete']);
  assert.deepEqual(transcripts(c).map((x) => x.role), ['user', 'model']);
  s.send({ serverContent: { modelTurn: { parts: [audioPart(pcm(480, 2))] }, ...both, interrupted: true } });
  await c.nextJson('interrupted');
  assert.deepEqual(c.types().slice(6), ['speaking', 'binary', 'transcript', 'transcript', 'interrupted']);
});

test('an IN_PROGRESS turn closes no caption', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  s.send({ serverContent: { outputTranscription: { text: 'a' } } });
  s.send({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } });
  s.send({ serverContent: { outputTranscription: { text: 'b' } } });
  await barrier(s, c);
  assert.deepEqual(c.types().slice(1), ['transcript', 'transcript', 'interrupted'], 'no turn_complete between the two chunks');
});

test('only a non-empty string transcription is forwarded', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  s.send({ serverContent: { inputTranscription: { text: 42 } } });
  s.send({ serverContent: { outputTranscription: { text: '' } } });
  s.send({ serverContent: { inputTranscription: {} } });
  await barrier(s, c);
  assert.deepEqual(c.types().slice(1), ['interrupted']);
});

test('transcripts are live only: a resumed client gets none of the earlier turn', async (t) => {
  const { gemini, connect } = await setup(t);
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  s0.send({ serverContent: { outputTranscription: { text: 'before the drop' } } });
  await barrier(s0, c1);
  assert.equal(transcripts(c1).length, 1);
  c1.ws.terminate();
  await s0.closed;
  const c2 = connect(resumeWith(r1.resumeToken));
  assert.equal((await c2.ready()).resumed, true);
  const s1 = await gemini.session(1);
  await barrier(s1, c2);
  assert.deepEqual(c2.types(), ['ready', 'interrupted'], 'nothing of the earlier turn is replayed');
});

test('a text frame closes 1003 TEXT_NOT_SUPPORTED, reaches nothing and ends the session', async (t) => {
  const { gemini, connect } = await setup(t);
  let session = 0;
  for (const text of ['hello', JSON.stringify({ type: 'text', text: TEXT_SENTINEL })]) {
    const c = connect();
    const r = await c.ready();
    const s = await gemini.session(session++);
    c.ws.send(text);
    assert.equal(await c.closed, 1003);
    assert.equal(c.closeInfo.reason, 'TEXT_NOT_SUPPORTED');
    assert.deepEqual(textMsgs(s), [], 'nothing of the frame reached Gemini');
    assert.equal(await s.closed, 1000, 'the Gemini session ended with it');
    const again = connect(resumeWith(r.resumeToken));
    assert.equal((await again.ready()).resumed, false, 'the session is not resumable');
    again.ws.close(1000);
    await again.closed;
    session++;
  }
});

test('a client label names the session in the log, and a bad one is refused before any mint', async (t) => {
  const { connect, mints } = await setup(t);
  for (const bad of ['', 'x'.repeat(33), 'a%20b', '%0a', '%C3%A9', 'x%2Fy']) {
    assert.equal(await connect({ query: `?client=${bad}` }).refused, 400, `client=${bad}`);
  }
  for (const query of [`?client=watch&client=${'x'.repeat(33)}`, `?client=${'x'.repeat(33)}&client=watch`, '?client=watch&client=watch']) {
    assert.equal(await connect({ query }).refused, 400, `a repeated client param is refused: ${query}`);
  }
  assert.equal(mints().length, 0, 'no refused label minted a token');
  const before = logs.length;
  const c = connect({ query: '?client=watch' });
  await c.ready();
  c.ws.close(1000);
  await c.closed;
  const labelled = logs.slice(before);
  assert.ok(labelled.some((l) => l.includes('session started') && l.includes('watch')), 'the started line carries the label');
  assert.ok(labelled.some((l) => l.includes('session ended') && l.includes('watch')), 'the ended line carries the label');
  const mark = logs.length;
  const plain = connect();
  await plain.ready();
  plain.ws.close(1000);
  await plain.closed;
  assert.ok(logs.slice(mark).every((l) => !l.includes('client')), 'no label, no label text');
  assert.equal((await connect({ query: `?client=${'x'.repeat(32)}` }).ready()).resumed, false, 'a 32-character label is accepted');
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

test('Gemini-side resumption keeps the client socket and the conversation', async (t) => {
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

test('a dropped socket resumes with the handle and a new token; queued updates follow ready', async (t) => {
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
  app.deps.voice.announce(first);
  app.deps.voice.announce(second);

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
  assert.equal((await c3.ready()).resumed, false, 'a token replaced by a later ready no longer resumes');
  assert.equal(await c2.closed, 4409);
});

test('a bounded queue keeps the newest updates and leads with the drop note', async (t) => {
  const { gemini, app, connect } = await setup(t, { voice: { maxQueued: 2 } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.terminate();
  await s0.closed;
  const a = (i) => ({ sessionId: 'cond-a', title: 'Alpha plan', text: `update ${i}` });
  for (let i = 1; i <= 4; i++) app.deps.voice.announce(a(i));
  const c2 = connect({ headers: { 'X-Code-Live-Resume': r1.resumeToken } });
  assert.equal((await c2.ready()).resumed, false, 'Gemini never sent a handle, so the resume is a new conversation');
  const s1 = await gemini.session(1);
  await waitFor(() => textMsgs(s1).length === 3, { what: 'marker and two updates' });
  assert.deepEqual(textMsgs(s1), [DROPPED_MARKER(2), formatAnnouncement(a(3)), formatAnnouncement(a(4))]);
  assert.ok(!DROPPED_MARKER(2).startsWith('CONDUCTOR UPDATE'));

  // The flush drained the queue and the drop count: a later recycle replays nothing.
  resumptionUpdate(s1, 'h1');
  s1.send({ goAway: {} });
  assert.equal((await c2.nextJson('state')).state, 'reconnecting');
  assert.equal((await c2.nextJson('state')).state, 'live');
  const s2 = await gemini.session(2);
  c2.ws.send(pcm(3200)); // on the same Gemini socket after any flushed text, so text would be seen first
  await s2.next((m) => m.realtimeInput?.audio);
  assert.deepEqual(textMsgs(s2), []);
});

test('the grace period ends a detached session', async (t) => {
  const timers = fakeTimers();
  const { gemini, connect } = await setup(t, { voice: { timers } });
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

test('a client close 1000 ends the session and closes Gemini', async (t) => {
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
  const { gemini, connect } = await setup(t, { voiceUpgrade: { timers: intervals } });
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
  const plain = await req(`${app.url}/api/voice`);
  assert.equal(plain.status, 404, 'a plain GET (no upgrade) is not served');
  const malformed = await new Promise((resolve, reject) => {
    // An upgrade without Sec-WebSocket-Key: `ws` answers it itself.
    const r = http.request(`${app.url}/api/voice`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }, (res) => { res.resume(); resolve(res.statusCode); });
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
  assert.equal(await closeCode((ws) => ws.send(Buffer.alloc(16002))), 1009);
  assert.equal(await closeCode((ws) => ws.send('x'.repeat(16002))), 1009, 'a text frame over the limit is 1009, not 1003');
  assert.equal(await closeCode((ws) => ws.send('x'.repeat(16000))), 1003, 'a text frame within the limit is 1003');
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

test('closeAll closes the client with 1001 and ends the session', async (t) => {
  const timers = fakeTimers();
  const { gemini, app, connect } = await setup(t, { voice: { timers } });
  const c = connect();
  const r = await c.ready();
  const s0 = await gemini.session(0);
  app.deps.voiceUpgrade.closeAll();
  assert.equal(await c.closed, 1001);
  assert.equal(await s0.closed, 1000);
  assert.ok(RESUME_TOKEN_RE.test(r.resumeToken));
});

test('closeAll ends a detached session too: its grace timer is cleared and its token is dead', async (t) => {
  const timers = fakeTimers();
  const { gemini, app, connect } = await setup(t, { voice: { timers } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.terminate();
  await s0.closed;
  assert.equal(timers.pending(), 1);
  app.deps.voiceUpgrade.closeAll();
  assert.equal(timers.pending(), 0);
  assert.match(r1.resumeToken, RESUME_TOKEN_RE);
});

// A stand-in for a `ws` socket. `closesOnClose` models a peer that completes the close handshake.
function stubSocket({ closesOnClose = false } = {}) {
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closes: [],
    terminated: 0,
    send(data) { this.sent.push(data); },
    close(code, reason) {
      this.closes.push([code, reason]);
      if (closesOnClose) { this.readyState = 3; this.emit('close', code); }
    },
    terminate() { this.terminated++; this.readyState = 3; this.emit('close', 1006); },
    ping() {},
  });
}
const spyBridge = (detached = []) => ({ attach: (ws) => { ws.on('close', (code) => detached.push(code)); }, closeAll() {} });

test('a consumer with too much unsent data is closed 4508 and the bridge sees the socket go', async () => {
  const detached = [];
  const up = createVoiceUpgrade({ bridge: spyBridge(detached), maxBufferedBytes: 100, timers: fakeIntervals(), log: () => {} });
  const stub = stubSocket();
  up.adopt(stub, { model: 'm', resumeToken: null });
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

test('the page path is unchanged while a client is attached', async (t) => {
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

const resumeWith = (token, extra = {}) => ({ headers: { 'X-Code-Live-Resume': token }, ...extra });
const sendAudioFrames = (c, n, size) => { for (let i = 1; i <= n; i++) c.ws.send(pcm(size, i)); };

test('the documented bounds are these literal values', () => {
  assert.deepEqual(
    [MAX_AUDIO_FRAME_BYTES, RESUME_GRACE_MS, MAX_QUEUED_ANNOUNCEMENTS, PING_INTERVAL_MS, MAX_BUFFERED_BYTES, CLOSE_GRACE_MS, AUDIO_BYTES_PER_SEC, AUDIO_BURST_BYTES, MAX_UPSTREAM_BUFFERED_BYTES, MAX_CONNECTS, CONNECT_WINDOW_MS],
    [16000, 120000, 10, 20000, 2 * 1024 * 1024, 2000, 32000, 64000, 1024 * 1024, 10, 60000],
  );
  assert.deepEqual([CLOSE.RATE_LIMITED, CLOSE.UPSTREAM_STALLED, CLOSE.SUPERSEDED, CLOSE.SLOW_CONSUMER, CLOSE.SESSION_FAILED, CLOSE.BAD_REQUEST, CLOSE.UNSUPPORTED_DATA], [4429, 4509, 4409, 4508, 4500, 4400, 1003]);
  assert.equal(TEXT_FRAME_REASON, 'TEXT_NOT_SUPPORTED', 'a protocol string');
});

test('the defaults are what the constants say: ping interval, send backlog, grace delay and queue length', async (t) => {
  const intervals = fakeIntervals();
  const up = createVoiceUpgrade({ bridge: spyBridge(), timers: intervals, log: () => {} });
  const stub = stubSocket();
  up.adopt(stub, {});
  assert.equal(intervals.intervalMs, 20000);
  stub.bufferedAmount = 2 * 1024 * 1024;
  stub.send('x');
  assert.deepEqual(stub.closes, [], 'exactly 2 MiB unsent is allowed');
  stub.bufferedAmount += 1;
  stub.send('x');
  assert.equal(stub.closes[0][0], 4508);

  const timers = fakeTimers();
  const { gemini, app, connect } = await setup(t, { voice: { timers } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.terminate();
  await s0.closed;
  assert.deepEqual(timers.delays, [120000], 'the grace period');
  const a = (i) => ({ sessionId: 'cond-a', title: 'Alpha plan', text: `update ${i}` });
  for (let i = 1; i <= 12; i++) app.deps.voice.announce(a(i));
  const c2 = connect(resumeWith(r1.resumeToken));
  await c2.ready();
  const s1 = await gemini.session(1);
  await waitFor(() => textMsgs(s1).length === 11, { what: 'the marker and ten updates' });
  assert.equal(textMsgs(s1)[0], DROPPED_MARKER(2));
  assert.equal(textMsgs(s1)[10], formatAnnouncement(a(12)));
});

test('the frame size limit is exactly 16 000 bytes', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  const frame = pcm(16000, 4);
  c.ws.send(frame);
  const m = await s.next((x) => x.realtimeInput?.audio);
  assert.equal(m.realtimeInput.audio.data, frame.toString('base64'));
});

test('inbound audio is held to real time; the excess is dropped, counted and never forwarded', async (t) => {
  const { gemini, connect, clock } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  const mark = logs.length;
  sendAudioFrames(c, 5, 16000); // 80 000 B against a 64 000 B burst
  await waitFor(() => logs.slice(mark).some((l) => l.includes('is being dropped')), { what: 'the first drop' });
  await waitFor(() => audioMsgs(s).length === 4, { what: 'the four frames inside the burst' }); // they reach the fake over another socket
  clock.t += 500; // 16 000 B of refill
  c.ws.send(pcm(16000, 6));
  await waitFor(() => audioMsgs(s).length === 5, { what: 'the refilled frame' });
  assert.deepEqual(audioMsgs(s).map((m) => m.realtimeInput.audio.data), [1, 2, 3, 4, 6].map((i) => pcm(16000, i).toString('base64')), 'the fifth frame was dropped');
  for (let i = 0; i < 20; i++) { clock.t += 100; c.ws.send(pcm(3200, 7)); } // the client's own pace
  await waitFor(() => audioMsgs(s).length === 25, { what: 'every frame at the real-time pace' });
  // After real-time pacing the allowance is what the last 100 ms refilled, so a 500 ms frame is over it.
  clock.t += 100;
  c.ws.send(pcm(16000, 8));
  c.ws.close(1000);
  await c.closed;
  await waitFor(() => logs.slice(mark).some((l) => l.includes('dropped 2 audio frame(s)')), { what: 'the drop count' });
  assert.equal(audioMsgs(s).length, 25, 'the late big frame was dropped');
});

test('a Gemini socket that stops reading detaches the client with 4509, and it can resume', async (t) => {
  const timers = fakeTimers();
  const { gemini, connect, clock } = await setup(t, { voice: { maxUpstreamBuffered: 256 * 1024, timers } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  assert.equal(timers.pending(), 0, 'attached: no grace timer');
  s0.stopReading();
  let sent = 0;
  while (c1.ws.readyState === WebSocket.OPEN && sent < 6000) {
    for (let i = 0; i < 20; i++) { clock.t += 1000; c1.ws.send(pcm(16000)); sent++; } // always within the rate
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(sent < 6000, 'backlog never crossed the cap');
  assert.equal(await c1.closed, 4509, `closed after ${sent} frames`);
  assert.equal(timers.pending(), 1, 'detached once: one grace timer');
  const c2 = connect(resumeWith(r1.resumeToken));
  assert.equal((await c2.ready()).resumed, true);
  assert.equal(timers.pending(), 0, 'the resume cleared it; the socket close did not detach a second time');
});

test('connection attempts are rate limited, and a refused one leaves the live session alone', async (t) => {
  const { connect, clock } = await setup(t);
  let last;
  for (let i = 0; i < 10; i++) { last = connect(); await last.ready(); }
  const refused = connect();
  const err = await refused.nextJson('error');
  assert.deepEqual([err.code, err.retryAfterMs], ['RATE_LIMITED', 60000], 'the oldest attempt leaves the window in a full window');
  assert.equal(typeof err.message, 'string');
  assert.equal(await refused.closed, 4429);
  assert.equal(last.ws.readyState, WebSocket.OPEN, 'the live session was not superseded');
  clock.t += 59999;
  const still = connect();
  const again = await still.nextJson('error');
  assert.deepEqual([again.code, again.retryAfterMs], ['RATE_LIMITED', 1], 'the window has not passed; one ms is left');
  clock.t += 1;
  assert.match((await connect().ready()).resumeToken, RESUME_TOKEN_RE);
});

test('a token stays valid until the next ready: a drop before ready spends nothing, and a second use supersedes the pending attempt', async (t) => {
  const { gemini, connect, gate } = await setup(t);
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  c1.ws.terminate();
  await s0.closed;
  gate.hold();
  const c2 = connect(resumeWith(r1.resumeToken));
  await c2.opened;
  c2.ws.terminate(); // dropped after the upgrade, before ready
  await c2.closed;
  const c3 = connect(resumeWith(r1.resumeToken));
  await c3.opened;
  const c4 = connect(resumeWith(r1.resumeToken)); // a second use while c3 is pending
  await c4.opened;
  assert.equal(await c3.closed, 4409);
  gate.release();
  const r4 = await c4.ready();
  assert.equal(r4.resumed, true, 'the same session continued');
  assert.equal(c4.ws.readyState, WebSocket.OPEN);
  assert.equal(c3.frames.some((f) => !f.binary && f.data.type === 'ready'), false, 'the superseded attempt never became ready');
});

test('an unexpected Gemini close with no handle is SESSION_LOST with the Live detail, then 4500', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s0 = await gemini.session(0);
  s0.close(1011, 'boom');
  assert.deepEqual(await c.nextJson('error'), { type: 'error', code: 'SESSION_LOST', message: 'Gemini closed the connection (1011: boom)' });
  assert.equal(await c.closed, 4500);
});

test('an update made while reconnecting is spoken once Gemini is live again', async (t) => {
  const { gemini, app, connect, gate } = await setup(t);
  const c = connect();
  await c.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c);
  gate.hold();
  s0.send({ goAway: {} });
  assert.equal((await c.nextJson('state')).state, 'reconnecting');
  const a = { sessionId: 'cond-a', title: 'Alpha plan', text: 'during the recycle' };
  app.deps.voice.announce(a);
  gate.release();
  assert.equal((await c.nextJson('state')).state, 'live');
  const s1 = await gemini.session(1);
  await waitFor(() => textMsgs(s1).length === 1, { what: 'the queued update' });
  assert.deepEqual(textMsgs(s1), [formatAnnouncement(a)]);
});

test('an update made while the first connect is still in flight is spoken after ready', async (t) => {
  const { gemini, app, connect, gate } = await setup(t);
  gate.hold();
  const c = connect();
  await c.opened;
  const a = { sessionId: 'cond-a', title: 'Alpha plan', text: 'before ready' };
  app.deps.voice.announce(a);
  gate.release();
  await c.ready();
  const s0 = await gemini.session(0);
  await waitFor(() => textMsgs(s0).length === 1, { what: 'the queued update' });
  assert.deepEqual(textMsgs(s0), [formatAnnouncement(a)]);
});

test('a resume while the old socket is still open supersedes it: 4409, resumed, and its audio goes nowhere', async (t) => {
  const { gemini, connect } = await setup(t);
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  const c2 = connect(resumeWith(r1.resumeToken));
  assert.equal((await c2.ready()).resumed, true);
  assert.equal(await c1.closed, 4409);
  const s1 = await gemini.session(1);
  c1.ws.send(pcm(3200, 1)); // the superseded socket
  c2.ws.send(pcm(3200, 2));
  await s1.next((m) => m.realtimeInput?.audio);
  assert.deepEqual(audioMsgs(s1).map((m) => m.realtimeInput.audio.data), [pcm(3200, 2).toString('base64')]);
  assert.equal(audioMsgs(s0).length, 0);
});

test('a resume cancels the grace timer: firing timers afterwards leaves the session alive', async (t) => {
  const timers = fakeTimers();
  const { gemini, app, connect } = await setup(t, { voice: { timers } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  c1.ws.terminate();
  await s0.closed;
  assert.equal(timers.pending(), 1);
  const c2 = connect(resumeWith(r1.resumeToken));
  await c2.ready();
  assert.equal(timers.pending(), 0);
  timers.fire();
  assert.equal(c2.ws.readyState, WebSocket.OPEN);
  const a = { sessionId: 'cond-a', title: 'Alpha plan', text: 'still here' };
  app.deps.voice.announce(a);
  const s1 = await gemini.session(1);
  await waitFor(() => textMsgs(s1).length === 1, { what: 'the update' });
  assert.deepEqual(textMsgs(s1), [formatAnnouncement(a)]);
});

test('a 4508 through the real bridge detaches the client and the token resumes', async (t) => {
  const { gemini, connect } = await setup(t, { voiceUpgrade: { maxBufferedBytes: 64 * 1024 } });
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  c1.ws._socket.pause(); // the client stops reading
  let detached = false;
  s0.closed.then(() => { detached = true; });
  const part = audioPart(pcm(15000));
  for (let i = 0; i < 400 && !detached; i++) {
    for (let j = 0; j < 25; j++) s0.send({ serverContent: { modelTurn: { parts: [part] } } });
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(detached, 'the bridge dropped the slow client and closed Gemini');
  c1.ws.terminate();
  const c2 = connect(resumeWith(r1.resumeToken));
  assert.equal((await c2.ready()).resumed, true);
});

test('closeAll terminates a peer that never finishes closing, after a short grace', () => {
  const timers = fakeIntervals();
  const up = createVoiceUpgrade({ bridge: spyBridge(), timers, log: () => {} });
  const stuck = stubSocket(); // never answers the close frame
  const polite = stubSocket({ closesOnClose: true });
  up.adopt(stuck, {});
  up.adopt(polite, {});
  up.closeAll();
  assert.deepEqual(stuck.closes, [[1001, 'going away']]);
  assert.deepEqual(polite.closes, [[1001, 'going away']]);
  assert.deepEqual(timers.timeouts.map((h) => h.ms), [2000]);
  assert.equal(stuck.terminated, 0, 'not before the grace period');
  timers.fireTimeouts();
  assert.deepEqual([stuck.terminated, polite.terminated], [1, 0]);
});

test('a target that does not parse is refused 400 and the server keeps serving', async (t) => {
  assert.deepEqual(parseVoiceRequest({ url: '//', headers: {} }), { ok: false, status: 400 });
  const { gemini, app } = await setup(t);
  const { port } = new URL(app.url);
  const status = await new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), '127.0.0.1', () => {
      sock.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    });
    let buf = '';
    sock.on('data', (d) => { buf += d; });
    sock.on('close', () => resolve(buf.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.equal(status, 'HTTP/1.1 400 Bad Request');
  assert.equal((await req(`${app.url}/api/health`)).status, 200);
  assert.equal(gemini.requests.length, 0);
});

test('every spelling of an Origin header is refused 403 before any mint', async (t) => {
  const { gemini, connect } = await setup(t);
  for (const headers of [{ Origin: 'null' }, { Origin: '' }, { origin: 'https://evil.example' }, { Origin: ['https://a.example', 'https://b.example'] }]) {
    assert.equal(await connect({ headers }).refused, 403, JSON.stringify(headers));
  }
  assert.equal(gemini.requests.length, 0);
});

test('client pings are answered and a compression offer is declined', async (t) => {
  const { connect } = await setup(t);
  const c = connect({ perMessageDeflate: true });
  await c.ready();
  assert.equal(c.ws.extensions, '', 'no extension was negotiated');
  const ponged = new Promise((resolve) => c.ws.once('pong', resolve));
  c.ws.ping();
  await ponged;
});

test('a clock that jumps back or reads NaN adds no audio allowance', async (t) => {
  // The bridge reads the clock at the connect check, at attach, then once per audio frame after ready.
  const script = [1000, 1000, 1000, 1000, 1000, 1000, 1000, NaN, 0, 500];
  let last = 0;
  const now = () => { last = script.length > 0 ? script.shift() : last; return last; };
  const { gemini, connect } = await setup(t, { voice: { now } });
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  for (let i = 1; i <= 8; i++) c.ws.send(pcm(16000, i)); // frames 5, 6 (NaN) and 7 (back to 0) are over the burst
  await waitFor(() => audioMsgs(s).length === 5, { what: 'the refilled frame' });
  assert.deepEqual(audioMsgs(s).map((m) => m.realtimeInput.audio.data), [1, 2, 3, 4, 8].map((i) => pcm(16000, i).toString('base64')));
});

test('the connection cap counts resumes: the 11th upgrade is refused with retryAfterMs, and the session is untouched', async (t) => {
  const { gemini, connect, gate } = await setup(t);
  const c1 = connect();
  const r1 = await c1.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c1);
  c1.ws.terminate();
  await s0.closed;
  gate.hold(); // every attempt stays pending, so each supersedes the last and the token stays valid
  let last;
  for (let i = 0; i < 9; i++) { last = connect(resumeWith(r1.resumeToken)); await last.opened; }
  const refused = connect(resumeWith(r1.resumeToken));
  const err = await refused.nextJson('error');
  assert.deepEqual([err.code, err.retryAfterMs], ['RATE_LIMITED', 60000]);
  assert.equal(await refused.closed, 4429);
  assert.equal(last.ws.readyState, WebSocket.OPEN, 'the pending attempt was not superseded by the refused one');
  gate.release();
  assert.equal((await last.ready()).resumed, true, 'the same token still resumes');
});

test('audio frames dropped before a detach are counted by the detach path', async (t) => {
  const { connect } = await setup(t);
  const c = connect();
  await c.ready();
  const mark = logs.length;
  sendAudioFrames(c, 5, 16000);
  await waitFor(() => logs.slice(mark).some((l) => l.includes('is being dropped')), { what: 'the first drop' });
  c.ws.terminate(); // no close frame: the socket is lost, not hung up
  await waitFor(() => logs.slice(mark).some((l) => l.includes('dropped 1 audio frame(s)')), { what: 'the count' });
  assert.ok(logs.slice(mark).some((l) => l.includes('socket lost')), 'it was a detach');
});

test('a NaN or infinite clock reading never lifts the audio bound', async (t) => {
  // Clock reads: the connect check, attach (NaN), then one per frame after ready.
  const script = [1000, NaN, 1000, 1000, 1000, 1000, 1000, Infinity, 1500];
  let last = 0;
  const now = () => { last = script.length > 0 ? script.shift() : last; return last; };
  const { gemini, connect } = await setup(t, { voice: { now } });
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  for (let i = 1; i <= 7; i++) c.ws.send(pcm(16000, i)); // 5 is over the burst, 6 reads Infinity with no allowance
  await waitFor(() => audioMsgs(s).length === 5, { what: 'the refilled frame' });
  assert.deepEqual(audioMsgs(s).map((m) => m.realtimeInput.audio.data), [1, 2, 3, 4, 7].map((i) => pcm(16000, i).toString('base64')));
});

test('a clock that always reads NaN still caps connections, with a finite retryAfterMs', async (t) => {
  const { connect } = await setup(t, { voice: { now: () => NaN } });
  for (let i = 0; i < 10; i++) await connect().ready();
  const refused = connect();
  const err = await refused.nextJson('error');
  assert.deepEqual([err.code, err.retryAfterMs], ['RATE_LIMITED', 60000]);
  assert.equal(await refused.closed, 4429);
});

test('retryAfterMs is measured from the oldest attempt and rounds up', async (t) => {
  const { connect, clock } = await setup(t);
  for (let i = 0; i < 10; i++) { await connect().ready(); clock.t += 100; } // attempts at 1000 … 1900
  clock.t = 2000;
  const spread = connect();
  assert.equal((await spread.nextJson('error')).retryAfterMs, 59000, 'not 59900, which would be measured from the newest');
  assert.equal(await spread.closed, 4429);
});

test('a fractional remainder of the window reports 1 ms and is still refused', async (t) => {
  const { connect, clock } = await setup(t);
  for (let i = 0; i < 10; i++) await connect().ready();
  clock.t = 1000 + 59999.6; // 0.4 ms left: rounding to nearest would give 0 and admit the attempt
  const refused = connect();
  assert.equal((await refused.nextJson('error')).retryAfterMs, 1);
  assert.equal(await refused.closed, 4429);
});

test('a refused resume leaves the detached session, its token and its grace timer alone', async (t) => {
  const timers = fakeTimers();
  const { gemini, connect, clock } = await setup(t, { voice: { timers } });
  let last;
  let r;
  for (let i = 0; i < 10; i++) { last = connect(); r = await last.ready(); }
  const s9 = await gemini.session(9);
  resumptionUpdate(s9, 'h1');
  await barrier(s9, last);
  last.ws.terminate();
  await s9.closed;
  assert.deepEqual([timers.pending(), timers.delays], [1, [120000]]);
  const refused = connect(resumeWith(r.resumeToken));
  assert.equal((await refused.nextJson('error')).code, 'RATE_LIMITED');
  assert.equal(await refused.closed, 4429);
  assert.deepEqual([timers.pending(), timers.delays], [1, [120000]], 'the grace timer is the one armed at the detach');
  clock.t += 60000;
  const ok = connect(resumeWith(r.resumeToken));
  assert.equal((await ok.ready()).resumed, true, 'the same token still resumes');
});

const AUDIO_UP_SENTINEL = Buffer.from('CLIENT-AUDIO-SENTINEL-AB'); // even length
const AUDIO_DOWN_SENTINEL = Buffer.from('GEMINI-AUDIO-SENTINEL-CD');
const HEADER_SENTINEL = 'HEADER-SENTINEL-5b21e7';
const ORIGIN_SENTINEL = 'https://origin-sentinel-9c3f.example';
const WSKEY_SENTINEL = Buffer.from('wskey-sentinel-16').toString('base64'); // 16 bytes, as a real key
const QUERY_SENTINEL = 'QUERY-SENTINEL-77d0aa';
const PATH_SENTINEL = 'PATH-SENTINEL-31ce8b';
const BAD_LABEL_SENTINEL = 'BAD-LABEL-SENTINEL!';
const rawUpgrade = (app, target, headers) => new Promise((resolve, reject) => {
  const r = http.request(`${app.url}${target}`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', ...headers } }, (res) => { res.resume(); resolve(res.statusCode); });
  r.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
  r.on('error', reject);
  r.end();
});

test('audio and request values sent to the endpoint reach their target and are never logged', async (t) => {
  const { gemini, app, connect } = await setup(t);
  const c = connect({ query: `?client=watch&unknown=${QUERY_SENTINEL}`, headers: { 'X-Custom': HEADER_SENTINEL, Cookie: `sid=${HEADER_SENTINEL}`, Host: 'host-sentinel-4d1e.example' } });
  await c.ready();
  const s = await gemini.session(0);
  c.ws.send(AUDIO_UP_SENTINEL);
  const up = await s.next((m) => m.realtimeInput?.audio);
  assert.equal(up.realtimeInput.audio.data, AUDIO_UP_SENTINEL.toString('base64'), 'the sentinel audio reached Gemini');
  s.send({ serverContent: { modelTurn: { parts: [audioPart(AUDIO_DOWN_SENTINEL)] } } });
  assert.deepEqual((await c.next((f) => f.binary)).data, AUDIO_DOWN_SENTINEL, 'the sentinel audio reached the client');
  // Refused upgrades: an Origin, a wrong path and a bad label, each carrying sentinels in headers, query and the WebSocket key.
  const headers = { 'Sec-WebSocket-Key': WSKEY_SENTINEL, 'X-Custom': HEADER_SENTINEL };
  assert.equal(await rawUpgrade(app, `/api/voice?model=${QUERY_SENTINEL}`, { ...headers, Origin: ORIGIN_SENTINEL }), 403);
  assert.equal(await rawUpgrade(app, `/api/voice-${PATH_SENTINEL}?model=${QUERY_SENTINEL}`, headers), 404);
  assert.equal(await rawUpgrade(app, `/api/voice?client=${encodeURIComponent(BAD_LABEL_SENTINEL)}&model=${QUERY_SENTINEL}`, headers), 400);
  assert.ok(logs.some((l) => l.includes('refused upgrade')), 'the refused-upgrade path logged');
});

test('a text frame before ready closes 1003 TEXT_NOT_SUPPORTED, reaches nothing and ends the session', async (t) => {
  const { gemini, connect, gate, mints } = await setup(t);
  gate.hold(); // ready cannot happen yet
  const mark = logs.length;
  const c = connect();
  await c.opened;
  c.ws.send(JSON.stringify({ type: 'text', text: TEXT_SENTINEL }));
  assert.equal(await c.closed, 1003);
  assert.equal(c.closeInfo.reason, TEXT_FRAME_REASON);
  assert.ok(logs.slice(mark).some((l) => l.includes('session ended')), 'the session ended');
  gate.release();
  const next = connect();
  assert.equal((await next.ready()).resumed, false);
  assert.ok(mints().length >= 1);
  for (let i = 0; i < gemini.sessions.length; i++) assert.deepEqual(textMsgs(await gemini.session(i)), [], 'no Gemini session saw the text');
  assert.ok(!c.frames.some((f) => !f.binary && f.data.type === 'ready'), 'the closed client never became ready');
});

test('a start that throws is INTERNAL_ERROR with its fixed message, then 1011', async (t) => {
  let draws = 0;
  // The first draw mints the session token in attach; the second, in start, throws.
  const randomBytes = (n) => { if (++draws === 2) throw new Error('boom-SECRET-detail'); return nodeRandomBytes(n); };
  const { connect } = await setup(t, { voice: { randomBytes } });
  const c = connect();
  assert.deepEqual(await c.nextJson('error'), { type: 'error', code: 'INTERNAL_ERROR', message: 'internal error' });
  assert.equal(await c.closed, 1011);
  assert.ok(!allFrames.some((f) => f.includes('boom-SECRET-detail')), 'the cause is not sent to the client');
  assert.ok(!logs.some((l) => l.includes('boom-SECRET-detail')), 'the cause is not logged');
});

test('audio sent while reconnecting is discarded, not flushed on live', async (t) => {
  const { gemini, connect, gate } = await setup(t);
  const c = connect();
  await c.ready();
  const s0 = await gemini.session(0);
  resumptionUpdate(s0, 'h1');
  await barrier(s0, c);
  gate.hold();
  s0.send({ goAway: {} });
  assert.equal((await c.nextJson('state')).state, 'reconnecting');
  for (let i = 1; i <= 3; i++) c.ws.send(pcm(3200, i));
  // The server handles a socket's frames in order, so its pong (after the audio) marks them as handled while reconnecting.
  await new Promise((resolve) => { c.ws.once('pong', resolve); c.ws.ping(); });
  gate.release();
  assert.equal((await c.nextJson('state')).state, 'live');
  const s1 = await gemini.session(1);
  const marker = pcm(3200, 200);
  c.ws.send(marker);
  const m = await s1.next((x) => x.realtimeInput?.audio);
  assert.equal(m.realtimeInput.audio.data, marker.toString('base64'), 'the first audio Gemini gets after recovery is the one sent after live');
  assert.equal(audioMsgs(s1).length, 1);
  assert.equal(audioMsgs(s0).length, 0, 'nothing reached the old connection either');
});

test('a client close with any code but 1000 detaches the session, which stays resumable', async (t) => {
  const { gemini, connect } = await setup(t);
  let c = connect();
  let ready = await c.ready();
  for (const [i, code] of [4000, 1001].entries()) {
    const s = await gemini.session(i);
    resumptionUpdate(s, `h${i}`);
    await barrier(s, c);
    c.ws.close(code);
    await c.closed;
    assert.equal(await s.closed, 1000, `Gemini is closed at once after the client's ${code}`);
    c = connect(resumeWith(ready.resumeToken));
    ready = await c.ready();
    assert.equal(ready.resumed, true, `the session resumes after the client's ${code}`);
  }
});

test('a transcript chunk reaches the client before any closer is sent', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  s.send({ serverContent: { outputTranscription: { text: 'streaming' } } });
  assert.deepEqual((await c.nextJson('transcript')), { type: 'transcript', role: 'model', text: 'streaming' });
  assert.deepEqual(c.types(), ['ready', 'transcript'], 'delivered with no turn_complete or interrupted yet');
  s.send({ serverContent: { inputTranscription: { text: 'also streaming' } } });
  await c.nextJson('transcript');
  assert.deepEqual(c.types(), ['ready', 'transcript', 'transcript']);
});

test('the smallest accepted audio frame, 2 bytes, is forwarded', async (t) => {
  const { gemini, connect } = await setup(t);
  const c = connect();
  await c.ready();
  const s = await gemini.session(0);
  const frame = pcm(2, 5);
  c.ws.send(frame);
  const m = await s.next((x) => x.realtimeInput?.audio);
  assert.deepEqual(m.realtimeInput.audio, { data: frame.toString('base64'), mimeType: 'audio/pcm;rate=16000' });
});

test('the connection cap counts attempts that were accepted but failed', async (t) => {
  const { connect, mints } = await setup(t);
  for (let i = 0; i < MAX_CONNECTS; i++) {
    const c = connect({ query: '?model=nope' });
    assert.equal((await c.nextJson('error')).code, 'UNKNOWN_MODEL');
    assert.equal(await c.closed, 4400);
  }
  assert.equal(mints().length, 0, 'none of them reached Gemini');
  const refused = connect();
  const err = await refused.nextJson('error');
  assert.deepEqual([err.code, err.retryAfterMs], ['RATE_LIMITED', CONNECT_WINDOW_MS]);
  assert.equal(await refused.closed, CLOSE.RATE_LIMITED);
});

test('the client label has no authority: only the resume token resumes, and a resume may change the label', async (t) => {
  const { gemini, connect } = await setup(t);
  const c1 = connect({ query: '?client=watch' });
  await c1.ready();
  // The same label with no token, then with a wrong token, each starts fresh and supersedes.
  const c2 = connect({ query: '?client=watch' });
  assert.equal((await c2.ready()).resumed, false, 'the label alone does not resume');
  assert.equal(await c1.closed, CLOSE.SUPERSEDED);
  const c3 = connect({ query: '?client=watch', headers: { 'X-Code-Live-Resume': 'A'.repeat(43) } });
  assert.equal((await c3.ready()).resumed, false, 'a wrong token with the same label does not resume');
  assert.equal(await c2.closed, CLOSE.SUPERSEDED);
  // A valid token with a different label resumes, and the session takes the new label.
  const s2 = await gemini.session(2);
  resumptionUpdate(s2, 'h3');
  const r3 = { resumeToken: (c3.frames.find((f) => !f.binary && f.data.type === 'ready')).data.resumeToken };
  await barrier(s2, c3);
  c3.ws.terminate();
  await s2.closed;
  const mark = logs.length;
  const c4 = connect({ ...resumeWith(r3.resumeToken), query: '?client=phone' });
  assert.equal((await c4.ready()).resumed, true, 'the token resumes whatever the label');
  c4.ws.close(1000);
  await c4.closed;
  const after = logs.slice(mark);
  assert.ok(after.some((l) => l.includes('session resumed') && l.includes('(client phone)')), 'the resumed line carries the new label');
  assert.ok(after.every((l) => !l.includes('watch')), 'the old label is gone after the resume');
  assert.ok(after.some((l) => l.includes('session ended') && l.includes('(client phone)')));
});

test('nothing sent to the client or logged carries the key, the resume token, Authorization, a transcript or client text', () => {
  assert.ok(allFrames.length > 40, 'the suite exercised many frames');
  for (const f of allFrames) {
    assert.ok(!f.includes(SENTINEL_KEY) && !f.includes(PREFIX), 'a frame leaked the key');
  }
  assert.ok(logs.length > 5, 'the bridge logged its lifecycle');
  const secrets = ['pw-SECRET-xyz', Buffer.from('user:pw-SECRET-xyz').toString('base64'), SENTINEL_KEY, PREFIX, 'Basic ', '/api/voice', 'client=', 'x-code-live-resume', TRANSCRIPT_SENTINEL, TEXT_SENTINEL, HEADER_SENTINEL, ORIGIN_SENTINEL, WSKEY_SENTINEL, QUERY_SENTINEL, PATH_SENTINEL, BAD_LABEL_SENTINEL, 'host-sentinel-4d1e', AUDIO_UP_SENTINEL.toString('latin1'), AUDIO_UP_SENTINEL.toString('base64'), AUDIO_DOWN_SENTINEL.toString('latin1'), AUDIO_DOWN_SENTINEL.toString('base64')];
  assert.ok(allFrames.some((f) => f.includes(TRANSCRIPT_SENTINEL)), 'the sentinel transcript did reach a client, so its absence from the logs means something');
  const tokens = allFrames.flatMap((f) => (f.match(/"resumeToken":"([A-Za-z0-9_-]{43})"/) ?? []).slice(1));
  assert.ok(tokens.length >= 3, 'resume tokens were issued');
  for (const line of logs) {
    for (const s of [...secrets, ...tokens]) assert.ok(!line.includes(s), `a log line contains a secret: ${line}`);
  }
});
