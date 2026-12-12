// Real Gemini Live smoke test, skipped unless RUN_REAL_GEMINI=1. The key comes
// only from the GEMINI_API_KEY env var:
//   RUN_REAL_GEMINI=1 GEMINI_API_KEY=… node tests/run.mjs tests/real-gemini.test.mjs
// Pins: for each pinned model the backend's locked-setup token connects, the
// browser client goes live with a non-default voice and appended custom
// instructions in the setup, a function call round-trips (except CONNECT_ONLY
// models) and injected text produces a spoken turn; the summary call's request
// body is accepted by SUMMARY_MODEL and returns text (its latency is printed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { createGemini } from '../src/gemini.js';
import { MODELS, SUMMARY_MODEL } from '../src/models.js';
import { SUMMARY_INSTRUCTION, renderRecord } from '../src/carryContext.js';
import { createLiveSession } from '../src/liveSession.js';
import { CONNECT_ONLY } from './helpers.mjs';

const RUN = process.env.RUN_REAL_GEMINI === '1';
// CONNECT_ONLY models usually never deliver a toolCall on the real API: after the
// filler the model says a system error occurred or goes silent. The setup already
// meets the model doc's async-only rules (NON_BLOCKING, no scheduling), so the
// failure is upstream; the README known limitation gives the conditions that
// reproduce it. Their smoke test checks connect and spoken replies only.
const TIMEOUT = 60000;
// Every pinned model is checked live with a non-default voice and appended text.
const prefsStore = { get: async () => ({ voice: 'Puck', customPrompt: 'Keep every reply to one short sentence.' }) };

function waitEvent(events, pred, what) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), TIMEOUT);
    const check = () => {
      const hit = events.find(pred);
      if (hit) { clearTimeout(t); resolve(hit); } else setTimeout(check, 50);
    };
    check();
  });
}

for (const model of MODELS) {
  test(`real Gemini Live: ${model.id}`, { skip: !RUN && 'set RUN_REAL_GEMINI=1', timeout: TIMEOUT * 3 }, async () => {
    const key = process.env.GEMINI_API_KEY;
    assert.ok(key, 'GEMINI_API_KEY must be set');
    const config = loadConfig({ CONDUCTOR_PLUGIN_DATA_DIR: '/nonexistent/code-live', CONDUCTOR_URL: 'http://127.0.0.1:1' });
    const gemini = createGemini({ base: config.geminiBase, wsUrl: config.geminiWsUrl, keyStore: { get: async () => key }, prefsStore });
    const toolCalls = [];
    const api = {
      mintToken: (m, handle) => gemini.mintToken({ modelId: m, resumeHandle: handle }),
      callTool: async (name, args) => {
        toolCalls.push({ name, args });
        return { ok: true, sessions: [{ sessionId: 'smoke-1', title: 'Smoke test conductor', status: 'idle' }] };
      },
    };
    const events = [];
    const session = createLiveSession({ api, onEvent: (e) => events.push(e) });
    try {
      await session.connect(model.id);
      assert.equal(session.state, 'live', JSON.stringify(events.filter((e) => e.type === 'state')));

      if (CONNECT_ONLY.has(model.id)) {
        session.sendText('Say hello in one short sentence.');
      } else {
        session.sendText('Call the list_conductor_sessions tool now, then tell me the title of the session in one short sentence.');
        await waitEvent(events, (e) => e.type === 'tool_call' && e.name === 'list_conductor_sessions', 'a list_conductor_sessions tool call');
        await waitEvent(events, (e) => e.type === 'tool_result', 'the tool result');
      }
      const audio = await waitEvent(events, (e) => e.type === 'audio', 'spoken audio');
      // The turn that ends the spoken reply (not the tool-call turn, nor an
      // extended-thinking IN_PROGRESS one), so the next step's audio is new.
      await waitEvent(events, (e) => e.type === 'turn_complete' && e.interactionStatus !== 'IN_PROGRESS' && events.indexOf(e) > events.indexOf(audio), 'the reply turn to finish');

      // The injected announcement must produce a new spoken turn.
      const mark = events.length;
      session.sendText('CONDUCTOR UPDATE from "Smoke test conductor" (session smoke-1):\nAll tests passed.');
      await waitEvent(events, (e) => events.indexOf(e) >= mark && e.type === 'audio', 'audio after the injected update');
      await waitEvent(events, (e) => events.indexOf(e) >= mark && e.type === 'turn_complete', 'a turnComplete after the injected update');
      if (!CONNECT_ONLY.has(model.id)) assert.ok(toolCalls.length >= 1);
    } finally {
      session.disconnect();
    }
  });
}

test(`real Gemini summary: ${SUMMARY_MODEL} accepts the request body and returns text`, { skip: !RUN && 'set RUN_REAL_GEMINI=1', timeout: 60000 }, async () => {
  const key = process.env.GEMINI_API_KEY;
  assert.ok(key, 'GEMINI_API_KEY must be set');
  const config = loadConfig({ CONDUCTOR_PLUGIN_DATA_DIR: '/nonexistent/code-live', CONDUCTOR_URL: 'http://127.0.0.1:1' });
  const gemini = createGemini({ base: config.geminiBase, wsUrl: config.geminiWsUrl, keyStore: { get: async () => key }, prefsStore, summaryTimeoutMs: 30000 });
  const record = renderRecord([
    { kind: 'user', text: 'Please start a conductor to plan the billing migration.' },
    { kind: 'tool_call', id: 'c1', name: 'create_conductor_session', args: {} },
    { kind: 'tool_result', id: 'c1', name: 'create_conductor_session', result: { ok: true } },
    { kind: 'model', text: 'I started the conductor Billing plan, session cond-1.' },
    { kind: 'announce', announce: { id: 'a1', sessionId: 'cond-1', title: 'Billing plan', text: 'x', ask: { kind: 'plan' } } },
    { kind: 'user', text: 'Read me the plan.' },
  ]);
  const t0 = Date.now();
  const text = await gemini.summarize({ system: SUMMARY_INSTRUCTION, text: record });
  console.log(`real summary latency: ${Date.now() - t0} ms, ${text.length} chars`);
  assert.ok(text.length > 0);
});
