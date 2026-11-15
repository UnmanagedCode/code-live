// Real Gemini Live smoke test for the voice endpoint, skipped unless RUN_REAL_GEMINI=1.
// The key comes only from the GEMINI_API_KEY env var and stays in memory:
//   RUN_REAL_GEMINI=1 GEMINI_API_KEY=… [REAL_GEMINI_RUNS=10] node tests/run.mjs tests/real-gemini-voice.test.mjs
// Pins: per pinned model, through the bridge over a real WebSocket, a voice client
// connects and is ready, accepts a second of silent PCM, hears a spoken turn
// (24 kHz binary frames, then turn_complete) for an injected conductor update,
// reconnects with its resume token (the run records whether Gemini resumed the
// conversation), and hears another spoken turn. Each spoken turn carries at least one
// `model` transcript chunk before its turn_complete, and every transcript frame has a
// role of user or model and a non-empty string text. Each run logs its counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { createGemini } from '../src/gemini.js';
import { MODELS } from '../src/models.js';
import { createVoiceBridge } from '../src/voiceBridge.js';
import { createVoiceUpgrade } from '../src/voiceUpgrade.js';
import { waitFor } from './helpers.mjs';

const RUN = process.env.RUN_REAL_GEMINI === '1';
const RUNS = Math.max(1, Number(process.env.REAL_GEMINI_RUNS ?? 1));
const TIMEOUT = 60000;
const prefsStore = { get: async () => ({ voice: 'Puck', customPrompt: 'Keep every reply to one short sentence.' }) };
const UPDATE = { sessionId: 'smoke-1', title: 'Smoke test conductor', text: 'All tests passed.' };

function client(url, headers = {}) {
  const ws = new WebSocket(url, { headers });
  const frames = [];
  ws.on('error', () => {});
  ws.on('message', (data, binary) => frames.push(binary ? { binary, bytes: data.length } : { binary, msg: JSON.parse(data.toString('utf8')) }));
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  return { ws, frames, closed };
}

// Resolves with { audio, modelChunks } once a turn_complete follows the first audio frame at or after `from`,
// after asserting the turn's transcript contract.
const spoken = async (frames, from) => {
  const found = await waitFor(() => {
    const tail = frames.slice(from);
    const first = tail.findIndex((f) => f.binary);
    const done = first < 0 ? -1 : tail.findIndex((f, i) => i > first && !f.binary && f.msg.type === 'turn_complete');
    return done < 0 ? 0 : { tail, done };
  }, { timeoutMs: TIMEOUT, what: 'a spoken turn' });
  const turn = found.tail.slice(0, found.done);
  const chunks = found.tail.filter((f) => !f.binary && f.msg.type === 'transcript').map((f) => f.msg);
  for (const m of chunks) {
    assert.ok(m.role === 'user' || m.role === 'model', `transcript role ${m.role}`);
    assert.ok(typeof m.text === 'string' && m.text.length > 0, 'transcript text is a non-empty string');
  }
  const modelChunks = turn.filter((f) => !f.binary && f.msg.type === 'transcript' && f.msg.role === 'model').length;
  assert.ok(modelChunks >= 1, 'a model transcript chunk precedes turn_complete');
  return { audio: found.tail.filter((f) => f.binary).length, modelChunks };
};

for (const model of MODELS) {
  test(`real Gemini Live through the voice endpoint: ${model.id}`, { skip: !RUN && 'set RUN_REAL_GEMINI=1', timeout: TIMEOUT * 4 * RUNS }, async (t) => {
    const key = process.env.GEMINI_API_KEY;
    assert.ok(key, 'GEMINI_API_KEY must be set');
    const config = loadConfig({ CONDUCTOR_PLUGIN_DATA_DIR: '/nonexistent/code-live', CONDUCTOR_URL: 'http://127.0.0.1:1' });
    const gemini = createGemini({ base: config.geminiBase, wsUrl: config.geminiWsUrl, keyStore: { get: async () => key }, prefsStore });
    const results = [];
    for (let run = 1; run <= RUNS; run++) {
      // A bridge per run: the bridge caps connection attempts per minute, and a run makes two.
      const bridge = createVoiceBridge({
        mintToken: (modelId, resumeHandle) => gemini.mintToken({ modelId, resumeHandle }),
        callTool: async () => ({ ok: true, sessions: [] }),
        log: () => {},
      });
      const upgrade = createVoiceUpgrade({ bridge, log: () => {} });
      const server = http.createServer((_req, res) => res.writeHead(404).end());
      server.on('upgrade', (req, socket, head) => upgrade.handle(req, socket, head));
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const url = `ws://127.0.0.1:${server.address().port}/api/voice?model=${model.id}&client=smoke`;
      const a = client(url);
      const ready = await waitFor(() => a.frames.find((f) => !f.binary && f.msg.type === 'ready'), { timeoutMs: TIMEOUT, what: 'ready' });
      for (let i = 0; i < 10; i++) a.ws.send(Buffer.alloc(3200)); // 1 s of silence at 16 kHz
      bridge.announce(UPDATE);
      const first = await spoken(a.frames, 0);

      a.ws.terminate();
      await a.closed;
      const b = client(url, { 'X-Code-Live-Resume': ready.msg.resumeToken });
      const ready2 = await waitFor(() => b.frames.find((f) => !f.binary && f.msg.type === 'ready'), { timeoutMs: TIMEOUT, what: 'ready after resume' });
      bridge.announce(UPDATE);
      const second = await spoken(b.frames, 0);
      b.ws.close(1000);
      await b.closed;
      upgrade.closeAll();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      results.push({ run, resumed: ready2.msg.resumed, first, second });
    }
    const resumed = results.filter((r) => r.resumed).length;
    console.log(`real voice endpoint ${model.id}: ${RUNS} run(s), resumed ${resumed}/${RUNS}, ${JSON.stringify(results)}`);
  });
}
