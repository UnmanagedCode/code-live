// Pins: the backend's Live client (src/liveSession.js) connects with a minted
// token, decodes binary frames into events, round-trips tool calls through the
// tool dispatcher (skipping cancelled ones), injects text as realtimeInput, and resumes with
// the latest handle on goAway or a drop until it gives up. The mic pause gates
// audio only (one audioStreamEnd, text still flows), survives reconnects on the
// same handle, and is cleared by every state other than live/reconnecting. A
// socket constructor that throws with the URL fails the connect or the resume
// with a fixed message that carries neither the token nor the Gemini URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveSession, IDLE_AFTER_MS, MAX_PENDING_AUDIO_MS, MAX_PENDING_AUDIO_FRAMES } from '../src/liveSession.js';
import { CARRIED_CONTEXT_END } from '../src/liveSetup.js';
import { INPUT_RATE } from '../src/liveProtocol.js';
import { callTool } from '../src/tools.js';
import { startFakeGemini } from './fakes/fakeGemini.mjs';
import { startFakeHost } from './fakes/fakeHost.mjs';
import { startApp, waitFor, SENTINEL_KEY, CONDUCTOR_A, WORKER } from './helpers.mjs';

// The api the live hub gives the session: the backend's own mint and tool dispatcher.
const backendApi = (app) => ({
  mintToken: (model, handle, carried) => app.deps.gemini.mintToken({ modelId: model, resumeHandle: handle, carried }),
  callTool: (name, args) => callTool(name, args, app.deps.service),
});

async function setup(t, apiOverrides = {}, sessionOpts = {}) {
  const gemini = await startFakeGemini();
  const host = await startFakeHost({ instances: [CONDUCTOR_A, WORKER] });
  const app = await startApp({ gemini, host });
  await app.deps.keyStore.set(SENTINEL_KEY);
  const base = backendApi(app);
  const api = { ...base, ...(typeof apiOverrides === 'function' ? apiOverrides(base) : apiOverrides) }; // a function gets the backend's own api
  const events = [];
  const session = createLiveSession({ api, onEvent: (e) => events.push(e), resumeDelayMs: 0, ...sessionOpts });
  t.after(async () => { session.disconnect(); await app.stop(); await host.close(); await gemini.close(); });
  return { gemini, host, app, api, events, session };
}

const states = (events) => events.filter((e) => e.type === 'state').map((e) => e.state);
const mints = (gemini) => gemini.requests.filter((r) => r.url === '/v1beta/auth_tokens');

test('connect mints a token, sends an empty setup and goes live', async (t) => {
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.1-flash-live-preview');
  assert.equal(session.state, 'live');
  assert.deepEqual(states(events), ['connecting', 'live']);
  const s = await gemini.session(0);
  assert.deepEqual(s.messages[0], { setup: {} });
  assert.equal(mints(gemini)[0].body.bidiGenerateContentSetup.model, 'models/gemini-3.1-flash-live-preview');
});

