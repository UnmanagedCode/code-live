// Pins the page's conductor updates (frontend/src/lib/announcements.js): an SSE
// `announce` adds one Conductor entry and nothing else (the page injects
// nothing; the backend speaks it); an update is in the transcript exactly once
// across the SSE copy, the live-socket copy and a catch-up, in every order,
// including a catch-up that removes a copy already shown; the id memory is
// bounded above the catch-up log's entry bound; `host` events drive the host
// indicator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnnouncementLog, installAnnouncements, SEEN_ANNOUNCE_IDS } from '../frontend/src/lib/announcements.js';
import { createTranscriptStore } from '../frontend/src/lib/transcriptStore.js';
import { createSessionView } from '../frontend/src/lib/sessionView.js';
import { MAX_LOG_ENTRIES } from '../src/sessionLog.js';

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

test(`the id memory keeps exactly the last ${SEEN_ANNOUNCE_IDS} ids, more than a catch-up can replay`, () => {
  assert.ok(SEEN_ANNOUNCE_IDS > MAX_LOG_ENTRIES, 'a catch-up cannot push out an id it shows');
  const { announcements, conductor } = setup();
  for (let i = 0; i <= SEEN_ANNOUNCE_IDS; i++) announcements.show(update(`a-${i}`, String(i)));
  const n = conductor().length;
  announcements.show(update(`a-${SEEN_ANNOUNCE_IDS}`, 'newest again'));
  announcements.show(update('a-1', 'oldest kept again'));
  assert.equal(conductor().length, n, 'the newest and the oldest kept id are still known');
  announcements.show(update('a-0', 'forgotten again'));
  assert.equal(conductor().at(-1).body, 'forgotten again', 'the id before them was forgotten');
});

// The page's two channels and its session view over one transcript.
function page() {
  const { emit, announcements, conductor, transcript } = setup();
  const view = createSessionView({ transcript, announcements });
  return { emit, view, conductor, transcript };
}
const S = { id: 's', model: 'm', phase: 'live', hasController: true, epoch: 1, micPaused: false, startedAt: 0, graceRemainingMs: null };
const catchup = (entries) => ({ type: 'catchup', sessionId: S.id, entries, dropped: 0 });

test('a page that opens mid-session shows an update once when its SSE copy precedes the first state and the catch-up holds it', () => {
  const { emit, view, conductor } = page();
  emit('announce', update('a-1'));
  view.state(S);
  view.catchup(catchup([{ kind: 'announce', announce: update('a-1') }]), S);
  assert.equal(conductor().length, 1);
});

test('a reconnecting page shows an update once when its SSE copy precedes a catch-up taken before it, and the live copy follows', () => {
  const { emit, view, conductor } = page();
  view.state(S);
  emit('announce', update('a-1'));
  view.state(S);
  view.catchup(catchup([{ kind: 'model', text: 'earlier' }]), S);
  view.handle({ type: 'announce', ...update('a-1') });
  assert.equal(conductor().length, 1);
});

test('an update is shown exactly once in every order of its SSE copy and the live socket frames', () => {
  const held = { kind: 'announce', announce: update('a-1') };
  // The live socket's frames on (re)connecting: a catch-up taken after the update, or before it with the update's live frame after.
  const sockets = {
    'catch-up holds it': [['state'], ['catchup', [held]]],
    'catch-up before it': [['state'], ['catchup', []], ['announce']],
  };
  for (const prior of ['fresh page', 'page that saw the session']) {
    for (const [name, frames] of Object.entries(sockets)) {
      for (let at = 0; at <= frames.length; at++) {
        const { emit, view, conductor } = page();
        if (prior !== 'fresh page') { view.state(S); view.handle({ type: 'transcript', role: 'model', text: 'before the drop' }); }
        const seq = [...frames.slice(0, at), ['sse'], ...frames.slice(at)];
        for (const [kind, entries] of seq) {
          if (kind === 'sse') emit('announce', update('a-1'));
          else if (kind === 'state') view.state(S);
          else if (kind === 'catchup') view.catchup(catchup(entries), S);
          else view.handle({ type: 'announce', ...update('a-1') });
        }
        assert.equal(conductor().length, 1, `${prior}, ${name}, SSE copy at ${at}: ${seq.map(([k]) => k).join(' → ')}`);
      }
    }
  }
});

test('host events update the host indicator', () => {
  const { emit, hosts } = setup();
  emit('host', { connected: true });
  emit('host', { connected: false });
  assert.deepEqual(hosts, [true, false]);
});
