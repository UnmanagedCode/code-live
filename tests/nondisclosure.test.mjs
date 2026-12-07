// Pins: once stored, the Gemini key never leaves the backend except in the
// x-goog-api-key header to Gemini. Every route in ROUTES (a new route fails
// this test until it is probed here), every static file of a fixture UI build
// (so the sweep never depends on frontend/dist being built), and the error
// paths are checked for the key and its prefix. Every frame a device receives
// over /api/live through a whole session is checked for the key, the
// ephemeral token and the Gemini Live URL.
import { test } from 'node:test';
import { promises as fs } from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ROUTES } from '../src/routes.js';
import { CUSTOM_PROMPT_MAX } from '../src/prefsStore.js';
import { startFakeGemini } from './fakes/fakeGemini.mjs';
import { startFakeHost } from './fakes/fakeHost.mjs';
import { startApp, req, fixtureDist, liveClient, SENTINEL_KEY, CONDUCTOR_A, WORKER } from './helpers.mjs';

const PREFIX = SENTINEL_KEY.slice(0, 12);

function firstSseChunk(url) {
  return new Promise((resolve, reject) => {
    const r = http.get(url, (res) => {
      res.setEncoding('utf8');
      res.once('data', (chunk) => { resolve({ status: res.statusCode, headers: res.headers, text: chunk }); r.destroy(); });
    });
    r.on('error', reject);
  });
}

test('the stored key never appears in any response', async (t) => {
  const gemini = await startFakeGemini();
  const host = await startFakeHost({ instances: [CONDUCTOR_A, WORKER] });
  const dist = await fixtureDist();
  const app = await startApp({ gemini, host, distDir: dist });
  t.after(async () => { await app.stop(); await host.close(); await gemini.close(); await fs.rm(dist, { recursive: true, force: true }); });
  await app.deps.keyStore.set(SENTINEL_KEY);
  const u = (p) => `${app.url}${p}`;
  const setKey = () => req(u('/api/settings/api-key'), { method: 'PUT', body: { apiKey: SENTINEL_KEY } });

  const probes = {
    'GET /api/health': () => [req(u('/api/health'))],
    'GET /api/settings': async () => {
      const r = await req(u('/api/settings'));
      assert.deepEqual(r.json, { apiKey: { set: true, tail: 'cdef' }, voice: null, customPrompt: '', customPromptMax: CUSTOM_PROMPT_MAX });
      return [r];
    },
    'GET /api/voices': () => [req(u('/api/voices'))],
    'PUT /api/settings/voice': async () => [
      await req(u('/api/settings/voice'), { method: 'PUT', body: { voice: 'Puck' } }),
      await req(u('/api/settings/voice'), { method: 'PUT', body: { voice: `bad ${SENTINEL_KEY}` } }),
      await req(u('/api/settings/voice'), { method: 'PUT', body: { voice: null } }),
    ],
    'PUT /api/settings/custom-prompt': async () => [
      await req(u('/api/settings/custom-prompt'), { method: 'PUT', body: { customPrompt: 'Be brief.' } }),
      await req(u('/api/settings/custom-prompt'), { method: 'PUT', body: { customPrompt: 'x'.repeat(CUSTOM_PROMPT_MAX + 1) } }),
      await req(u('/api/settings/custom-prompt'), { method: 'PUT', body: { customPrompt: '' } }),
    ],
    'PUT /api/settings/api-key': async () => [
      await setKey(),
      await req(u('/api/settings/api-key'), { method: 'PUT', body: { apiKey: `bad ${SENTINEL_KEY}` } }),
      await req(u('/api/settings/api-key'), { method: 'PUT', raw: SENTINEL_KEY, headers: { 'content-type': 'text/plain' } }),
      await req(u('/api/settings/api-key'), { method: 'PUT', raw: `{"apiKey":"${SENTINEL_KEY}"`, headers: { 'content-type': 'application/json' } }),
    ],
    'DELETE /api/settings/api-key': async () => [await req(u('/api/settings/api-key'), { method: 'DELETE' }), await setKey()],
    'GET /api/models': () => [req(u('/api/models'))],
    'GET /api/events': async () => [await firstSseChunk(u('/api/events'))],
  };
  assert.deepEqual(Object.keys(probes).sort(), ROUTES.map((r) => `${r.method} ${r.path}`).sort(), 'every route is probed');

  const responses = [];
  for (const probe of Object.values(probes)) responses.push(...await Promise.all(await probe()));
  const swept = [];
  for (const p of app.deps.staticFiles.keys()) {
    const r = await req(u(p));
    assert.equal(r.status, 200, p);
    swept.push(p);
    responses.push(r);
  }
  assert.deepEqual(swept.sort(), ['/', '/assets/index-Ab_1-z.js', '/assets/index-Cd2.css', '/index.html', '/mic-worklet.js', '/theme-init.js'], 'the sweep covered every file the fixture build serves');
  responses.push(await req(u('/missing')), await req(u('/')));

  assert.ok(responses.length > 20);
  for (const r of responses) {
    const headers = r.headers instanceof Headers ? JSON.stringify([...r.headers]) : JSON.stringify(r.headers);
    for (const needle of [SENTINEL_KEY, PREFIX]) {
      assert.ok(!r.text.includes(needle), `body leaked the key: ${r.text.slice(0, 200)}`);
      assert.ok(!headers.includes(needle), 'headers leaked the key');
    }
  }
  assert.equal(await app.deps.keyStore.get(), SENTINEL_KEY, 'the probes left the key stored');

  // The live path is not in ROUTES (it is an upgrade): its refusal and a plain GET must not carry the key either.
  const raw = await new Promise((resolve, reject) => {
    const r = http.request(u('/api/live'), { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: 'https://evil.example', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(`${res.statusCode} ${JSON.stringify(res.headers)} ${body}`));
    });
    r.on('error', reject);
    r.end();
  });
  assert.match(raw, /^403 /, 'a cross-site upgrade is refused');
  const plain = await req(u('/api/live'));
  for (const text of [raw, plain.text, JSON.stringify([...plain.headers])]) {
    for (const needle of [SENTINEL_KEY, PREFIX]) assert.ok(!text.includes(needle), 'the live path leaked the key');
  }
});

