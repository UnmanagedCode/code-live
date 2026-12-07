// Pins the page's conductor updates (frontend/src/lib/announcements.js): an SSE
// `announce` adds one Conductor entry and nothing else (the page injects
// nothing; the backend speaks it); an update that arrives over both the SSE and
// the live socket is shown once by its id, whichever comes first; the id memory
// is bounded; a catch-up replay always shows its update; `host` events drive
// the host indicator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnnouncementLog, installAnnouncements, SEEN_ANNOUNCE_IDS } from '../frontend/src/lib/announcements.js';
import { createTranscriptStore } from '../frontend/src/lib/transcriptStore.js';

function setup() {
  const listeners = {};
  const eventSource = { addEventListener: (name, fn) => { (listeners[name] ??= []).push(fn); } };
  const emit = (name, data) => { for (const fn of listeners[name] ?? []) fn({ data: typeof data === 'string' ? data : JSON.stringify(data) }); };
  const transcript = createTranscriptStore();
  const announcements = createAnnouncementLog(transcript);
  const hosts = [];
  installAnnouncements({ eventSource, announcements, hostIndicator: { set: (c) => hosts.push(c) } });
  const conductor = () => transcript.getIds().map((id) => transcript.getEntry(id)).filter((e) => e.kind === 'conductor');
  return { emit, announcements, hosts, conductor, transcript };
}

const update = (id, text = 'done') => ({ id, sessionId: 'c', title: 'Alpha', text, ask: null });

test('an SSE update adds one Conductor entry with its title and ask', () => {
  const { emit, conductor, transcript } = setup();
  emit('announce', { ...update('a-1', 'Q'), ask: { kind: 'question', count: 1 } });
  assert.deepEqual(conductor().map((e) => [e.label, e.body]), [['Conductor · Alpha · question', 'Q']]);
  assert.equal(transcript.getIds().length, 1);
});

test('an update arriving over both channels is shown once, whichever comes first', () => {
  const { emit, announcements, conductor } = setup();
  emit('announce', update('a-1', 'first'));
  announcements.show(update('a-1', 'first'));
  announcements.show(update('a-2', 'second'));
  emit('announce', update('a-2', 'second'));
  assert.deepEqual(conductor().map((e) => e.body), ['first', 'second']);
});

test('an update without an id is always shown, and malformed SSE data is ignored', () => {
  const { emit, announcements, conductor } = setup();
  const noId = { sessionId: 'c', title: 'Alpha', text: 'x' };
  emit('announce', noId);
  announcements.show(noId);
  emit('announce', '{nope');
  announcements.show(null);
  announcements.show([1]);
  assert.deepEqual(conductor().map((e) => e.body), ['x', 'x']);
});

test(`the id memory keeps the last ${SEEN_ANNOUNCE_IDS} ids`, () => {
  const { announcements, conductor } = setup();
  for (let i = 0; i <= SEEN_ANNOUNCE_IDS; i++) announcements.show(update(`a-${i}`, String(i)));
  announcements.show(update(`a-${SEEN_ANNOUNCE_IDS}`, 'newest again'));
  assert.equal(conductor().length, SEEN_ANNOUNCE_IDS + 1, 'a recent id is still known');
  announcements.show(update('a-0', 'oldest again'));
  assert.equal(conductor().at(-1).body, 'oldest again', 'the oldest id was forgotten');
});

test('a replay always shows its update and marks the id seen', () => {
  const { emit, announcements, conductor } = setup();
  emit('announce', update('a-1', 'live'));
  announcements.replay(update('a-1', 'live'));
  announcements.replay(update('a-2', 'replayed'));
  announcements.show(update('a-2', 'replayed'));
  assert.deepEqual(conductor().map((e) => e.body), ['live', 'live', 'replayed']);
});

test('host events update the host indicator', () => {
  const { emit, hosts } = setup();
  emit('host', { connected: true });
  emit('host', { connected: false });
  assert.deepEqual(hosts, [true, false]);
});
