// Pins how live-socket frames become the transcript (frontend/src/lib/sessionView.js):
// each session gets one divider when the page first sees it; a catch-up of that
// session replaces its section (divider and everything after) with the
// backend's history, keeps earlier sessions, and says how many entries were
// dropped; transcript chunks merge per speaker until a turn ends or anything
// else is added, an update frame included even when its copy is already shown;
// a catch-up's bubbles are closed except one marked `open`, which the next live
// chunk continues; tool frames, log lines, announcements and `ended` reasons
// map to their entries; malformed frames add nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionView } from '../frontend/src/lib/sessionView.js';
import { createTranscriptStore } from '../frontend/src/lib/transcriptStore.js';
import { createAnnouncementLog } from '../frontend/src/lib/announcements.js';

function setup() {
  const transcript = createTranscriptStore();
  const announcements = createAnnouncementLog(transcript);
  const view = createSessionView({ transcript, announcements });
  const entries = () => transcript.getIds().map((id) => transcript.getEntry(id));
  const shape = () => entries().map((e) => [e.kind, e.kind === 'divider' ? e.text : e.body]);
  return { view, transcript, announcements, entries, shape };
}

const session = (id, startedAt = Date.UTC(2026, 0, 2, 3, 4, 5)) => ({ id, model: 'm', phase: 'live', hasController: true, epoch: 1, micPaused: false, startedAt, graceRemainingMs: null });
const dividerText = (s) => `New session started · ${new Date(s.startedAt).toLocaleTimeString()}`;

test('a session gets one divider with its start time; repeated states and a null session add none', () => {
  const { view, shape } = setup();
  const a = session('a');
  view.state(a);
  view.state({ ...a, epoch: 2 });
  view.state(null);
  view.state(a);
  const b = session('b', a.startedAt + 60_000);
  view.state(b);
  assert.deepEqual(shape(), [['divider', dividerText(a)], ['divider', dividerText(b)]]);
});

test('transcript chunks merge per speaker until a turn ends or is interrupted', () => {
  const { view, shape } = setup();
  view.state(session('a'));
  view.handle({ type: 'transcript', role: 'user', text: 'Hi ' });
  view.handle({ type: 'transcript', role: 'user', text: 'there' });
  view.handle({ type: 'transcript', role: 'model', text: 'Hello.' });
  view.handle({ type: 'turn_complete' });
  view.handle({ type: 'transcript', role: 'model', text: 'Next' });
  view.handle({ type: 'interrupted' });
  view.handle({ type: 'transcript', role: 'model', text: 'After' });
  assert.deepEqual(shape().slice(1), [['you', 'Hi there'], ['gemini', 'Hello.'], ['gemini', 'Next'], ['gemini', 'After']]);
});

test('an update frame ends the bubble even when its update is already shown', () => {
  const { view, announcements, shape } = setup();
  const a = { id: 'a-1', sessionId: 'c', title: 'Alpha', text: 'done', ask: null };
  view.state(session('a'));
  view.handle({ type: 'transcript', role: 'model', text: 'one' });
  announcements.show(a);
  view.handle({ type: 'transcript', role: 'model', text: 'two' });
  view.handle({ type: 'announce', ...a });
  view.handle({ type: 'transcript', role: 'model', text: 'three' });
  assert.deepEqual(shape().slice(1), [['gemini', 'one'], ['conductor', 'done'], ['gemini', 'two'], ['gemini', 'three']]);
});

test("a catch-up closes its bubbles except the one marked open, which the next live chunk continues", () => {
  const { view, shape } = setup();
  const a = session('a');
  view.state(a);
  view.catchup({ type: 'catchup', sessionId: 'a', dropped: 0, entries: [
    { kind: 'model', text: 'closed' },
    { kind: 'model', text: 'also closed' },
    { kind: 'user', text: 'mid', open: true },
  ] }, a);
  view.handle({ type: 'transcript', role: 'user', text: 'dle' });
  view.handle({ type: 'transcript', role: 'model', text: 'reply' });
  assert.deepEqual(shape().slice(1), [['gemini', 'closed'], ['gemini', 'also closed'], ['you', 'middle'], ['gemini', 'reply']]);
});

test('tool frames, log lines and announcements map to their entries', () => {
  const { view, entries } = setup();
  view.state(session('a'));
  view.handle({ type: 'tool', phase: 'call', id: '1', name: 'list_sessions', args: { a: 1 } });
  view.handle({ type: 'tool', phase: 'result', id: '1', name: 'list_sessions', result: { ok: true } });
  view.handle({ type: 'tool', phase: 'cancelled', ids: ['2', '3'] });
  view.handle({ type: 'log', entry: { kind: 'status', text: 'note' } });
  view.handle({ type: 'log', entry: { kind: 'error', text: 'bad' } });
  view.handle({ type: 'announce', id: 'a-1', sessionId: 'c', title: 'Alpha', text: 'done', ask: null });
  assert.deepEqual(entries().slice(1).map((e) => [e.kind, e.label, e.body]), [
    ['tool_call', 'Tool call · list_sessions', JSON.stringify({ a: 1 }, null, 2)],
    ['tool_result', 'Tool result · list_sessions', JSON.stringify({ ok: true }, null, 2)],
    ['status', 'Status', 'Tool call cancelled (2, 3)'],
    ['status', 'Status', 'note'],
    ['error', 'Error', 'bad'],
    ['conductor', 'Conductor · Alpha', 'done'],
  ]);
});

