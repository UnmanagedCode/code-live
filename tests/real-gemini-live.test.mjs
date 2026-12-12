// Real Gemini Live smoke test for the live endpoint, skipped unless RUN_REAL_GEMINI=1.
// The key comes only from the GEMINI_API_KEY env var and stays in memory:
//   RUN_REAL_GEMINI=1 GEMINI_API_KEY=… [REAL_GEMINI_RUNS=10] node tests/run.mjs tests/real-gemini-live.test.mjs
// Pins, per pinned model and run, through the hub over real WebSockets: device A
// starts a session, becomes its controller, hears Gemini speak unprompted (the
// start cue), then hears a spoken turn (binary
// audio, then turn_complete) for a conductor update that asks the model to
// remember a word; device B takes over, the Gemini connection count stays the
// same, A turns viewer and gets no binary frame after that; a second update
// asks for the word, B hears a spoken turn whose model transcript contains it;
// B stops and both devices see the session end. Each run logs its counts and timings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { createGemini } from '../src/gemini.js';
import { MODELS } from '../src/models.js';
import { createLiveHub } from '../src/liveHub.js';
import { createLiveUpgrade } from '../src/liveUpgrade.js';
import { waitFor } from './helpers.mjs';

const RUN = process.env.RUN_REAL_GEMINI === '1';
const RUNS = Math.max(1, Number(process.env.REAL_GEMINI_RUNS ?? 1));
const TIMEOUT = 60000;
const prefsStore = { get: async () => ({ voice: 'Puck', customPrompt: 'Keep every reply to one short sentence.' }) };
const WORD = 'PELICAN';
const REMEMBER = { sessionId: 'smoke-1', title: 'Smoke test conductor', text: `Remember this code word for later: ${WORD}. Say only that you will remember it.`, ask: null };
const RECALL = { sessionId: 'smoke-1', title: 'Smoke test conductor', text: 'What was the code word from my previous update? Say the word.', ask: null };

function device(url) {
  const ws = new WebSocket(url);
  const frames = [];
  ws.on('error', () => {});
  ws.on('message', (data, binary) => frames.push(binary ? { binary, bytes: data.length } : { binary, msg: JSON.parse(data.toString('utf8')) }));
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  const opened = new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  const find = (pred, what, from = 0) => waitFor(() => frames.slice(from).find((f) => !f.binary && pred(f.msg))?.msg, { timeoutMs: TIMEOUT, what });
  return { ws, frames, closed, opened, find, send: (o) => ws.send(JSON.stringify(o)) };
}

// The first spoken turn at or after `from`: binary audio, then turn_complete. Returns its audio frame count and model transcript.
async function spoken(frames, from) {
  const found = await waitFor(() => {
    const tail = frames.slice(from);
    const first = tail.findIndex((f) => f.binary);
    const done = first < 0 ? -1 : tail.findIndex((f, i) => i > first && !f.binary && f.msg.type === 'turn_complete');
    return done < 0 ? 0 : { tail, done };
  }, { timeoutMs: TIMEOUT, what: 'a spoken turn' });
  const turn = found.tail.slice(0, found.done);
  const text = turn.filter((f) => !f.binary && f.msg.type === 'transcript' && f.msg.role === 'model').map((f) => f.msg.text).join('');
  return { audio: turn.filter((f) => f.binary).length, text };
}