test('binary server frames become events; empty messages are ignored', async (t) => {
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s = await gemini.session(0);
  s.send({});
  s.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAA=' } }] } } });
  s.send({ serverContent: { inputTranscription: { text: 'hello' } } });
  s.send({ serverContent: { outputTranscription: { text: 'hi there' } } });
  s.send({ serverContent: { interrupted: true } });
  s.send({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
  await waitFor(() => events.some((e) => e.type === 'turn_complete'));
  assert.deepEqual(events.filter((e) => e.type !== 'state'), [
    { type: 'audio', data: 'AAA=', mimeType: 'audio/pcm;rate=24000' },
    { type: 'input_transcript', text: 'hello' },
    { type: 'output_transcript', text: 'hi there' },
    { type: 'interrupted' },
    { type: 'turn_complete', interactionStatus: 'IDLE' },
  ]);
});

test('a tool call runs through the backend and returns a toolResponse', async (t) => {
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s = await gemini.session(0);
  s.send({ toolCall: { functionCalls: [{ id: 'call-1', name: 'list_conductor_sessions', args: {} }] } });
  const msg = await s.next((m) => m.toolResponse);
  const [resp] = msg.toolResponse.functionResponses;
  assert.equal(resp.id, 'call-1');
  assert.equal(resp.name, 'list_conductor_sessions');
  assert.equal(resp.response.ok, true);
  assert.deepEqual(resp.response.sessions.map((x) => x.sessionId), ['cond-a']);
  assert.deepEqual(events.find((e) => e.type === 'tool_call'), { type: 'tool_call', id: 'call-1', name: 'list_conductor_sessions', args: {} });
  assert.equal(events.find((e) => e.type === 'tool_result').result.ok, true);
});

test('a cancelled tool call sends no toolResponse; a failing one reports CLIENT_ERROR', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { gemini, events, session } = await setup(t, {
    callTool: async (name) => {
      if (name === 'slow') { await gate; return { ok: true }; }
      throw new Error('network down');
    },
  });
  await session.connect('gemini-3.8-live-extended-thinking');
  const s = await gemini.session(0);
  s.send({ toolCall: { functionCalls: [{ id: 'c-slow', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  s.send({ toolCallCancellation: { ids: ['c-slow'] } });
  await waitFor(() => events.some((e) => e.type === 'tool_cancelled'));
  release();
  await waitFor(() => events.some((e) => e.type === 'tool_result' && e.id === 'c-slow'));
  s.send({ toolCall: { functionCalls: [{ id: 'c-bad', name: 'broken', args: {} }] } });
  const msg = await s.next((m) => m.toolResponse);
  assert.deepEqual(msg.toolResponse.functionResponses, [{ id: 'c-bad', name: 'broken', response: { ok: false, code: 'CLIENT_ERROR', message: 'network down' } }]);
  assert.equal(s.messages.filter((m) => m.toolResponse).length, 1, 'the cancelled call got no response');
});

test('sendText and sendAudio frame realtimeInput; nothing is sent unless live', async (t) => {
  const { gemini, session } = await setup(t);
  session.sendText('too early');
  session.sendAudio('AAAA');
  await session.connect('gemini-3.8-live');
  const s = await gemini.session(0);
  session.sendText('CONDUCTOR UPDATE from "x":\nhi');
  session.sendAudio('AQID');
  assert.deepEqual(await s.next((m) => m.realtimeInput?.text), { realtimeInput: { text: 'CONDUCTOR UPDATE from "x":\nhi' } });
  assert.deepEqual(await s.next((m) => m.realtimeInput?.audio), { realtimeInput: { audio: { data: 'AQID', mimeType: 'audio/pcm;rate=16000' } } });
  assert.equal(s.messages.some((m) => JSON.stringify(m).includes('too early') || JSON.stringify(m).includes('AAAA')), false);
});

test('goAway resumes on a new socket with the latest handle', async (t) => {
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ sessionResumptionUpdate: { newHandle: '', resumable: false } });
  s0.send({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
  s0.send({ goAway: { timeLeft: '5s' } });
  const s1 = await gemini.session(1);
  assert.equal(await s0.closed, 1000, 'the old socket is closed normally');
  await waitFor(() => session.state === 'live' && states(events).includes('reconnecting'));
  assert.deepEqual(mints(gemini)[1].body.bidiGenerateContentSetup.sessionResumption, { handle: 'h2' });
  assert.deepEqual(s1.messages[0], { setup: {} });
  assert.deepEqual(states(events), ['connecting', 'live', 'reconnecting', 'live']);
  session.sendText('after resume');
  assert.ok(await s1.next((m) => m.realtimeInput?.text === 'after resume'));
});

test('an unexpected close resumes when a handle exists, else errors', async (t) => {
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  // Frames on one socket arrive in order: once this event is seen, so is the handle.
  s0.send({ serverContent: { turnComplete: true } });
  await waitFor(() => events.some((e) => e.type === 'turn_complete'));
  s0.close(1011, 'server restart');
  await gemini.session(1);
  await waitFor(() => session.state === 'live' && states(events).includes('reconnecting'));

  session.disconnect();
  events.length = 0;
  await session.connect('gemini-3.8-live');
  (await gemini.session(2)).close(1011, 'boom');
  await waitFor(() => session.state === 'error');
  assert.match(events.at(-1).detail, /1011/);
});

test('repeated resume failures end in error', async (t) => {
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  gemini.setConnectMode('reject');
  s0.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => session.state === 'error');
  assert.equal(mints(gemini).length, 6, 'one connect + five resume attempts');
  assert.match(events.at(-1).detail, /resume/);
});

test('a socket constructor that throws with the URL fails connect and resume with a fixed message', async (t) => {
  for (const throwFrom of [1, 2]) {
    let built = 0;
    class Throwing extends globalThis.WebSocket {
      constructor(url) {
        if (++built >= throwFrom) throw new Error(`Unexpected server response at ${url}`);
        super(url);
      }
    }
    const { gemini, events, session } = await setup(t, {}, { WebSocketImpl: Throwing });
    if (throwFrom === 1) {
      await session.connect('gemini-3.8-live');
      assert.equal(session.state, 'error');
    } else {
      await session.connect('gemini-3.8-live');
      const s0 = await gemini.session(0);
      s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
      s0.send({ goAway: { timeLeft: '1s' } });
      await waitFor(() => session.state === 'error');
      assert.equal(built, 6, 'one connect + five resume attempts');
    }
    const detail = events.at(-1).detail;
    assert.equal(detail, throwFrom === 1 ? 'Could not open the Gemini Live connection.' : 'Could not resume the session: Could not open the Gemini Live connection.');
  }
});

// Records every timer delay; resume waits fire at once, the setup timeout never does.
function recordingTimers(setupTimeoutMs) {
  const delays = [];
  return {
    delays,
    timers: {
      setTimeout: (fn, ms) => {
        delays.push(ms);
        if (ms === setupTimeoutMs) { const h = setTimeout(fn, ms); h.unref(); return h; }
        return setTimeout(fn, 1);
      },
      clearTimeout: (h) => clearTimeout(h),
    },
  };
}

test('resume attempts are spaced out and survive a few failed mints', async (t) => {
  // Pins: a resume whose mint fails waits resumeDelayMs * 2^(n-1) before the
  // next attempt, and the call is live again on the original handle once a
  // mint goes through.
  const { delays, timers } = recordingTimers(60000);
  let real;
  let resumeCalls = 0;
  const { gemini, app, events, session } = await setup(t, {
    mintToken: (model, h) => {
      if (h && ++resumeCalls <= 2) return Promise.reject(new Error('HTTP 503'));
      return real.mintToken(model, h);
    },
  }, { resumeDelayMs: 1000, setupTimeoutMs: 60000, timers });
  real = backendApi(app);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ goAway: { timeLeft: '1s' } });
  await gemini.session(1);
  await waitFor(() => session.state === 'live' && states(events).includes('reconnecting'));
  assert.equal(resumeCalls, 3, 'two rejected attempts, then one that went through');
  assert.deepEqual(delays.filter((ms) => ms !== 60000), [1000, 2000]);
  assert.deepEqual(mints(gemini)[1].body.bidiGenerateContentSetup.sessionResumption, { handle: 'h1' });
  assert.deepEqual(states(events), ['connecting', 'live', 'reconnecting', 'live']);
});

test('disconnect during the wait between resume attempts stops the loop', async (t) => {
  // Pins: a Disconnect while the resume loop waits ends in idle and the
  // pending wait mints nothing when it fires.
  // Resume waits are held until the test fires them; the setup timeout never fires.
  const waits = [];
  const timers = { setTimeout: (fn, ms) => { if (ms !== 15000) waits.push(fn); return 0; }, clearTimeout: () => {} };
  let mintCalls = 0;
  let real;
  const { gemini, app, events, session } = await setup(t, {
    mintToken: (model, h) => {
      if (!h) return real.mintToken(model, h);
      mintCalls++;
      return Promise.reject(new Error('HTTP 503'));
    },
  }, { resumeDelayMs: 1000, timers });
  real = backendApi(app);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => waits.length === 1);
  assert.equal(mintCalls, 1, 'the first resume attempt ran, the second is waiting');
  session.disconnect();
  assert.equal(session.state, 'idle');
  waits[0]();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mintCalls, 1, 'the abandoned wait mints nothing');
  assert.equal(session.state, 'idle');
  assert.equal(states(events).at(-1), 'idle');
});

test('disconnect goes idle and closes the socket', async (t) => {
  const { gemini, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  session.disconnect();
  assert.equal(session.state, 'idle');
  assert.equal(await s0.closed, 1000);
});

test('a handshake with no setupComplete times out: connect ends in error', async (t) => {
  const { gemini, events, session } = await setup(t, {}, { setupTimeoutMs: 30 });
  gemini.setConnectMode('silent');
  await session.connect('gemini-3.8-live');
  assert.equal(session.state, 'error');
  assert.match(events.at(-1).detail, /did not complete setup/);
  assert.ok(await (await gemini.session(0)).closed, 'the stalled socket is closed');
  // A new Connect works once the server answers again.
  gemini.setConnectMode('ok');
  await session.connect('gemini-3.8-live');
  assert.equal(session.state, 'live');
});

test('a stalled resume counts as a failed attempt', async (t) => {
  const { gemini, events, session } = await setup(t, {}, { setupTimeoutMs: 30 });
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  gemini.setConnectMode('silent');
  s0.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => session.state === 'error');
  assert.equal(mints(gemini).length, 6, 'one connect + five timed-out resume attempts');
  assert.equal(gemini.sessions.length, 6);
  assert.match(events.at(-1).detail, /did not complete setup/);
});

test('disconnect works while connecting and while reconnecting', async (t) => {
  const { gemini, events, session } = await setup(t, {}, { setupTimeoutMs: 60000 });
  gemini.setConnectMode('silent');
  const connecting = session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  assert.equal(session.state, 'connecting');
  session.disconnect();
  assert.equal(session.state, 'idle');
  // Closed from the client side (1000, or 1006 if still CONNECTING there).
  assert.ok([1000, 1006].includes(await s0.closed));
  await connecting;
  assert.equal(session.state, 'idle', 'the abandoned attempt does not report an error');

  gemini.setConnectMode('ok');
  await session.connect('gemini-3.8-live');
  const s1 = await gemini.session(1);
  s1.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  gemini.setConnectMode('silent');
  s1.send({ goAway: { timeLeft: '1s' } });
  const s2 = await gemini.session(2);
  assert.equal(session.state, 'reconnecting');
  session.disconnect();
  assert.equal(session.state, 'idle');
  assert.ok([1000, 1006].includes(await s2.closed));
  assert.equal(states(events).at(-1), 'idle');
  // A fresh connect is the only new mint: the abandoned resume loop stopped.
  gemini.setConnectMode('ok');
  await session.connect('gemini-3.8-live');
  assert.equal(session.state, 'live');
  assert.equal(mints(gemini).length, 4, 'connect, connect, one resume attempt, connect');
  assert.equal(gemini.sessions.length, 4);
});

test('a setup timer that fires synchronously still fails and closes the socket', async (t) => {
  const sockets = [];
  class Recording extends WebSocket {
    constructor(...a) { super(...a); sockets.push(this); }
  }
  const { events, session } = await setup(t, {}, {
    WebSocketImpl: Recording,
    setupTimeoutMs: 15000,
    timers: { setTimeout: (fn) => { fn(); return 0; }, clearTimeout: () => {} },
  });
  await session.connect('gemini-3.8-live');
  assert.equal(session.state, 'error');
  assert.equal(events.at(-1).detail, 'Gemini did not complete setup within 15 s');
  assert.equal(sockets.length, 1);
  assert.ok(sockets[0].readyState >= 2, 'the socket is closing or closed');
});

const micEvents = (events) => events.filter((e) => e.type === 'mic').map((e) => e.paused);

// Frames on one socket arrive in order: once the marker text is received, every
// earlier frame is already in s.messages, so absence can be asserted.
async function flushed(session, s, marker) {
  session.sendText(marker);
  await s.next((m) => m.realtimeInput?.text === marker);
}
const audioFrames = (s) => s.messages.filter((m) => m.realtimeInput?.audio).map((m) => m.realtimeInput.audio.data);
const streamEnds = (s) => s.messages.filter((m) => m.realtimeInput?.audioStreamEnd).length;

test('pauseMic sends one audioStreamEnd and drops audio until resumeMic; text still goes through', async (t) => {
  // Pins: a pause gates the mic only (announcements are still spoken), sends
  // audioStreamEnd exactly once, and leaves the socket, state and token alone.
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s = await gemini.session(0);
  session.sendAudio('AQID');
  await s.next((m) => m.realtimeInput?.audio);
  session.pauseMic();
  session.pauseMic();
  assert.equal(session.micPaused, true);
  await s.next((m) => m.realtimeInput?.audioStreamEnd);
  session.sendAudio('PAUSED');
  session.sendText('CONDUCTOR UPDATE from "x":\nhi');
  await s.next((m) => m.realtimeInput?.text);
  session.resumeMic();
  assert.equal(session.micPaused, false);
  session.sendAudio('BACK');
  await s.next((m) => m.realtimeInput?.audio?.data === 'BACK');
  assert.equal(s.messages.some((m) => JSON.stringify(m).includes('PAUSED')), false);
  assert.equal(streamEnds(s), 1);
  assert.deepEqual(states(events), ['connecting', 'live']);
  assert.deepEqual(micEvents(events), [true, false]);
  assert.equal(mints(gemini).length, 1);
  assert.equal(gemini.sessions.length, 1);
});

test('a pause survives goAway: the resumed socket stays gated until resumeMic', async (t) => {
  // Pins: the pause intent outlives reconnect() and never goes through
  // disconnect(), so the resumption handle is still used.
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ serverContent: { turnComplete: true } });
  await waitFor(() => events.some((e) => e.type === 'turn_complete'));
  session.pauseMic();
  s0.send({ goAway: { timeLeft: '5s' } });
  const s1 = await gemini.session(1);
  await waitFor(() => session.state === 'live' && states(events).includes('reconnecting'));
  assert.equal(session.micPaused, true);
  assert.deepEqual(mints(gemini)[1].body.bidiGenerateContentSetup.sessionResumption, { handle: 'h1' });
  session.sendAudio('X');
  await flushed(session, s1, 'marker');
  assert.deepEqual(audioFrames(s1), []);
  assert.equal(streamEnds(s1), 0);
  session.resumeMic();
  session.sendAudio('Y');
  await s1.next((m) => m.realtimeInput?.audio?.data === 'Y');
  assert.deepEqual(micEvents(events), [true, false]);
});

