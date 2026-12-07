// Pins the catch-up log of one session (src/sessionLog.js): consecutive
// transcript chunks of one role coalesce into one bubble, as the page shows
// them; a chunk of the other role, any other entry or closeBubbles() closes it;
// a snapshot marks the bubble still open with `open: true`; the log is bounded
// by entry count and JSON size (escaped), dropping the oldest first and
// counting them; a snapshot is a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionLog, MAX_LOG_ENTRIES, MAX_LOG_CHARS } from '../src/sessionLog.js';

test('consecutive chunks of one role coalesce; the other role, any other entry or closeBubbles closes the bubble', () => {
  const log = createSessionLog();
  log.chunk('user', 'Hel');
  log.chunk('user', 'lo');
  log.chunk('model', ' Hi');
  log.chunk('user', 'again');
  log.chunk('model', ' there');
  log.append({ kind: 'tool_call', id: '1', name: 'n', args: {} });
  log.chunk('model', ' after the tool');
  log.append({ kind: 'announce', announce: { id: 'a-1' } });
  log.chunk('model', ' after the update');
  log.closeBubbles();
  log.chunk('model', 'next');
  log.chunk('model', ' turn');
  log.chunk('nobody', 'ignored');
  assert.deepEqual(log.snapshot().entries, [
    { kind: 'user', text: 'Hello' },
    { kind: 'model', text: ' Hi' },
    { kind: 'user', text: 'again' },
    { kind: 'model', text: ' there' },
    { kind: 'tool_call', id: '1', name: 'n', args: {} },
    { kind: 'model', text: ' after the tool' },
    { kind: 'announce', announce: { id: 'a-1' } },
    { kind: 'model', text: ' after the update' },
    { kind: 'model', text: 'next turn', open: true },
  ]);
});

test('only the bubble still open is marked open, and closing it clears the mark', () => {
  const log = createSessionLog();
  log.chunk('user', 'a');
  log.chunk('model', 'b');
  assert.deepEqual(log.snapshot().entries, [{ kind: 'user', text: 'a' }, { kind: 'model', text: 'b', open: true }]);
  log.closeBubbles();
  assert.deepEqual(log.snapshot().entries, [{ kind: 'user', text: 'a' }, { kind: 'model', text: 'b' }]);
  log.append({ kind: 'status', text: 's' });
  assert.equal(log.snapshot().entries.some((e) => 'open' in e), false);
});

test('a snapshot is a copy: later chunks do not change it', () => {
  const log = createSessionLog();
  log.chunk('model', 'a');
  const snap = log.snapshot();
  log.chunk('model', 'b');
  assert.deepEqual(snap.entries[0], { kind: 'model', text: 'a', open: true });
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
  // 10 000 characters that escape to 20 000: past the headroom left by the five entries only when counted escaped.
  const headroom = MAX_LOG_CHARS - JSON.stringify(log.snapshot().entries).length;
  const chunk = '"\n'.repeat(5000);
  assert.ok(chunk.length < headroom && JSON.stringify(chunk).length - 2 > headroom, `headroom ${headroom}`);
  log.chunk('model', chunk);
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
  assert.deepEqual(log.snapshot(), { entries: [{ kind: 'status', text: 'b' }, { kind: 'user', text: 'new', open: true }], dropped: 2 });
});