for (const model of MODELS) {
  test(`real Gemini Live through the live hub: ${model.id}`, { skip: !RUN && 'set RUN_REAL_GEMINI=1', timeout: TIMEOUT * 6 * RUNS }, async () => {
    const key = process.env.GEMINI_API_KEY;
    assert.ok(key, 'GEMINI_API_KEY must be set');
    const config = loadConfig({ CONDUCTOR_PLUGIN_DATA_DIR: '/nonexistent/code-live', CONDUCTOR_URL: 'http://127.0.0.1:1' });
    const gemini = createGemini({ base: config.geminiBase, wsUrl: config.geminiWsUrl, keyStore: { get: async () => key }, prefsStore });
    const results = [];
    let failures = 0;
    for (let run = 1; run <= RUNS; run++) {
      const t0 = Date.now();
      const ms = () => Date.now() - t0;
      let connections = 0;
      class Counting extends globalThis.WebSocket { constructor(...a) { super(...a); connections++; } }
      // A hub per run: the hub caps starts per minute.
      const hub = createLiveHub({
        mintToken: (modelId, resumeHandle) => gemini.mintToken({ modelId, resumeHandle }),
        callTool: async () => ({ ok: true, sessions: [] }),
        WebSocketImpl: Counting,
        log: () => {},
      });
      const upgrade = createLiveUpgrade({ hub, log: () => {} });
      const server = http.createServer((_req, res) => res.writeHead(404).end());
      server.on('upgrade', (req, socket, head) => upgrade.handle(req, socket, head));
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const url = `ws://127.0.0.1:${server.address().port}/api/live?client=smoke`;
      const r = { run };
      const a = device(url);
      const b = device(url);
      try {
        await Promise.all([a.opened, b.opened]);
        a.send({ type: 'start', model: model.id });
        await a.find((m) => m.type === 'state' && m.role === 'controller' && m.session?.phase === 'live', 'A controls a live session');
        r.liveMs = ms();
        const greeting = await spoken(a.frames, 0);
        r.greetingMs = ms();
        r.greeting = greeting.text;
        assert.ok(greeting.audio > 0, 'Gemini speaks after Start, before any update');
        assert.ok(greeting.text.trim().length > 0, 'the greeting has a model transcript');
        const mark1 = a.frames.length;
        hub.announce({ id: `smoke-${run}-1`, ...REMEMBER });
        const first = await spoken(a.frames, mark1);
        r.firstTurnMs = ms();
        r.firstAudio = first.audio;
        const connectionsBefore = connections;

        const seen = await b.find((m) => m.type === 'state' && m.session?.phase === 'live', 'B sees the live session');
        const fromB = b.frames.length;
        const latest = [...b.frames].reverse().find((f) => !f.binary && f.msg.type === 'state').msg;
        b.send({ type: 'takeover', sessionId: latest.session.id, epoch: latest.session.epoch });
        await b.find((m) => m.type === 'state' && m.role === 'controller', 'B controls', fromB);
        await a.find((m) => m.type === 'state' && m.role === 'viewer' && m.session?.id === seen.session.id, 'A views');
        const aViewerAt = a.frames.findLastIndex((f) => !f.binary && f.msg.type === 'state' && f.msg.role === 'viewer');
        r.takeoverMs = ms();
        assert.equal(connections, connectionsBefore, 'the takeover opened no Gemini connection');

        const mark = b.frames.length;
        hub.announce({ id: `smoke-${run}-2`, ...RECALL });
        const second = await spoken(b.frames, mark);
        r.secondTurnMs = ms();
        r.secondAudio = second.audio;
        r.recalled = second.text;
        assert.match(second.text, new RegExp(WORD, 'i'), 'the model recalls the word from before the takeover');
        assert.equal(a.frames.slice(aViewerAt).filter((f) => f.binary).length, 0, 'A got no audio after turning viewer');

        b.send({ type: 'stop' });
        await Promise.all([a, b].map((d) => d.find((m) => m.type === 'ended' && m.reason === 'stopped', 'ended')));
        r.connections = connections;
        r.ok = true;
      } catch (e) {
        failures++;
        r.ok = false;
        r.error = e.message;
      } finally {
        r.totalMs = ms();
        a.ws.terminate();
        b.ws.terminate();
        upgrade.closeAll();
        server.closeAllConnections();
        await new Promise((res) => server.close(res));
        results.push(r);
        console.log(`real live hub ${model.id} run ${run}/${RUNS}: ${JSON.stringify(r)}`);
      }
    }
    console.log(`real live hub ${model.id}: ${RUNS - failures}/${RUNS} passed`);
    assert.equal(failures, 0, JSON.stringify(results.filter((r) => !r.ok)));
  });
}
