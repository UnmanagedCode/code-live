// Pins the session controls' view per channel, session, role and pending
// request: the primary button (Start / Starting… / Stop / Take over / Taking
// over…, which action it runs, enabled only on an open channel), the Pause
// button (the controller's only, enabled while Gemini takes a pause), the state
// and role badges, and the settings lock while any session exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { primaryButtonView, micButtonView, statusView, settingsLocked } from '../frontend/src/lib/controls.js';

const session = (patch = {}) => ({ id: 's1', model: 'm', phase: 'live', hasController: true, epoch: 1, micPaused: false, startedAt: 0, graceRemainingMs: null, ...patch });
const pick = (v) => [v.action, v.label, v.disabled, v.busy, v.variant];

test('primary button: Start, Starting…, Stop and Take over, Taking over…', () => {
  const open = { channel: 'open', role: 'viewer', pending: null };
  assert.deepEqual(pick(primaryButtonView({ ...open, session: null })), ['start', 'Start', false, false, 'default']);
  assert.deepEqual(pick(primaryButtonView({ ...open, session: null, pending: 'start' })), ['start', 'Starting…', true, true, 'default']);
  for (const phase of ['starting', 'live', 'reconnecting']) {
    assert.deepEqual(pick(primaryButtonView({ ...open, role: 'controller', session: session({ phase }) })), ['stop', 'Stop', false, false, 'destructive'], `Stop in every phase: ${phase}`);
  }
  assert.deepEqual(pick(primaryButtonView({ ...open, session: session() })), ['takeover', 'Take over', false, false, 'default']);
  assert.deepEqual(pick(primaryButtonView({ ...open, session: session({ hasController: false }) })), ['takeover', 'Take over', false, false, 'default']);
  assert.deepEqual(pick(primaryButtonView({ ...open, session: session(), pending: 'takeover' })), ['takeover', 'Taking over…', true, true, 'default']);
});

test('primary button: disabled whenever the channel is not open', () => {
  for (const channel of ['connecting', 'down']) {
    for (const [s, role] of [[null, 'viewer'], [session(), 'controller'], [session(), 'viewer']]) {
      assert.equal(primaryButtonView({ channel, session: s, role, pending: null }).disabled, true, `${channel} ${role}`);
    }
  }
});

test('mic button: shown to the controller only, enabled while live or reconnecting, label and pressed follow the pause', () => {
  assert.equal(micButtonView({ session: null, role: 'viewer', micPaused: false }).shown, false);
  assert.equal(micButtonView({ session: session(), role: 'viewer', micPaused: false }).shown, false);
  for (const [phase, enabled] of [['starting', false], ['live', true], ['reconnecting', true]]) {
    const v = micButtonView({ session: session({ phase }), role: 'controller', micPaused: false });
    assert.deepEqual([v.shown, v.disabled], [true, !enabled], phase);
  }
  assert.deepEqual(micButtonView({ session: session(), role: 'controller', micPaused: false }), { shown: true, label: 'Pause mic', disabled: false, pressed: false });
  assert.deepEqual(micButtonView({ session: session(), role: 'controller', micPaused: true }), { shown: true, label: 'Resume mic', disabled: false, pressed: true });
});

test('status: the state badge is the phase, idle, or error after a failure; the role badge names this page', () => {
  assert.deepEqual(statusView({ session: null, role: 'viewer', endedError: null }), { state: 'idle', role: null });
  assert.deepEqual(statusView({ session: null, role: 'viewer', endedError: 'x' }), { state: 'error', role: null });
  assert.deepEqual(statusView({ session: session({ phase: 'starting' }), role: 'controller', endedError: null }), { state: 'starting', role: 'Controlling' });
  assert.deepEqual(statusView({ session: session(), role: 'viewer', endedError: null }), { state: 'live', role: 'Viewing' });
  assert.deepEqual(statusView({ session: session({ phase: 'reconnecting', hasController: false }), role: 'viewer', endedError: null }), { state: 'reconnecting', role: 'No controller' });
});

test('settings lock while any session exists, on every device', () => {
  assert.equal(settingsLocked(null), false);
  for (const phase of ['starting', 'live', 'reconnecting']) assert.equal(settingsLocked(session({ phase })), true, phase);
});