test('a pause survives an unexpected close with a handle', async (t) => {
  // Pins: the close-handler reconnect path keeps the pause, like goAway.
  const { gemini, events, session } = await setup(t);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ serverContent: { turnComplete: true } });
  await waitFor(() => events.some((e) => e.type === 'turn_complete'));
  session.pauseMic();
  s0.close(1011, 'server restart');
  const s1 = await gemini.session(1);
  await waitFor(() => session.state === 'live' && states(events).includes('reconnecting'));
  assert.equal(session.micPaused, true);
  session.sendAudio('X');
  await flushed(session, s1, 'marker');
  assert.deepEqual(audioFrames(s1), []);
  assert.equal(streamEnds(s1), 0);
});

test('pausing while reconnecting is kept when the resume lands', async (t) => {
  // Pins: a pause set with no socket sends nothing and is kept once the resume completes.
  const { gemini, events, session } = await setup(t, {}, { setupTimeoutMs: 30 });
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  gemini.setConnectMode('silent');
  s0.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => session.state === 'reconnecting');
  session.pauseMic();
  gemini.setConnectMode('ok');
  await waitFor(() => session.state === 'live');
  assert.equal(session.micPaused, true);
  assert.deepEqual(micEvents(events), [true]);
  session.sendAudio('X');
  const last = await gemini.session(gemini.sessions.length - 1);
  await flushed(session, last, 'marker');
  for (const sock of gemini.sessions) {
    assert.deepEqual(audioFrames(sock), []);
    assert.equal(streamEnds(sock), 0);
  }
});

