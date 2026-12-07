// Pins the catch-up log of one session (src/sessionLog.js): transcript chunks
// coalesce into one bubble per role until closeBubbles(), each role on its own;
// other entries keep their order; the log is bounded by entry count and JSON
// size, dropping the oldest first and counting them; a snapshot is a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionLog, MAX_LOG_ENTRIES, MAX_LOG_CHARS } from '../src/sessionLog.js';

test('chunks coalesce per role until the bubbles close; other entries keep their place', () => {
  const log = createSessionLog();
  log.chunk('user', 'Hel');
  log.chunk('model', ' Hi');
  log.chunk('user', 'lo');
  log.append({ kind: 'status', text: 's' });
  log.chunk('model', ' there');
  log.closeBubbles();
  log.chunk('model', 'next');
  log.chunk('nobody', 'ignored');
  assert.deepEqual(log.snapshot(), {
    entries: [
      { kind: 'user', text: 'Hello' },
      { kind: 'model', text: ' Hi there' },
      { kind: 'status', text: 's' },
      { kind: 'model', text: 'next' },
    ],
    dropped: 0,
  });
});

test('a snapshot is a copy: later chunks do not change it', () => {
  const log = createSessionLog();
  log.chunk('model', 'a');
  const snap = log.snapshot();
  log.chunk('model', 'b');
  assert.equal(snap.entries[0].text, 'a');
  assert.equal(log.snapshot().entries[0].text, 'ab');
});

test('the entry bound drops the oldest entries and counts them', () => {
  const log = createSessionLog();
  for (let i = 0; i < MAX_LOG_ENTRIES + 3; i++) log.append({ kind: 'status', text: String(i) });
  const { entries, dropped } = log.snapshot();
  assert.equal(entries.length, MAX_LOG_ENTRIES);
  assert.equal(dropped, 3);
  assert.equal(entries[0].text, '3');
});

test('the size bound holds the JSON of the entries under MAX_LOG_CHARS, a growing bubble included', () => {
  const log = createSessionLog();
  const big = 'x'.repeat(100 * 1024);
  for (let i = 0; i < 4; i++) log.append({ kind: 'status', text: big });
  log.chunk('model', big);
  assert.ok(JSON.stringify(log.snapshot().entries).length <= MAX_LOG_CHARS);
  assert.equal(log.snapshot().dropped, 0, 'five 100 KiB entries fit');
  log.chunk('model', '"\n'.repeat(20 * 1024)); // escaped, each of these characters counts twice
  const { entries, dropped } = log.snapshot();
  assert.ok(JSON.stringify(entries).length <= MAX_LOG_CHARS);
  assert.equal(dropped, 1);
  assert.equal(entries.at(-1).kind, 'model');
});

test('an open bubble that is dropped is not grown again: the next chunk opens a new one', () => {
  const log = createSessionLog({ maxEntries: 2 });
  log.chunk('user', 'old');
  log.append({ kind: 'status', text: 'a' });
  log.append({ kind: 'status', text: 'b' });
  log.chunk('user', 'new');
  assert.deepEqual(log.snapshot(), { entries: [{ kind: 'status', text: 'b' }, { kind: 'user', text: 'new' }], dropped: 2 });
});