test('no /api/live frame carries the key, a token or a Gemini URL', async (t) => {
  const gemini = await startFakeGemini();
  const host = await startFakeHost({ instances: [CONDUCTOR_A, WORKER] });
  const app = await startApp({ gemini, host, live: { log: () => {} }, liveUpgrade: { log: () => {} } });
  const devices = [liveClient(app), liveClient(app)];
  t.after(async () => { for (const d of devices) d.ws.terminate(); await app.stop(); await host.close(); await gemini.close(); });
  await app.deps.keyStore.set(SENTINEL_KEY);
  const [a, b] = devices;
  for (const d of devices) await d.json('state');

  // A failed start whose mint error echoes the key, then a whole session.
  gemini.setMintFailure({ status: 400, body: { error: { message: `API key not valid. ${SENTINEL_KEY} (${PREFIX})` } } });
  a.send({ type: 'start', model: 'gemini-3.8-live' });
  await b.json('ended');
  gemini.setMintFailure(null);
  a.send({ type: 'start', model: 'gemini-3.8-live' });
  await b.json('state', (s) => s.session?.phase === 'live');
  const s0 = await gemini.session(0);
  a.sendAudio(Buffer.alloc(3200, 1));
  await s0.next((m) => m.realtimeInput?.audio);
  s0.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(480, 2).toString('base64') } }] }, outputTranscription: { text: 'hi' } } });
  s0.send({ toolCall: { functionCalls: [{ id: 'c1', name: 'list_conductor_sessions', args: {} }] } });
  await s0.next((m) => m.toolResponse);
  s0.send({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  s0.send({ goAway: { timeLeft: '1s' } });
  await b.json('state', (s) => s.session?.phase === 'reconnecting');
  await b.json('state', (s) => s.session?.phase === 'live');
  const st = b.lastState();
  b.send({ type: 'takeover', sessionId: st.session.id, epoch: st.session.epoch });
  await b.json('state', (s) => s.role === 'controller');
  const late = liveClient(app);
  devices.push(late);
  await late.json('catchup');
  b.send({ type: 'stop' });
  for (const d of devices) await d.json('ended', (e) => e.reason === 'stopped');

  const tokens = gemini.sessions.map((x) => x.token);
  assert.ok(tokens.length >= 2, 'tokens were minted and used');
  const needles = [SENTINEL_KEY, PREFIX, gemini.base.replace('http://', ''), 'BidiGenerateContent', 'access_token', 'auth_tokens', ...tokens];
  const frames = devices.flatMap((d) => d.frames);
  assert.ok(frames.length > 20);
  for (const f of frames) {
    const text = f.binary ? f.data.toString('latin1') : JSON.stringify(f.data);
    for (const needle of needles) assert.ok(!text.includes(needle), `a frame carries ${needle}: ${text.slice(0, 200)}`);
  }
});