test('pauseMic and resumeMic are no-ops in idle, connecting and error', async (t) => {
  // Pins: a pause needs a live or reconnecting session. Pausing anywhere else
  // sets no flag (a stale one would survive into the next live state) and emits no event.
  const { gemini, events, session } = await setup(t, {}, { setupTimeoutMs: 60000 });
  const inert = (where) => {
    session.pauseMic();
    session.resumeMic();
    assert.equal(session.micPaused, false, where);
    assert.deepEqual(micEvents(events), [], where);
  };
  inert('idle');

  gemini.setConnectMode('silent');
  const connecting = session.connect('gemini-3.8-live');
  await gemini.session(0);
  assert.equal(session.state, 'connecting');
  inert('connecting');
  session.disconnect();
  await connecting;

  gemini.setConnectMode('reject');
  await session.connect('gemini-3.8-live');
  assert.equal(session.state, 'error');
  inert('error');
});

test('disconnect, a failed resume and a no-handle close all clear the pause', async (t) => {
  // Pins: a pause lasts only through live/reconnecting; any other state ends it.
  const { gemini, events, session } = await setup(t);
  // A: disconnect
  await session.connect('gemini-3.8-live');
  session.pauseMic();
  session.disconnect();
  assert.equal(session.micPaused, false);
  assert.deepEqual(micEvents(events), [true, false]);
  await session.connect('gemini-3.8-live');
  const s1 = await gemini.session(1);
  session.sendAudio('A');
  await s1.next((m) => m.realtimeInput?.audio?.data === 'A');
  // B: resume fails
  s1.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s1.send({ serverContent: { turnComplete: true } });
  await waitFor(() => events.some((e) => e.type === 'turn_complete'));
  session.pauseMic();
  gemini.setConnectMode('reject');
  s1.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => session.state === 'error');
  assert.equal(session.micPaused, false);
  // C: close without a handle
  gemini.setConnectMode('ok');
  await session.connect('gemini-3.8-live');
  const s = await gemini.session(gemini.sessions.length - 1);
  session.pauseMic();
  assert.equal(session.micPaused, true);
  s.close(1011, 'boom');
  await waitFor(() => session.state === 'error');
  assert.equal(session.micPaused, false);
  assert.deepEqual(micEvents(events), [true, false, true, false, true, false]);
});

// Invariant: connect(model, handle) opens the first socket with that handle and exposes it as resumeHandle until the
// server replaces it; connect(model) (the page) sends no handle; disconnect() clears it.
test('connect accepts a resume handle and exposes the latest one', async (t) => {
  const { gemini, session } = await setup(t);
  assert.equal(session.resumeHandle, null);
  await session.connect('gemini-3.8-live', 'h0');
  assert.deepEqual(mints(gemini)[0].body.bidiGenerateContentSetup.sessionResumption, { handle: 'h0' });
  assert.equal(session.resumeHandle, 'h0');
  const s0 = await gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h9', resumable: true } });
  await waitFor(() => session.resumeHandle === 'h9');
  session.disconnect();
  assert.equal(session.resumeHandle, null);
  await session.connect('gemini-3.8-live');
  assert.deepEqual(mints(gemini)[1].body.bidiGenerateContentSetup.sessionResumption, {}, 'the page path sends no handle');
  assert.equal(session.resumeHandle, null);
});

// Invariant: bufferedAmount reads the current socket's unsent bytes: 0 with no socket, positive right after a send
// to a peer that is not reading, 0 again after disconnect().
test('bufferedAmount is 0 without a socket and counts unsent bytes while live', { timeout: 15000 }, async (t) => {
  const { gemini, session } = await setup(t);
  assert.equal(session.bufferedAmount, 0);
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.stopReading();
  session.sendAudio(Buffer.alloc(16000).toString('base64'));
  assert.ok(session.bufferedAmount > 0, `buffered ${session.bufferedAmount}`);
  session.disconnect();
  assert.equal(session.bufferedAmount, 0);
});

// --- lazy reconnect, fresh-session fallback, buffered audio ---

const NOT_FOUND = { code: 1008, reason: 'BidiGenerateContent session not found or expired' };
const clockOf = () => { const c = { t: 5_000_000 }; c.now = () => c.t; return c; };
const textOf = (setup) => setup.systemInstruction.parts[0].text;
const setupOfMint = (gemini, i) => mints(gemini)[i].body.bidiGenerateContentSetup;

// A connected session on `h1`, with the server's handle update already processed.
async function connected(t, apiOverrides = {}, sessionOpts = {}) {
  const ctx = await setup(t, apiOverrides, sessionOpts);
  await ctx.session.connect('gemini-3.8-live');
  const s0 = await ctx.gemini.session(0);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ serverContent: { turnComplete: true } });
  await waitFor(() => ctx.events.some((e) => e.type === 'turn_complete'));
  return { ...ctx, s0 };
}

test('a close while idle keeps the handle and mints nothing; unmuting wakes it with the same handle', async (t) => {
  // Pins: lazy reconnect (an idle close is dormant, not a resume), the unmute wake event, resume-first on the kept handle.
  const clock = clockOf();
  const { gemini, events, session, s0 } = await connected(t, {}, { now: clock.now });
  session.pauseMic();
  clock.t += IDLE_AFTER_MS;
  s0.close(1008, 'Session closed due to client inactivity');
  await waitFor(() => session.state === 'dormant');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mints(gemini).length, 1, 'nothing was minted while dormant');
  assert.equal(session.micPaused, true, 'the pause is kept while dormant');
  session.resumeMic();
  await gemini.session(1);
  await waitFor(() => session.state === 'live');
  assert.deepEqual(setupOfMint(gemini, 1).sessionResumption, { handle: 'h1' });
  assert.deepEqual(states(events), ['connecting', 'live', 'dormant', 'reconnecting', 'live']);
});