test('ended: each reason adds its line; a failure adds an error with its detail', () => {
  const { view, shape } = setup();
  for (const reason of ['stopped', 'grace_expired', 'shutdown']) view.handle({ type: 'ended', sessionId: 'a', reason });
  view.handle({ type: 'ended', sessionId: 'a', reason: 'failed', code: 'GEMINI_ERROR', detail: 'Gemini closed the session' });
  view.handle({ type: 'ended', sessionId: 'a', reason: 'failed' });
  assert.deepEqual(shape(), [
    ['status', 'Session ended.'],
    ['status', 'Session ended: no device took over in time.'],
    ['status', 'Session ended: the backend stopped.'],
    ['error', 'Gemini closed the session'],
    ['error', 'The session failed.'],
  ]);
});

test("a catch-up replaces the current session's section and keeps earlier sessions", () => {
  const { view, shape } = setup();
  const a = session('a');
  view.state(a);
  view.handle({ type: 'transcript', role: 'model', text: 'old A' });
  view.handle({ type: 'ended', sessionId: 'a', reason: 'stopped' });
  const b = session('b', a.startedAt + 1000);
  view.state(b);
  view.handle({ type: 'transcript', role: 'model', text: 'partial, seen before a reconnect' });
  view.catchup({ type: 'catchup', sessionId: 'b', dropped: 0, entries: [
    { kind: 'user', text: 'hello' },
    { kind: 'model', text: 'hi' },
    { kind: 'tool_call', id: '1', name: 'n', args: {} },
    { kind: 'tool_result', id: '1', name: 'n', result: 1 },
    { kind: 'tool_cancelled', ids: ['9'] },
    { kind: 'announce', announce: { id: 'a-1', sessionId: 'c', title: 'T', text: 'u', ask: null } },
    { kind: 'status', text: 's' },
    { kind: 'error', text: 'e' },
  ] }, b);
  view.handle({ type: 'transcript', role: 'model', text: 'live again' });
  assert.deepEqual(shape(), [
    ['divider', dividerText(a)],
    ['gemini', 'old A'],
    ['status', 'Session ended.'],
    ['divider', dividerText(b)],
    ['you', 'hello'],
    ['gemini', 'hi'],
    ['tool_call', '{}'],
    ['tool_result', '1'],
    ['status', 'Tool call cancelled (9)'],
    ['conductor', 'u'],
    ['status', 's'],
    ['error', 'e'],
    ['gemini', 'live again'],
  ]);
});

test('a catch-up says how many earlier entries were dropped', () => {
  const { view, shape } = setup();
  const a = session('a');
  view.state(a);
  view.catchup({ type: 'catchup', sessionId: 'a', dropped: 7, entries: [{ kind: 'model', text: 'kept' }] }, a);
  assert.deepEqual(shape(), [['divider', dividerText(a)], ['status', '7 earlier entries of this session are not shown.'], ['gemini', 'kept']]);
});

test('a catch-up of a session other than the current one, or malformed, adds nothing', () => {
  const { view, shape } = setup();
  const a = session('a');
  view.state(a);
  view.catchup({ type: 'catchup', sessionId: 'b', dropped: 0, entries: [{ kind: 'model', text: 'x' }] }, a);
  view.catchup({ type: 'catchup', sessionId: 'a', dropped: 0, entries: 'nope' }, a);
  view.catchup({ type: 'catchup', sessionId: 'a', dropped: 0, entries: [] }, null);
  assert.deepEqual(shape(), [['divider', dividerText(a)]]);
});

test('malformed frames and entries add nothing', () => {
  const { view, shape } = setup();
  const a = session('a');
  view.state({ id: 5 });
  view.state('a');
  view.handle({ type: 'transcript', role: 'model', text: 5 });
  view.handle({ type: 'tool', phase: 'cancelled', ids: 'x' });
  view.handle({ type: 'log', entry: null });
  view.handle({ type: 'log', entry: { kind: 'status', text: 1 } });
  view.handle({ type: 'nope' });
  assert.deepEqual(shape(), []);
  view.state(a);
  view.catchup({ type: 'catchup', sessionId: 'a', dropped: 0, entries: [null, 1, { kind: 'model', text: 2 }, { kind: 'nope', text: 'x' }, { kind: 'status' }] }, a);
  assert.deepEqual(shape(), [['divider', dividerText(a)]]);
});