test('a close within IDLE_AFTER_MS of activity, or with a tool call in flight, resumes at once', async (t) => {
  // Pins: an active close keeps today's eager resume; the idle rule needs no tool in flight.
  const clock = clockOf();
  let release;
  const gate = new Promise((r) => { release = r; });
  const { gemini, events, session, s0 } = await connected(t, { callTool: async () => { await gate; return { ok: true }; } }, { now: clock.now });
  clock.t += IDLE_AFTER_MS - 1;
  s0.close(1011, 'recycle');
  await gemini.session(1);
  await waitFor(() => session.state === 'live' && states(events).includes('reconnecting'));
  assert.ok(!states(events).includes('dormant'));

  const s1 = gemini.sessions[1];
  s1.send({ toolCall: { functionCalls: [{ id: 'c1', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  clock.t += IDLE_AFTER_MS * 10;
  s1.close(1011, 'recycle');
  await gemini.session(2);
  await waitFor(() => mints(gemini).length === 3 && session.state === 'live');
  assert.ok(!states(events).includes('dormant'), 'a tool in flight is activity');
  release();
});

test('goAway while idle mints nothing; the close that follows makes the session dormant', async (t) => {
  // Pins: an idle goAway waits for the close instead of resuming.
  const clock = clockOf();
  const lines = [];
  const { gemini, events, session, s0 } = await connected(t, {}, { now: clock.now, log: (l) => lines.push(l) });
  session.pauseMic();
  clock.t += IDLE_AFTER_MS;
  s0.send({ goAway: { timeLeft: '30s' } });
  s0.close(1008, 'Session closed due to client inactivity');
  await waitFor(() => session.state === 'dormant');
  assert.equal(mints(gemini).length, 1);
  assert.equal(gemini.sessions.length, 1);
  assert.ok(!states(events).includes('reconnecting'));
  assert.ok(lines.some((l) => l.startsWith('goAway')), 'the goAway is logged');
});

test('mic audio while dormant wakes the session and is buffered, then sent in order before any text; frames past the bound are dropped and counted', async (t) => {
  // Pins: buffering (ordering, the MAX_PENDING_AUDIO_MS bound, newest dropped) and the audio wake event.
  const clock = clockOf();
  const lines = [];
  const { gemini, session, s0 } = await connected(t, {}, { now: clock.now, log: (l) => lines.push(l) });
  clock.t += IDLE_AFTER_MS;
  s0.close(1008, 'Session closed due to client inactivity');
  await waitFor(() => session.state === 'dormant');
  const bytesPerSecond = INPUT_RATE * 2;
  const frame = (i) => Buffer.alloc(bytesPerSecond, i + 1).toString('base64'); // one second of audio
  const sent = Array.from({ length: MAX_PENDING_AUDIO_MS / 1000 + 2 }, (_, i) => frame(i));
  for (const f of sent) session.sendAudio(f);
  const s1 = await gemini.session(1);
  await waitFor(() => session.state === 'live');
  session.sendText('after the audio');
  await s1.next((m) => m.realtimeInput?.text === 'after the audio');
  assert.deepEqual(audioFrames(s1), sent.slice(0, MAX_PENDING_AUDIO_MS / 1000));
  const at = (pred) => s1.messages.findIndex(pred);
  assert.ok(at((m) => m.realtimeInput?.audio) < at((m) => m.realtimeInput?.text), 'audio precedes the text');
  assert.ok(lines.some((l) => /dropped 2 audio frame/.test(l)));
  assert.ok(lines.some((l) => /replayed 15 buffered audio frame/.test(l)));
});

test('audio sent while an eager resume is under way is replayed, and a pause meanwhile adds one audioStreamEnd after it', async (t) => {
  // Pins: buffering in the eager path, and the audioStreamEnd owed when the mic was paused during the replay.
  const clock = clockOf();
  let release;
  const gate = new Promise((r) => { release = r; });
  const { gemini, events, session, s0 } = await connected(t, (base) => ({ mintToken: (m, h, c) => (h ? gate.then(() => base.mintToken(m, h, c)) : base.mintToken(m, h, c)) }), { now: clock.now });
  s0.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => session.state === 'reconnecting');
  session.sendAudio('QUJD');
  session.sendAudio('REVG');
  session.pauseMic();
  release();
  const s1 = await gemini.session(1);
  await waitFor(() => session.state === 'live');
  await flushed(session, s1, 'marker');
  assert.deepEqual(audioFrames(s1), ['QUJD', 'REVG']);
  assert.equal(streamEnds(s1), 1);
  const at = (pred) => s1.messages.findIndex(pred);
  assert.ok(at((m) => m.realtimeInput?.audioStreamEnd) > at((m) => m.realtimeInput?.audio?.data === 'REVG'));
  assert.deepEqual(micEvents(events), [true]);
});

for (const rejection of [NOT_FOUND, { code: 1008, reason: 'Requested entity was not found' }]) {
  test(`a resume rejected with "${rejection.reason}" is never retried: one fresh session opens with the carried context, announced before live`, async (t) => {
    // Pins: the handle is sent once; the fresh mint has no handle and the carried text; fresh_session precedes live.
    const carries = [];
    const { gemini, events, session, s0 } = await connected(t, { carryContext: async () => { carries.push(1); return { text: 'CARRIED-TEXT', source: 'summary' }; } });
    gemini.setResumeRejection(rejection);
    s0.close(1011, 'recycle');
    await gemini.session(1);
    await waitFor(() => session.state === 'live' && events.some((e) => e.type === 'fresh_session'));
    assert.equal(mints(gemini).length, 3, 'connect, one resume with the handle, one fresh');
    assert.deepEqual(setupOfMint(gemini, 1).sessionResumption, { handle: 'h1' });
    assert.deepEqual(setupOfMint(gemini, 2).sessionResumption, {});
    assert.ok(textOf(setupOfMint(gemini, 2)).endsWith(`CARRIED-TEXT\n${CARRIED_CONTEXT_END}`));
    assert.equal(carries.length, 1);
    const kinds = events.map((e) => (e.type === 'state' ? e.state : e.type)).filter((k) => ['reconnecting', 'fresh_session', 'live', 'error'].includes(k));
    assert.deepEqual(kinds, ['live', 'reconnecting', 'fresh_session', 'live']);
    assert.equal(events.find((e) => e.type === 'fresh_session').source, 'summary');
  });
}

test('transient resume failures (1011, 1008 invalid token) still retry up to maxResumeFailures, with no fresh session', async (t) => {
  // Pins: only a handle-gone rejection falls back; anything else keeps the retry loop.
  for (const rejection of [{ code: 1011, reason: 'internal error' }, { code: 1008, reason: 'invalid token' }]) {
    const carries = [];
    const { gemini, events, session, s0 } = await connected(t, { carryContext: async () => { carries.push(1); return { text: 'X', source: 'summary' }; } });
    gemini.setResumeRejection(rejection);
    const before = mints(gemini).length;
    s0.close(1011, 'recycle');
    await waitFor(() => session.state === 'error');
    assert.equal(mints(gemini).length - before, 5, 'five resume attempts');
    assert.equal(carries.length, 0);
    assert.ok(!events.some((e) => e.type === 'fresh_session'));
    session.disconnect();
  }
});

test('a fresh session that cannot be opened ends in error after one attempt', async (t) => {
  // Pins: no loop after a fallback; the error says the new session could not be opened.
  let fresh = 0;
  const { gemini, events, session, s0 } = await connected(t, (base) => ({
    carryContext: async () => ({ text: 'C', source: 'tail' }),
    mintToken: (m, h, c) => {
      if (!h && fresh++ > 0) return Promise.reject(new Error('HTTP 503'));
      return base.mintToken(m, h, c);
    },
  }));
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  await waitFor(() => session.state === 'error');
  assert.equal(fresh, 2, 'the connect, then one fresh attempt');
  assert.equal(mints(gemini).length, 2, 'connect and the rejected resume reached Gemini; the fresh attempt did not');
  assert.match(events.at(-1).detail, /new one could not be opened: HTTP 503/);
});

test('the carried context rides every later mint of the fresh session, resumes included', async (t) => {
  // Pins: a recycle of the fresh session does not lose the carried text.
  const { gemini, events, session, s0 } = await connected(t, { carryContext: async () => ({ text: 'CARRIED-TEXT', source: 'summary' }) });
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  const s2 = await gemini.session(1);
  await waitFor(() => events.some((e) => e.type === 'fresh_session') && session.state === 'live');
  gemini.setResumeRejection(null);
  s2.send({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
  s2.send({ serverContent: { turnComplete: true } });
  await waitFor(() => events.filter((e) => e.type === 'turn_complete').length === 2);
  s2.send({ goAway: { timeLeft: '1s' } });
  await gemini.session(2);
  await waitFor(() => mints(gemini).length === 4 && session.state === 'live');
  assert.deepEqual(setupOfMint(gemini, 3).sessionResumption, { handle: 'h2' });
  assert.ok(textOf(setupOfMint(gemini, 3)).endsWith(`CARRIED-TEXT\n${CARRIED_CONTEXT_END}`));
});

test('a tool call in flight at the fallback gets no toolResponse on the fresh socket', async (t) => {
  // Pins: a late result of an abandoned session never reaches the fresh one.
  let release;
  const gate = new Promise((r) => { release = r; });
  const { gemini, events, session, s0 } = await connected(t, { callTool: async () => { await gate; return { ok: true }; }, carryContext: async () => ({ text: 'C', source: 'tail' }) });
  s0.send({ toolCall: { functionCalls: [{ id: 'c-late', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  const s1 = await gemini.session(1);
  await waitFor(() => events.some((e) => e.type === 'fresh_session') && session.state === 'live');
  release();
  await waitFor(() => events.some((e) => e.type === 'tool_result'));
  await flushed(session, s1, 'marker');
  assert.equal(s1.messages.filter((m) => m.toolResponse).length, 0);
});

test('disconnect while dormant, or while the carry is being built, goes idle and mints nothing more', async (t) => {
  // Pins: abandonment in the two new waiting states.
  const clock = clockOf();
  const a = await connected(t, {}, { now: clock.now });
  clock.t += IDLE_AFTER_MS;
  a.s0.close(1008, 'Session closed due to client inactivity');
  await waitFor(() => a.session.state === 'dormant');
  a.session.disconnect();
  assert.equal(a.session.state, 'idle');
  a.session.resumeMic();
  a.session.sendAudio('QUJD');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mints(a.gemini).length, 1);

  let release;
  const gate = new Promise((r) => { release = r; });
  const b = await connected(t, { carryContext: () => gate.then(() => ({ text: 'C', source: 'tail' })) });
  b.gemini.setResumeRejection(NOT_FOUND);
  b.s0.close(1011, 'recycle');
  await waitFor(() => mints(b.gemini).length === 2);
  b.session.disconnect();
  release();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(b.session.state, 'idle');
  assert.equal(mints(b.gemini).length, 2, 'no fresh mint after the disconnect');
});

test('log lines carry closes, handle fingerprints and outcomes, never the handle, token or key', async (t) => {
  // Pins: reconnect logging content, and that no secret reaches it.
  const lines = [];
  const { gemini, session, s0 } = await connected(t, { carryContext: async () => ({ text: 'C', source: 'summary' }) }, { log: (l) => lines.push(l) });
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  await waitFor(() => lines.some((l) => l.startsWith('fresh session live')));
  const joined = lines.join('\n');
  assert.match(joined, /socket closed \(code 1011: recycle\) during live, state live/);
  assert.match(joined, /resume attempt 1\/5 \(handle fp [0-9a-f]{8}\)/);
  assert.match(joined, /handle fp [0-9a-f]{8} rejected \(1008: BidiGenerateContent session not found or expired\): opening a fresh session/);
  assert.match(joined, /fresh session live \(context summary, 1 chars\)/);
  for (const secret of ['h1"', ' h1', 'auth_tokens/', 'access_token', SENTINEL_KEY]) assert.ok(!joined.includes(secret), `a log line carries ${secret}`);
  session.disconnect();
});

// --- review round 1 ---

test('upstream text cannot forge a log line or an ended detail: a close reason, goAway.timeLeft or a mint error with line breaks is one clean line, and the detail is capped', async (t) => {
  // Pins: closeText-style sanitising of every upstream string that reaches a log or setState('error').
  const lines = [];
  const a = await connected(t, {}, { log: (l) => lines.push(l) });
  a.gemini.setResumeRejection({ code: 1011, reason: 'boom\nforged log line' });
  a.s0.send({ goAway: { timeLeft: '1s\nforged timeleft' } });
  await waitFor(() => a.session.state === 'error');
  const detail = a.events.at(-1).detail;
  assert.ok(lines.some((l) => l.includes('forged log line')) && lines.some((l) => l.includes('forged timeleft')), 'the text is logged (positive control)');
  for (const l of lines) assert.ok(!/[\n\r]/.test(l), `a log line holds a line break: ${JSON.stringify(l)}`);
  assert.ok(!/[\n\r]/.test(detail) && detail.length <= 300);
  a.session.disconnect();

  const b = await connected(t, (base) => ({ mintToken: (m, h, c) => (h ? Promise.reject(new Error(`${'x'.repeat(1000)}\nforged`)) : base.mintToken(m, h, c)) }), { log: (l) => lines.push(l) });
  b.s0.send({ goAway: { timeLeft: '1s' } });
  await waitFor(() => b.session.state === 'error');
  const long = b.events.at(-1).detail;
  assert.ok(!/[\n\r]/.test(long) && long.length <= 300, 'a long multi-line mint error is cut and flattened');
  for (const l of lines) assert.ok(!/[\n\r]/.test(l));
});

test('buffered audio is also bounded by frame count: tiny frames past MAX_PENDING_AUDIO_FRAMES are dropped and counted', async (t) => {
  // Pins: 2-byte frames cannot slip 240 000 entries under the byte bound.
  const clock = clockOf();
  const lines = [];
  const { gemini, session, s0 } = await connected(t, {}, { now: clock.now, log: (l) => lines.push(l) });
  clock.t += IDLE_AFTER_MS;
  s0.close(1008, 'Session closed due to client inactivity');
  await waitFor(() => session.state === 'dormant');
  const sent = Array.from({ length: MAX_PENDING_AUDIO_FRAMES + 3 }, (_, i) => Buffer.from([i >> 8, i & 255]).toString('base64')); // 2 bytes each, all distinct
  for (const f of sent) session.sendAudio(f);
  const s1 = await gemini.session(1);
  await waitFor(() => session.state === 'live');
  await flushed(session, s1, 'marker');
  assert.deepEqual(audioFrames(s1), sent.slice(0, MAX_PENDING_AUDIO_FRAMES), 'the oldest frames are kept, the newest dropped');
  assert.ok(lines.some((l) => /dropped 3 audio frame/.test(l)));
});

test('a same-id tool call on the fresh session still gets its toolResponse; the abandoned call\'s late result does not', async (t) => {
  // Pins: the stale-result guard is scoped to the abandoned session, not to the id.
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const { gemini, events, session, s0 } = await connected(t, {
    callTool: async () => { if (calls++ === 0) { await gate; return { ok: true, which: 'stale' }; } return { ok: true, which: 'fresh' }; },
    carryContext: async () => ({ text: 'C', source: 'tail' }),
  });
  s0.send({ toolCall: { functionCalls: [{ id: 'same', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  const s1 = await gemini.session(1);
  await waitFor(() => events.some((e) => e.type === 'fresh_session') && session.state === 'live');
  s1.send({ toolCall: { functionCalls: [{ id: 'same', name: 'slow', args: {} }] } });
  const msg = await s1.next((m) => m.toolResponse);
  assert.equal(msg.toolResponse.functionResponses[0].response.which, 'fresh');
  release();
  await waitFor(() => events.filter((e) => e.type === 'tool_result').length === 2);
  await flushed(session, s1, 'marker');
  assert.equal(s1.messages.filter((m) => m.toolResponse).length, 1, 'the stale result was not sent');
});

// A socket double: the server's setupComplete and (per plan) a close arrive in one synchronous burst.
function scriptedSockets(plan) {
  const sockets = [];
  class Sock {
    readyState = 1;
    listeners = {};
    constructor() {
      this.mode = plan[sockets.length] ?? 'ok';
      sockets.push(this);
      queueMicrotask(() => this.emit('open', {}));
    }
    addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
    emit(t, ev) { for (const fn of this.listeners[t] ?? []) fn(ev); }
    send(d) {
      if (!JSON.parse(d).setup) return;
      this.emit('message', { data: '{"setupComplete":{}}' });
      if (this.mode === 'close-after-setup') { this.readyState = 3; this.emit('close', { code: 1011, reason: 'gone' }); }
    }
    close() { this.readyState = 3; }
  }
  return { Sock, sockets };
}
const plainApi = { mintToken: async () => ({ token: 't', wsUrl: 'wss://x' }), callTool: async () => ({}) };

test('a socket closed in the same burst as setupComplete never leaves a "live" session with no socket: connect ends in error', async () => {
  // Pins: the go-live step checks the socket is still there (no handle: error).
  const { Sock, sockets } = scriptedSockets(['close-after-setup']);
  const events = [];
  const session = createLiveSession({ api: plainApi, WebSocketImpl: Sock, onEvent: (e) => events.push(e), resumeDelayMs: 0 });
  await session.connect('gemini-3.8-live');
  assert.equal(session.state, 'error');
  assert.match(events.at(-1).detail, /1011/);
  assert.ok(!states(events).includes('live'));
  assert.equal(sockets.length, 1);
});

test('the same close during a resume counts as a failed attempt and the loop goes on to a live socket', async () => {
  // Pins: reconnect() never goes live on a socket that is already gone.
  const { Sock, sockets } = scriptedSockets(['ok', 'close-after-setup', 'ok']);
  const events = [];
  const session = createLiveSession({ api: plainApi, WebSocketImpl: Sock, onEvent: (e) => events.push(e), resumeDelayMs: 0 });
  await session.connect('gemini-3.8-live');
  sockets[0].emit('message', { data: JSON.stringify({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } }) });
  sockets[0].emit('message', { data: JSON.stringify({ goAway: { timeLeft: '1s' } }) });
  await waitFor(() => sockets.length === 3 && session.state === 'live');
  assert.equal(sockets[2].readyState, 1, 'live on an open socket');
  assert.deepEqual(states(events), ['connecting', 'live', 'reconnecting', 'live']);
  session.disconnect();
});

test('a socket closed in the same burst as the fresh session\'s setupComplete ends the session in error, not live', async () => {
  // Pins: the fallback's go-live step has the same guard.
  const { Sock, sockets } = scriptedSockets(['ok', 'reject-handshake', 'close-after-setup']);
  const orig = Sock.prototype.send;
  Sock.prototype.send = function send(d) { // the resume handshake is closed with a handle-gone reason
    if (this.mode === 'reject-handshake' && JSON.parse(d).setup) { this.readyState = 3; this.emit('close', { code: 1008, reason: NOT_FOUND.reason }); return; }
    orig.call(this, d);
  };
  const events = [];
  const session = createLiveSession({ api: { ...plainApi, carryContext: async () => ({ text: 'C', source: 'tail' }) }, WebSocketImpl: Sock, onEvent: (e) => events.push(e), resumeDelayMs: 0 });
  await session.connect('gemini-3.8-live');
  sockets[0].emit('message', { data: JSON.stringify({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } }) });
  sockets[0].emit('message', { data: JSON.stringify({ goAway: { timeLeft: '1s' } }) });
  await waitFor(() => session.state === 'error');
  assert.match(events.at(-1).detail, /new one could not be opened/);
  assert.ok(!events.some((e) => e.type === 'fresh_session'));
});

for (const kind of ['audio', 'text']) {
  test(`${kind} sent to Gemini counts as activity: a close 1011 within IDLE_AFTER_MS of it resumes at once`, async (t) => {
    // Pins: sendAudio / sendText refresh the idle clock (the last server traffic alone would make this close idle).
    const clock = clockOf();
    const { gemini, events, session, s0 } = await connected(t, {}, { now: clock.now });
    clock.t += IDLE_AFTER_MS; // idle by server traffic alone
    if (kind === 'audio') session.sendAudio('QUJD'); else session.sendText('hello');
    clock.t += IDLE_AFTER_MS - 1;
    s0.close(1011, 'recycle');
    await gemini.session(1);
    await waitFor(() => session.state === 'live' && mints(gemini).length === 2);
    assert.deepEqual(setupOfMint(gemini, 1).sessionResumption, { handle: 'h1' });
    assert.ok(!states(events).includes('dormant'));
  });
}

test('a handle-gone reason on a live close is not classified: the handle is tried once on a resume first, and no fresh session opens before that', async (t) => {
  // Pins: the classifier applies to a resume handshake only.
  const { gemini, events, session, s0 } = await connected(t, { carryContext: async () => ({ text: 'C', source: 'summary' }) });
  s0.close(1008, 'Requested entity was not found');
  await gemini.session(1);
  await waitFor(() => session.state === 'live' && mints(gemini).length === 2);
  assert.deepEqual(setupOfMint(gemini, 1).sessionResumption, { handle: 'h1' });
  assert.ok(!events.some((e) => e.type === 'fresh_session'));
  assert.deepEqual(states(events), ['connecting', 'live', 'reconnecting', 'live']);
});

test('disconnect abandons running tool calls: a result that lands after disconnect and a new connect is not sent', async (t) => {
  // Pins: disconnect() scopes stale tool results out of a reused session.
  let release;
  const gate = new Promise((r) => { release = r; });
  const { gemini, events, session, s0 } = await connected(t, { callTool: async () => { await gate; return { ok: true }; } });
  s0.send({ toolCall: { functionCalls: [{ id: 'c-old', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  session.disconnect();
  await session.connect('gemini-3.8-live');
  const s1 = await gemini.session(1);
  release();
  await waitFor(() => events.some((e) => e.type === 'tool_result'));
  await flushed(session, s1, 'marker');
  assert.equal(s1.messages.filter((m) => m.toolResponse).length, 0);
});

test('a tool call abandoned at the fallback no longer counts as in flight: the fresh session can go idle', async (t) => {
  // Pins: fallback clears the in-flight set (a call that never finishes must not block dormancy forever).
  const clock = clockOf();
  const { gemini, events, session, s0 } = await connected(t, { callTool: () => new Promise(() => {}), carryContext: async () => ({ text: 'C', source: 'tail' }) }, { now: clock.now });
  s0.send({ toolCall: { functionCalls: [{ id: 'never', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  const s1 = await gemini.session(1);
  await waitFor(() => events.some((e) => e.type === 'fresh_session') && session.state === 'live');
  s1.send({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
  s1.send({ serverContent: { turnComplete: true } });
  await waitFor(() => events.filter((e) => e.type === 'turn_complete').length === 2);
  clock.t += IDLE_AFTER_MS;
  s1.close(1008, 'Session closed due to client inactivity');
  await waitFor(() => session.state === 'dormant');
  assert.equal(mints(gemini).length, 3, 'no mint while dormant');
});

test('a multi-line carry error and a multi-line fresh-mint error are logged as one line each', async (t) => {
  // Pins: clean() at the `carry failed` and `fresh session failed` log sites.
  const lines = [];
  let resumed = false;
  const { gemini, events, session, s0 } = await connected(t, (base) => ({
    carryContext: async () => { throw new Error('carry\nboom'); },
    mintToken: (m, h, c) => {
      if (h) resumed = true;
      return !h && resumed ? Promise.reject(new Error('boom\nforged')) : base.mintToken(m, h, c);
    },
  }), { log: (l) => lines.push(l) });
  gemini.setResumeRejection(NOT_FOUND);
  s0.close(1011, 'recycle');
  await waitFor(() => session.state === 'error');
  assert.ok(lines.some((l) => l.includes('carry failed: carry boom')) && lines.some((l) => l.includes('fresh session failed: boom forged')), 'both are logged (positive control)');
  for (const l of lines) assert.ok(!/[\n\r\u0085\u2028\u2029]/.test(l), `a log line holds a line break: ${JSON.stringify(l)}`);
  assert.ok(!/[\n\r]/.test(events.at(-1).detail));
});

test('connect() after an error abandons running tool calls too: a stale result is not sent on the new socket', async (t) => {
  // Pins: connect() scopes stale tool results out on its own, without a disconnect() in between.
  let release;
  const gate = new Promise((r) => { release = r; });
  const { gemini, events, session } = await setup(t, { callTool: async () => { await gate; return { ok: true }; } });
  await session.connect('gemini-3.8-live');
  const s0 = await gemini.session(0);
  s0.send({ toolCall: { functionCalls: [{ id: 'c-old', name: 'slow', args: {} }] } });
  await waitFor(() => events.some((e) => e.type === 'tool_call'));
  s0.close(1011, 'no handle yet'); // no handle: the session ends in error
  await waitFor(() => session.state === 'error');
  await session.connect('gemini-3.8-live');
  const s1 = await gemini.session(1);
  release();
  await waitFor(() => events.some((e) => e.type === 'tool_result'));
  await flushed(session, s1, 'marker');
  assert.equal(s1.messages.filter((m) => m.toolResponse).length, 0);
});
