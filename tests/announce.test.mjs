// Pins: every finished turn of an announced conductor (one this backend has
// acted on) is announced over SSE exactly once, with its own session id,
// including turns whose notification was missed (host /ws down, backend
// restarted, or a fast turn right after the first send), while old turns,
// conductors never acted on and duplicate notifications stay silent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { startFakeHost, mcpOk, mcpThrown } from './fakes/fakeHost.mjs';
import { startApp, sseClient, callTool, waitFor, tempDir, dataDirIn, CONDUCTOR_A, CONDUCTOR_B, WORKER } from './helpers.mjs';

const reply = (text) => ({ kind: 'assistant_message', message: { content: [{ type: 'text', text }] } });

const cursor = (app, id = 'cond-a') => app.deps.state.get().watched[id];

async function setup(t, { events = {}, watch = ['cond-a'], baseline = true } = {}) {
  const host = await startFakeHost({ instances: [CONDUCTOR_A, CONDUCTOR_B, WORKER], events });
  const app = await startApp({ host });
  for (const id of watch) {
    if (baseline) await app.deps.announcer.watch(id);
    else await app.deps.state.update({ watched: { ...app.deps.state.get().watched, [id]: { lastHandledTurnSeq: -1, lastHandledMsgId: null, lastHandledAskId: null } } });
  }
  // A fresh SSE client gets no replay, so the pass `watch` queued finishes before it attaches.
  await app.deps.announcer.reconcileRows();
  const sse = sseClient(`${app.url}/api/events`);
  await sse.ready;
  await sse.next('host');
  t.after(async () => { sse.close(); await app.stop(); await host.close(); });
  return { host, app, sse };
}

// Publishes a marker and waits for it: every SSE event published before it
// has then been received.
async function drain(app, sse) {
  await app.deps.announcer.reconcile();
  app.deps.sse.publish('marker', {});
  await sse.next('marker');
  return sse.events.filter((e) => e.event === 'announce').map((e) => e.data);
}

test('a turn end shown by the instances hint announces the last text reply', async (t) => {
  const { host, app, sse } = await setup(t);
  host.addEvent('cond-a', reply('thinking out loud'));
  host.addEvent('cond-a', { kind: 'assistant_message', message: { content: [{ type: 'text', text: 'Done: ' }, { type: 'tool_use', id: 't', name: 'x', input: {} }, { type: 'text', text: 'all green' }] } });
  host.addEvent('cond-a', { kind: 'assistant_message', message: { content: [{ type: 'tool_use', id: 'u', name: 'y', input: {} }] } });
  const end = host.addEvent('cond-a', { kind: 'turn_end', isError: false });
  host.endTurn('cond-a');
  const ev = await sse.next('announce');
  const { id, ...payload } = ev.data;
  assert.deepEqual(payload, { sessionId: 'cond-a', title: 'Alpha plan', text: 'Done: all green', turnSeq: end._seq, isError: false, ask: null });
  assert.match(id, /^a-[0-9a-f]+-\d+$/, 'each update carries its own id');
  assert.match(ev.id, /^[0-9a-f]+-\d+$/);
  assert.equal(cursor(app).lastHandledTurnSeq, end._seq);
  host.finishTurn('cond-a', 'next');
  assert.notEqual((await sse.next('announce')).data.id, id, 'ids are unique per update');
});

test('conductors never acted on, and duplicate notifications, are not announced', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishTurn('cond-b', 'never acted on');
  host.finishTurn('cond-a', 'the announced one');
  host.broadcast({ t: 'instances' });
  host.broadcast({ t: 'instances' });
  await waitFor(() => host.requests.filter((q) => q.url.startsWith('/api/instances/cond-a/events')).length >= 3);
  const announced = await drain(app, sse);
  assert.deepEqual(announced.map((a) => a.text), ['the announced one']);
});

test('the first send to a conductor baselines it: its earlier turns stay silent', async (t) => {
  const { host, app, sse } = await setup(t, { events: { 'cond-b': [reply('old news'), { kind: 'turn_end' }] } });
  const r = await callTool(app, 'send_to_conductor', { session: 'cond-b', text: 'go' });
  assert.equal(r.ok, true);
  host.broadcast({ t: 'instances' });
  assert.deepEqual(await drain(app, sse), []);
  host.finishTurn('cond-b', 'fresh news');
  const ev = await sse.next('announce');
  assert.equal(ev.data.text, 'fresh news');
  assert.equal(ev.data.sessionId, 'cond-b');
});

test('a turn that ends right after the first send to a conductor is still announced', async (t) => {
  const { host, app, sse } = await setup(t, { events: { 'cond-b': [reply('old news'), { kind: 'turn_end' }] } });
  // The host finishes the turn (and notifies) before it even acks the prompt.
  host.onPrompt((msg) => host.finishTurn(msg.id, `reply to ${msg.text}`));
  const r = await callTool(app, 'send_to_conductor', { text: 'go', session: 'cond-b' });
  assert.equal(r.ok, true);
  const ev = await sse.next('announce');
  assert.equal(ev.data.sessionId, 'cond-b');
  assert.equal(ev.data.text, 'reply to go');
  assert.deepEqual((await drain(app, sse)).map((a) => a.text), ['reply to go']);
});

test('a create followed by a fast first turn is announced', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  host.onPrompt((msg) => host.finishTurn(msg.id, 'hello from the new conductor'));
  const created = await callTool(app, 'create_conductor_session');
  await callTool(app, 'send_to_conductor', { text: 'start', session: created.session.sessionId });
  const ev = await sse.next('announce');
  assert.equal(ev.data.sessionId, created.session.sessionId);
  assert.equal(ev.data.text, 'hello from the new conductor');
});

test('a turn missed while the host link was down is announced once on reconnect', async (t) => {
  const { host, app, sse } = await setup(t);
  const reopened = new Promise((r) => app.deps.link.once('open', r));
  host.dropConnections();
  host.finishTurn('cond-a', 'finished while you were away', { frames: false });
  await reopened;
  assert.equal((await sse.next('announce')).data.text, 'finished while you were away');
  host.broadcast({ t: 'instances' });
  assert.equal((await drain(app, sse)).length, 1);
  const hostStates = sse.events.filter((e) => e.event === 'host').map((e) => e.data.connected);
  assert.deepEqual(hostStates.slice(-2), [false, true]);
});

test('a turn finished while the backend was down is announced at startup', async (t) => {
  const host = await startFakeHost({ instances: [CONDUCTOR_A] });
  const first = await startApp({ host });
  await first.deps.announcer.watch('cond-a');
  const sse1 = sseClient(`${first.url}/api/events`);
  await sse1.ready;
  first.deps.sse.publish('marker', {});
  const lastId = (await sse1.next('marker')).id;
  sse1.close();
  await first.stop({ keepRoot: true });

  host.finishTurn('cond-a', 'done during the restart', { frames: false });
  const second = await startApp({ host, root: first.root });
  t.after(async () => { await second.stop(); await host.close(); });
  // The page's EventSource reconnects with the previous process's id and
  // gets the startup announcement replayed.
  const sse2 = sseClient(`${second.url}/api/events`, { lastEventId: lastId });
  t.after(() => sse2.close());
  await sse2.ready;
  const ev = await sse2.next('announce');
  assert.equal(ev.data.text, 'done during the restart');
  await second.deps.announcer.reconcile();
  second.deps.sse.publish('marker', {});
  await sse2.next('marker');
  assert.equal(sse2.events.filter((e) => e.event === 'announce').length, 1);
});

test('?lastEventId= replays like the Last-Event-ID header, and the header wins when both are sent', async (t) => {
  // Pins: a page whose EventSource was re-created after a 502/503 (it cannot
  // set a header) still gets what it missed, from the query parameter; with
  // both, the header's (newer) id decides.
  const host = await startFakeHost({ instances: [CONDUCTOR_A] });
  const first = await startApp({ host });
  await first.deps.announcer.watch('cond-a');
  const sse1 = sseClient(`${first.url}/api/events`);
  await sse1.ready;
  first.deps.sse.publish('marker', {});
  const oldBootId = (await sse1.next('marker')).id;
  sse1.close();
  await first.stop({ keepRoot: true });

  host.finishTurn('cond-a', 'during the restart', { frames: false });
  const second = await startApp({ host, root: first.root });
  t.after(async () => { await second.stop(); await host.close(); });
  const viaQuery = sseClient(`${second.url}/api/events?lastEventId=${encodeURIComponent(oldBootId)}`);
  t.after(() => viaQuery.close());
  await viaQuery.ready;
  assert.equal((await viaQuery.next('announce')).data.text, 'during the restart');
  const startupId = viaQuery.events.find((e) => e.event === 'announce').id;

  // The header's id (this boot, already past the announcement) outranks the query's old-boot id.
  const both = sseClient(`${second.url}/api/events?lastEventId=${encodeURIComponent(oldBootId)}`, { lastEventId: startupId });
  t.after(() => both.close());
  await both.ready;
  second.deps.sse.publish('marker', {});
  await both.next('marker');
  assert.deepEqual(both.events.filter((e) => e.event === 'announce'), []);
});

test('Last-Event-ID replays only what was missed; a fresh page gets none', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishTurn('cond-a', 'one');
  const one = await sse.next('announce');
  host.finishTurn('cond-a', 'two');
  await sse.next('announce', (d) => d.text === 'two');
  const again = sseClient(`${app.url}/api/events`, { lastEventId: one.id });
  const fresh = sseClient(`${app.url}/api/events`);
  t.after(() => { again.close(); fresh.close(); });
  await Promise.all([again.ready, fresh.ready]);
  assert.equal((await again.next('announce')).data.text, 'two');
  app.deps.sse.publish('marker', {});
  await again.next('marker');
  await fresh.next('marker');
  assert.deepEqual(again.events.filter((e) => e.event === 'announce').map((e) => e.data.text), ['two']);
  assert.deepEqual(fresh.events.filter((e) => e.event === 'announce'), []);
  assert.equal(fresh.events[0].event, 'host');
  assert.equal(fresh.events[0].id, undefined, 'initial state does not move Last-Event-ID');
  assert.deepEqual(fresh.events[0].data, { connected: true });
});

test('a vanished conductor is pruned from the announced set by an instances frame', async (t) => {
  const { host, app, sse } = await setup(t);
  host.state.instances.splice(host.state.instances.findIndex((i) => i.id === 'cond-a'), 1);
  host.broadcast({ t: 'instances' });
  await waitFor(() => cursor(app) === undefined, { what: 'the vanished conductor to be pruned' });
  assert.deepEqual(app.deps.state.get().watched, {});
  assert.deepEqual(await drain(app, sse), []);
});

test('a turn with no text reply is announced as such', async (t) => {
  const { host, sse } = await setup(t);
  host.addEvent('cond-a', { kind: 'turn_end', isError: true });
  host.endTurn('cond-a');
  const ev = await sse.next('announce');
  assert.equal(ev.data.text, '(turn finished with no text reply)');
  assert.equal(ev.data.isError, true);
});

test('a persisted worker id in the announced set is never read and is pruned', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  await app.deps.state.update({ watched: { 'worker-1': { lastHandledTurnSeq: -1, lastHandledMsgId: null, lastHandledAskId: null } } });
  host.finishTurn('worker-1', 'worker output');
  await waitFor(() => cursor(app, 'worker-1') === undefined, { what: 'the worker id to be pruned' });
  assert.deepEqual(await drain(app, sse), []);
  assert.ok(!host.requests.some((q) => q.url.startsWith('/api/instances/worker-1/')), 'no event read for the worker');
});

// Invariant: the text is assembled from the events of the announced turn only, so a later turn that has started
// speaking never leaks into it.
test('the announced text is the reply before the turn_end, not the next turn\'s', async (t) => {
  const { host, app, sse } = await setup(t);
  host.addEvent('cond-a', { ...reply('reply to turn one'), msgId: 'msg-one' });
  const end = host.addEvent('cond-a', { kind: 'turn_end', isError: false });
  host.addEvent('cond-a', { ...reply('turn two already talking'), msgId: 'msg-two' });
  await app.deps.announcer.reconcile();
  const ev = await sse.next('announce');
  assert.equal(ev.data.text, 'reply to turn one');
  assert.equal(ev.data.turnSeq, end._seq);
});

// ---- questions and plans ----

const QUESTIONS = [
  { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres (Recommended)', description: 'robust' }, { label: 'SQLite', description: 'tiny: embedded' }] },
  { question: 'Which checks?', header: 'Checks', multiSelect: true, options: [{ label: 'Lint', description: 'style' }, { label: 'Test', description: 'unit' }] },
];
const announces = (sse) => sse.events.filter((e) => e.event === 'announce').map((e) => e.data);
// The pass that `watch` queues reads the host on its own schedule. A test that counts host reads
// waits for it first, so the count is of the pass under test.
const afterWatchPass = (app) => app.deps.announcer.reconcileRows();
const heldAsk = (kind) => ({ awaitingUser: kind, awaitingUserSource: 'tool', awaitingWake: true });
// Waits until everything published so far has been received.
async function settle(app, sse) {
  app.deps.sse.publish('marker', {});
  await sse.next('marker');
}

test('a turn ending on AskUserQuestion announces its questions with every option and ask.count', async (t) => {
  const { host, app, sse } = await setup(t);
  const end = host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Two quick things.' });
  const ev = await sse.next('announce');
  assert.equal(ev.data.turnSeq, end._seq);
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
  assert.match(ev.data.text, /^Two quick things\.\n--- questions ---\n1\. Which database\? \(multiSelect: false\) · header: DB\n   - Postgres \(Recommended\): robust\n   - SQLite: tiny: embedded\n2\. Which checks\? \(multiSelect: true\) · header: Checks\n   - Lint: style\n   - Test: unit$/);
  assert.equal(host.mcpCalls.length, 0, 'announcing reads over REST only');
  assert.equal(cursor(app).lastHandledMsgId, `m${end._seq - 7}`);
});

test('a turn ending on ExitPlanMode announces the plan with ask.planPath', async (t) => {
  const { host, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'plan', plan: 'Step 1: do it', planPath: '/plans/x.md', prose: 'Here is my plan.' });
  const ev = await sse.next('announce');
  assert.deepEqual(ev.data.ask, { kind: 'plan', planPath: '/plans/x.md' });
  assert.equal(ev.data.text, 'Here is my plan.\n--- plan · saved to /plans/x.md ---\nStep 1: do it');
  host.finishAsk('cond-a', { kind: 'plan', plan: 'inline plan', prose: 'Again.' });
  const inline = await sse.next('announce', (d) => d.text.includes('inline plan'));
  assert.deepEqual(inline.data.ask, { kind: 'plan', planPath: null });
});

// The whole text of a message, paged back through read_conductor_messages by its key.
async function readWhole(app, key, session = 'cond-a') {
  const first = await callTool(app, 'read_conductor_messages', { session, messageKey: key });
  assert.equal(first.ok, true, JSON.stringify(first));
  let text = first.text;
  for (let part = 2; part <= first.parts; part++) text += (await callTool(app, 'read_conductor_messages', { session, messageKey: key, part })).text;
  return text;
}

const BIG_PLAN = Array.from({ length: 1500 }, (_, i) => `${i + 1}. step number ${i + 1} of the plan`).join('\n') + '\nLAST-LINE-UNIQUE';

// Invariant: an announcement over MAX_TEXT is published cut, with truncated:true and the messageKeys that page the
// message back whole, for a pending plan, an auto-approved plan and long prose alike; it needs no /mcp call.
test('a cut announcement carries truncated and the messageKeys that read it whole', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'plan', plan: BIG_PLAN, planPath: '/plans/big.md', prose: 'Big plan.' });
  const pending = (await sse.next('announce')).data;
  assert.deepEqual(pending.ask, { kind: 'plan', planPath: '/plans/big.md' });
  assert.equal(pending.truncated, true);
  assert.ok(pending.text.length <= 4000);
  assert.equal(pending.messageKeys.length, 1);
  assert.equal(await readWhole(app, pending.messageKeys[0]), `Big plan.\n--- plan · saved to /plans/big.md ---\n${BIG_PLAN}`);

  host.finishAsk('cond-a', { kind: 'plan', plan: BIG_PLAN, prose: 'Auto plan.', row: { awaitingUser: null, awaitingUserSource: null } });
  const auto = (await sse.next('announce', (d) => d.text.startsWith('Auto plan.'))).data;
  assert.equal(auto.ask, null);
  assert.equal(auto.truncated, true);
  assert.equal(await readWhole(app, auto.messageKeys[0]), `Auto plan.\n--- plan ---\n${BIG_PLAN}`);

  const prose = 'word '.repeat(6000);
  host.finishTurn('cond-a', prose);
  const long = (await sse.next('announce', (d) => d.text.startsWith('word'))).data;
  assert.equal(long.truncated, true);
  assert.equal(await readWhole(app, long.messageKeys[0]), prose);
  assert.equal(host.mcpCalls.length, 0, 'announcing reads over REST only');
});

// Invariant: a plan file read by the host (the plan only on the plan_request, not in the tool input) is announced whole-able too.
test('a cut plan that sits only on its plan_request is announced with truncated', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'plan', plan: BIG_PLAN, planPath: '/plans/file.md', inputPlan: false });
  const ev = (await sse.next('announce')).data;
  assert.equal(ev.truncated, true);
  assert.ok((await readWhole(app, ev.messageKeys[0])).endsWith('LAST-LINE-UNIQUE'));
});

// Invariant: a pending plan announced from its own turn, behind a later turn, is cut-flagged the same way.
test('a cut pending plan behind a later turn is announced with truncated', async (t) => {
  const { host, sse } = await setup(t);
  askThenLaterTurn(host, { kind: 'plan', plan: BIG_PLAN, planPath: '/plans/big.md', prose: 'Plan below.' });
  host.broadcast({ t: 'instances' });
  const ev = (await sse.next('announce')).data;
  assert.equal(ev.ask.kind, 'plan');
  assert.equal(ev.truncated, true);
  assert.ok(ev.text.length <= 4000);
  assert.equal(ev.messageKeys.length, 1);
});

// Invariant: an announcement built from a turn window that does not reach the turn's start is marked cut, and its
// messageKeys name only messages that began inside the window: never the message the window seam runs through.
test('a turn window that misses the turn start is announced cut, with keys only for whole messages', async (t) => {
  const { host, app, sse } = await setup(t);
  host.addEvent('cond-a', { kind: 'message_start', msgId: 'big' });
  for (let i = 0; i < 4500; i++) host.addEvent('cond-a', { kind: 'text_delta', msgId: 'big', blockIdx: 0, text: 'word ' });
  host.finishTurn('cond-a', 'The closing words.');
  const ev = (await sse.next('announce')).data;
  assert.equal(ev.text, 'The closing words.');
  assert.equal(ev.truncated, true);
  assert.equal(ev.messageKeys.length, 1);
  assert.match(ev.messageKeys[0], /-m\d+$/, 'the closing message, not the long one');
  assert.ok(!ev.messageKeys.some((k) => k.endsWith('-big')));
  assert.equal((await callTool(app, 'read_conductor_messages', { session: 'cond-a', messageKey: ev.messageKeys[0] })).text, 'The closing words.');
});

// Invariant: a turn whose window misses its start and holds no whole message is still announced, marked cut, with no
// key to hand out (never one for the message the seam runs through).
test('a cut turn window with no whole message is announced truncated with no messageKeys', async (t) => {
  const { host, sse } = await setup(t);
  host.finishTurn('cond-a', 'earlier turn');
  await sse.next('announce');
  host.addEvent('cond-a', { kind: 'message_start', msgId: 'big' });
  for (let i = 0; i < 4500; i++) host.addEvent('cond-a', { kind: 'text_delta', msgId: 'big', blockIdx: 0, text: 'word ' });
  host.addEvent('cond-a', { kind: 'turn_end', isError: false });
  host.endTurn('cond-a');
  const ev = (await sse.next('announce')).data;
  assert.equal(ev.text, '(turn finished with no text reply)');
  assert.equal(ev.truncated, true);
  assert.deepEqual(ev.messageKeys, []);
});

// Invariant: a pending plan announced from a replayed ring (no message_start) carries its plan: the turn window that
// reaches its start keeps the plan message, and one that does not is marked cut with the plan rendered from its event.
test('a pending plan on a ring without message_start is announced with its plan, or marked cut', async (t) => {
  const { host, sse } = await setup(t);
  host.finishTurn('cond-a', 'earlier turn');
  await sse.next('announce');
  host.finishAsk('cond-a', { kind: 'plan', plan: 'Step 1', prose: 'Plan message.', frames: false });
  host.resetRing('cond-a', { drop: (ev) => ev.kind === 'message_start' });
  host.broadcast({ t: 'instances' });
  const whole = (await sse.next('announce')).data;
  assert.equal(whole.text, 'Plan message.\n--- plan ---\nStep 1');
  assert.equal('truncated' in whole, false);
});

// Invariant: when the turn window does not reach the turn's start on a ring without message_start, the pending plan is
// still announced (rendered from its own event) and the announcement is marked cut, naming no key for the message the
// seam may run through.
test('a pending plan whose turn window is cut on a replayed ring is announced with its plan and marked cut', async (t) => {
  const { host, sse } = await setup(t);
  for (let i = 0; i < 5000; i++) host.addEvent('cond-a', { kind: 'tool_use', name: 'Bash', input: {} });
  host.finishAsk('cond-a', { kind: 'plan', plan: 'Step 2', prose: 'Second plan.', frames: false });
  host.resetRing('cond-a', { drop: (ev) => ev.kind === 'message_start' });
  host.broadcast({ t: 'instances' });
  const cut = (await sse.next('announce')).data;
  assert.equal(cut.ask.kind, 'plan');
  assert.ok(cut.text.endsWith('--- plan ---\nStep 2'), cut.text);
  assert.equal(cut.truncated, true);
  assert.deepEqual(cut.messageKeys, []);
});

// Invariant: a short plan and a short reply carry neither truncated nor messageKeys.
test('a short announcement carries no truncated and no messageKeys', async (t) => {
  const { host, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'plan', plan: 'Step 1', prose: 'Short.' });
  const plan = (await sse.next('announce')).data;
  assert.deepEqual([plan.truncated, plan.messageKeys], [undefined, undefined]);
  host.finishTurn('cond-a', 'short reply');
  const reply = (await sse.next('announce', (d) => d.text === 'short reply')).data;
  assert.deepEqual([reply.truncated, reply.messageKeys], [undefined, undefined]);
});

// Invariant: a turn that began beyond one events page is announced from all of its own messages: the reconcile reads
// older pages until it reaches the turn's start, and the turn's plan message is bonded to its trailing prose.
test('a turn wider than one events page is announced from its own messages', async (t) => {
  const { host, sse } = await setup(t);
  const msgId = 'plan-msg';
  host.addEvent('cond-a', { kind: 'message_start', msgId });
  host.addEvent('cond-a', { kind: 'text_delta', msgId, blockIdx: 0, text: 'Plan message.' });
  host.addEvent('cond-a', { kind: 'tool_use', msgId, blockIdx: 1, toolUseId: 'tuP', name: 'ExitPlanMode', input: { plan: 'Plan body' } });
  host.addEvent('cond-a', { kind: 'plan_request', toolUseId: 'tuP', plan: 'Plan body', planPath: null });
  for (let i = 0; i < 600; i++) host.addEvent('cond-a', { kind: 'tool_use', msgId: `work${i}`, toolUseId: `w${i}`, name: 'Bash', input: {} });
  host.finishTurn('cond-a', 'The closing words.');
  const ev = (await sse.next('announce')).data;
  assert.equal(ev.text, 'Plan message.\n--- plan ---\nPlan body\nThe closing words.');
  assert.ok(host.requests.some((q) => q.url.startsWith('/api/instances/cond-a/events') && q.url.includes('before=')), 'an older page was read');
});

test('no ask is reported when the row shows no unanswered tool ask (auto-approved, answered, or prose-only)', async (t) => {
  const { host, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'plan', plan: 'auto-approved plan', row: { awaitingUser: null, awaitingUserSource: null } });
  assert.equal((await sse.next('announce')).data.ask, null);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, row: { awaitingUser: 'question', awaitingUserSource: 'text' } });
  const second = await sse.next('announce', (d) => d.text.includes('--- questions ---'));
  assert.equal(second.data.ask, null, 'the text still carries the questions');
  host.finishTurn('cond-a', 'plain reply');
  assert.equal((await sse.next('announce', (d) => d.text === 'plain reply')).data.ask, null);
});

test('a suppressed question turn is announced once, triggered by the instances frame alone', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS });
  const ev = await sse.next('announce');
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
  // More instances frames change nothing.
  for (let i = 0; i < 3; i++) host.broadcast({ t: 'instances' });
  await app.deps.announcer.reconcileRows();
  host.broadcast({ t: 'instances' });
  await drain(app, sse);
  assert.equal(announces(sse).length, 1);
});

// Invariant: a burst of instances frames announces the ask once and never calls /mcp.
test('a burst of instances frames announces once and makes no /mcp call', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS });
  for (let i = 0; i < 6; i++) host.broadcast({ t: 'instances' });
  await sse.next('announce');
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.equal(host.mcpCalls.length, 0);
  assert.equal(announces(sse).length, 1);
});

// Invariant: a notified ask turn is announced once even though an instances frame arrives too, with no /mcp call.
test('a notified ask turn is announced once even though an instances frame arrives too', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'plan', plan: 'p', planPath: '/p.md' });
  await sse.next('announce');
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.equal(announces(sse).length, 1);
  assert.equal(host.mcpCalls.length, 0);
});

test('an ask whose turn has not ended is not announced early, then is once the turn ends', async (t) => {
  const { host, app, sse } = await setup(t);
  // The host sets the ask at the tool call; the turn_end lands later.
  host.setRow('cond-a', { awaitingUser: 'question', awaitingUserSource: 'tool', lastResponseAt: 5 });
  host.addEvent('cond-a', { kind: 'assistant_message', msgId: 'early', message: { content: [{ type: 'text', text: 'asking' }] } });
  host.addEvent('cond-a', { kind: 'user_question', toolUseId: 't', questions: QUESTIONS });
  host.broadcast({ t: 'instances' });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse), []);
  host.addEvent('cond-a', { kind: 'turn_end', isError: false });
  host.broadcast({ t: 'instances' });
  const ev = await sse.next('announce');
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
});

// Invariant: announcing needs only the events route, so a conductor with no host session id yet is still announced.
test('a conductor with no host session id yet is announced from its events', async (t) => {
  const { host, sse } = await setup(t);
  host.setRow('cond-a', { sessionId: null });
  host.finishTurn('cond-a', 'spawned fast');
  assert.equal((await sse.next('announce')).data.text, 'spawned fast');
  assert.equal(host.mcpCalls.length, 0);
});

test('a host ring reset replays nothing, and the next turn is announced', async (t) => {
  const { host, app, sse } = await setup(t);
  const filler = () => { for (let i = 0; i < 5; i++) host.addEvent('cond-a', { kind: 'tool_use', name: 'Bash' }); };
  filler();
  host.finishTurn('cond-a', 'turn one', { frames: false });
  filler();
  const second = host.finishTurn('cond-a', 'turn two', { frames: false });
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['turn two']);
  const handled = cursor(app);
  assert.equal(handled.lastHandledTurnSeq, second._seq);
  // Respawn: the history is replayed into a ring with fewer, renumbered events.
  host.resetRing('cond-a', { drop: (ev) => ev.kind === 'tool_use' });
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  assert.equal(announces(sse).length, 1, 'the replayed turn is not announced again');
  assert.equal(cursor(app).lastHandledTurnSeq, 10, 'the handled seq follows the renumbering');
  assert.equal(cursor(app).lastHandledMsgId, handled.lastHandledMsgId);
  host.finishTurn('cond-a', 'turn three');
  assert.equal((await sse.next('announce', (d) => d.text === 'turn three')).data.turnSeq, 15);
});

test('a replayed turn is silent even when its new _seq is higher than the handled one', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishTurn('cond-a', 'already heard', { frames: false });
  await app.deps.announcer.reconcile();
  const heard = cursor(app);
  // Replay under shifted numbering: two extra events up front.
  host.resetRing('cond-a');
  host.state.events['cond-a'] = [{ kind: 'tool_use', _seq: 1 }, { kind: 'tool_use', _seq: 2 }, ...host.state.events['cond-a'].map((ev) => ({ ...ev, _seq: ev._seq + 2 }))];
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  assert.equal(announces(sse).length, 1);
  assert.equal(cursor(app).lastHandledTurnSeq, heard.lastHandledTurnSeq + 2);
});

test('a turn that said nothing is announced even after an announced turn', async (t) => {
  const { host, sse } = await setup(t);
  host.finishTurn('cond-a', 'talked');
  await sse.next('announce');
  host.addEvent('cond-a', { kind: 'turn_end', isError: true });
  host.endTurn('cond-a');
  const ev = await sse.next('announce', (d) => d.isError);
  assert.equal(ev.data.turnSeq, 6);
});

test('a long reply keeps the questions whole and cuts the prose before them', async (t) => {
  const { host, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'word '.repeat(2000) });
  const ev = await sse.next('announce');
  assert.ok(ev.data.text.length <= 4000);
  assert.match(ev.data.text, /…\n--- questions ---\n1\. Which database\?/);
  assert.ok(ev.data.text.endsWith('   - Lint: style\n   - Test: unit'), 'every option survives');
});

test('watching a conductor records the msgId of its last finished turn; watching again keeps the cursor', async (t) => {
  const { host, app } = await setup(t, { events: { 'cond-b': [{ kind: 'assistant_message', msgId: 'old-msg', message: { content: [{ type: 'text', text: 'old' }] } }, { kind: 'turn_end' }] } });
  await app.deps.announcer.watch('cond-b');
  await app.deps.announcer.reconcileRows(); // the pass the watch queued
  assert.equal(cursor(app, 'cond-b').lastHandledMsgId, 'old-msg');
  assert.equal(cursor(app).lastHandledMsgId, null);
  host.finishTurn('cond-b', 'newer', { frames: false });
  await app.deps.announcer.watch('cond-b');
  assert.equal(cursor(app, 'cond-b').lastHandledMsgId, 'old-msg', 'a second watch does not re-baseline');
  assert.equal(host.mcpCalls.length, 0);
});

// ---- a pending ask that is not the newest turn ----

const eventReads = (host) => host.requests.filter((q) => q.method === 'GET' && q.url.startsWith('/api/instances/cond-a/events')).length;
const listReads = (host) => host.requests.filter((q) => q.method === 'GET' && q.url === '/api/instances').length;
// A conductor that ended on an ask while waiting on a worker, then ran a later
// turn (a wake from the worker): the row still shows the unanswered ask and the
// conductor has not settled.
function askThenLaterTurn(host, ask, later = 'worker finished, carrying on') {
  const askEnd = host.finishAsk('cond-a', { ...ask, frames: false, row: { awaitingUser: ask.kind, awaitingUserSource: 'tool', awaitingWake: true } });
  const laterEnd = host.finishTurn('cond-a', later, { frames: false, row: { awaitingWake: true } });
  return { askEnd, laterEnd };
}

test('a pending question is announced by an instances frame even though a later turn exists', async (t) => {
  const { host, app, sse } = await setup(t);
  const { askEnd } = askThenLaterTurn(host, { kind: 'question', questions: QUESTIONS, prose: 'Two quick things.' });
  host.broadcast({ t: 'instances' });
  const ev = await sse.next('announce');
  assert.equal(ev.data.turnSeq, askEnd._seq, 'the ask\'s own turn, not the later one');
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
  assert.match(ev.data.text, /^Two quick things\.\n--- questions ---\n1\. Which database\?.*\n {3}- Postgres \(Recommended\): robust\n {3}- SQLite: tiny: embedded\n2\. Which checks\?.*\n {3}- Lint: style\n {3}- Test: unit$/s);
  await settle(app, sse);
  assert.equal(announces(sse).length, 1, 'the suppressed later turn stays silent on an ask-only trigger');
  assert.equal(cursor(app).lastHandledTurnSeq, -1, 'the turn cursor is untouched');
  assert.equal(cursor(app).lastHandledAskId, 'tu1');
});

test('the plain path announces the pending ask first, then the later turn, each once', async (t) => {
  const { host, app, sse } = await setup(t);
  const { askEnd, laterEnd } = askThenLaterTurn(host, { kind: 'question', questions: QUESTIONS });
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  const got = announces(sse);
  assert.deepEqual(got.map((a) => [a.turnSeq, a.ask?.kind ?? null]), [[askEnd._seq, 'question'], [laterEnd._seq, null]]);
  assert.equal(got[1].text, 'worker finished, carrying on');
  assert.equal(cursor(app).lastHandledTurnSeq, laterEnd._seq);
  // Duplicate triggers of every kind add nothing.
  host.broadcast({ t: 'instances' });
  host.broadcast({ t: 'instances' });
  await app.deps.announcer.reconcileRows();
  await drain(app, sse);
  assert.equal(announces(sse).length, 2);
});

test('a pending ask is not announced again after the host renumbers its ring', async (t) => {
  const { host, app, sse } = await setup(t);
  for (let i = 0; i < 6; i++) host.addEvent('cond-a', { kind: 'tool_use', name: 'Bash' });
  askThenLaterTurn(host, { kind: 'question', questions: QUESTIONS });
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  assert.equal(announces(sse).length, 2);
  host.resetRing('cond-a', { drop: (ev) => ev.kind === 'tool_use' });
  await app.deps.announcer.reconcile();
  host.broadcast({ t: 'instances' });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.equal(announces(sse).length, 2, 'the tool_use id keys the ask, so a new _seq does not re-announce it');
});

test('a pending plan behind a later turn is announced from its plan_request event', async (t) => {
  const { host, app, sse } = await setup(t);
  const { askEnd } = askThenLaterTurn(host, { kind: 'plan', plan: 'Step 1: do it', planPath: '/plans/x.md', prose: 'Plan below.' });
  host.broadcast({ t: 'instances' });
  const ev = await sse.next('announce');
  assert.equal(ev.data.turnSeq, askEnd._seq);
  assert.deepEqual(ev.data.ask, { kind: 'plan', planPath: '/plans/x.md' });
  assert.equal(ev.data.text, 'Plan below.\n--- plan · saved to /plans/x.md ---\nStep 1: do it');
  await settle(app, sse);
  assert.equal(announces(sse).length, 1);
});

test('a second ask after the first was announced is announced too', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'first' });
  await sse.next('announce', (d) => d.text.startsWith('first'));
  host.finishAsk('cond-a', { kind: 'question', questions: [QUESTIONS[0]], prose: 'second' });
  const second = await sse.next('announce', (d) => d.text.startsWith('second'));
  assert.deepEqual(second.data.ask, { kind: 'question', count: 1 });
  await settle(app, sse);
  assert.equal(announces(sse).length, 2);
});

test('the first send to a conductor already blocked on an ask announces that ask once, but not its old turns', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishTurn('cond-b', 'old news', { frames: false });
  const askEnd = host.finishAsk('cond-b', { kind: 'question', questions: QUESTIONS, prose: 'Blocked on you.', frames: false });
  await callTool(app, 'send_to_conductor', { session: 'cond-b', text: 'status?' });
  const ev = await sse.next('announce');
  assert.equal(ev.data.sessionId, 'cond-b');
  assert.equal(ev.data.turnSeq, askEnd._seq);
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
  assert.match(ev.data.text, /^Blocked on you\.\n--- questions ---/);
  // Sending again and every further trigger add nothing.
  await callTool(app, 'send_to_conductor', { session: 'cond-b', text: 'again' });
  await app.deps.announcer.reconcileRows();
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  const all = announces(sse);
  assert.equal(all.length, 1);
  assert.ok(all.every((a) => !a.text.includes('old news')), 'finished turns are not replayed on the first send');
});

test('an ask answered before a conductor is first acted on is not announced', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-b', { kind: 'question', questions: QUESTIONS, frames: false });
  host.setRow('cond-b', { awaitingUser: null, awaitingUserSource: null });
  await app.deps.announcer.watch('cond-b');
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse), []);
});

test('asks pending on two announced conductors are both announced from one instances frame', async (t) => {
  const { host, app, sse } = await setup(t, { watch: ['cond-a', 'cond-b'] });
  await afterWatchPass(app);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'A asks.', frames: false, row: heldAsk('question') });
  host.finishAsk('cond-b', { kind: 'plan', plan: 'Step 1', planPath: '/plans/b.md', prose: 'B plans.', frames: false, row: heldAsk('plan') });
  host.requests.length = 0;
  host.broadcast({ t: 'instances' });
  await sse.next('announce', (d) => d.sessionId === 'cond-a');
  await sse.next('announce', (d) => d.sessionId === 'cond-b');
  await settle(app, sse);
  const got = announces(sse);
  assert.deepEqual(got.map((a) => [a.sessionId, a.ask.kind]), [['cond-a', 'question'], ['cond-b', 'plan']]);
  assert.equal(listReads(host), 1, 'one instance-list read serves both conductors');
});

test('two announced conductors each get their turns announced with their own session id', async (t) => {
  const { host, app, sse } = await setup(t, { watch: ['cond-a', 'cond-b'] });
  host.finishTurn('cond-a', 'from alpha');
  host.finishTurn('cond-b', 'from beta');
  await sse.next('announce', (d) => d.sessionId === 'cond-b');
  await settle(app, sse);
  const got = announces(sse);
  assert.deepEqual(got.map((a) => [a.sessionId, a.text]), [['cond-a', 'from alpha'], ['cond-b', 'from beta']]);
  assert.equal(got[0].title, 'Alpha plan');
});

test('parallel first sends to two conductors announce both replies', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  host.onPrompt((msg) => host.finishTurn(msg.id, `reply to ${msg.id}`));
  const [a, b] = await Promise.all([
    callTool(app, 'send_to_conductor', { session: 'cond-a', text: 'one' }),
    callTool(app, 'send_to_conductor', { session: 'cond-b', text: 'two' }),
  ]);
  assert.deepEqual([a.ok, b.ok], [true, true]);
  await sse.next('announce', (d) => d.sessionId === 'cond-a');
  await sse.next('announce', (d) => d.sessionId === 'cond-b');
  await settle(app, sse);
  assert.deepEqual(announces(sse).map((x) => [x.sessionId, x.text]).sort(), [['cond-a', 'reply to cond-a'], ['cond-b', 'reply to cond-b']]);
});

test('answering a conductor not yet announced starts announcing it without re-announcing the answered question', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishAsk('cond-b', { kind: 'question', questions: QUESTIONS, prose: 'Blocked.', frames: false });
  host.setMcp('answer_question', (args) => mcpOk({ sessionId: args.sessionId, mode: 'plan', sentText: 't' }));
  // The row still shows the ask while the answer is delivered.
  const r = await callTool(app, 'answer_conductor_question', { session: 'cond-b', answers: [{ choices: ['1'] }, { choices: ['1'] }] });
  assert.equal(r.ok, true);
  assert.ok(cursor(app, 'cond-b'), 'the answered conductor is now announced');
  host.broadcast({ t: 'instances' });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse), [], 'the answered question is not announced');
  host.setRow('cond-b', { awaitingUser: null, awaitingUserSource: null });
  host.finishTurn('cond-b', 'carrying on');
  const ev = await sse.next('announce');
  assert.deepEqual([ev.data.sessionId, ev.data.text], ['cond-b', 'carrying on']);
});

test('answering an already-announced conductor marks its unreconciled ask handled', async (t) => {
  const { host, app, sse } = await setup(t);
  await app.deps.announcer.reconcile(); // flushes the ask reconcile that watching queued
  // The ask lands with no /ws frame, so nothing has reconciled it when the answer goes out.
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Blocked.', frames: false, row: { awaitingUser: 'question', awaitingUserSource: 'tool', awaitingWake: true } });
  host.setMcp('answer_question', (args) => mcpOk({ sessionId: args.sessionId, mode: 'plan', sentText: 't' }));
  const r = await callTool(app, 'answer_conductor_question', { session: 'cond-a', answers: [{ choices: ['1'] }, { choices: ['1'] }] });
  assert.equal(r.ok, true);
  host.broadcast({ t: 'instances' });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse), [], 'the row still shows the answered question; it is not announced');
});

test('a failed host write puts the ask back: the question or plan is announced again', async (t) => {
  const { host, app, sse } = await setup(t);
  t.mock.method(console, 'error', () => {});
  await app.deps.announcer.reconcile(); // flushes the ask reconcile that watching queued
  host.setMcp('answer_question', () => mcpThrown('kaboom'));
  host.setMcp('reject_plan', () => mcpThrown('kaboom'));
  const failed = async (name, args, session) => {
    const r = await callTool(app, name, { session, ...args });
    assert.deepEqual([r.ok, r.code], [false, 'HOST_MCP_ERROR'], name);
  };
  // An already-announced conductor and one first acted on by the failing call.
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'A asks.', frames: false });
  host.finishAsk('cond-b', { kind: 'plan', plan: 'Step 1', planPath: '/plans/b.md', prose: 'B plans.', frames: false });
  await failed('answer_conductor_question', { answers: [{ choices: ['1'] }, { choices: ['1'] }] }, 'cond-a');
  const a = await sse.next('announce', (d) => d.sessionId === 'cond-a');
  assert.deepEqual(a.data.ask, { kind: 'question', count: 2 });
  assert.equal(cursor(app, 'cond-b'), undefined);
  await failed('reject_conductor_plan', { feedback: 'smaller' }, 'cond-b');
  const b = await sse.next('announce', (d) => d.sessionId === 'cond-b');
  assert.deepEqual(b.data.ask, { kind: 'plan', planPath: '/plans/b.md' });
  assert.ok(cursor(app, 'cond-b'), 'the conductor stays announced');
  await settle(app, sse);
  assert.equal(announces(sse).length, 2, 'each ask is announced once');
});

test('an undo leaves a newer ask announced while the write was in flight handled, and announces nothing twice', async (t) => {
  const { host, app, sse } = await setup(t);
  t.mock.method(console, 'error', () => {});
  await app.deps.announcer.reconcile(); // flushes the ask reconcile that watching queued
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'First.', frames: false });
  let release;
  const held = new Promise((r) => { release = r; });
  host.setMcp('answer_question', async () => { await held; return mcpThrown('kaboom'); });
  const failing = callTool(app, 'answer_conductor_question', { session: 'cond-a', answers: [{ choices: ['1'] }, { choices: ['1'] }] });
  await waitFor(() => host.mcpCalls.some((c) => c.name === 'answer_question'), { what: 'the answer write to start' });
  // While the write is in flight a newer question lands and is announced.
  host.finishAsk('cond-a', { kind: 'question', questions: [QUESTIONS[0]], prose: 'Third.', frames: false });
  await app.deps.announcer.reconcileRows();
  await sse.next('announce', (d) => d.text.startsWith('Third.'));
  release();
  assert.equal((await failing).code, 'HOST_MCP_ERROR');
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  const newest = host.state.events['cond-a'].findLast((e) => e.kind === 'user_question').toolUseId;
  assert.equal(cursor(app).lastHandledAskId, newest, 'the undo did not restore the older mark');
  assert.deepEqual(announces(sse).map((a) => a.text.split('\n')[0]), ['Third.'], 'the newer ask is announced once and the answered one not at all');
});

test('a conductor whose events route 404s while still listed is pruned from the announced set', async (t) => {
  const { host, app, sse } = await setup(t, { watch: ['cond-a', 'cond-b'] });
  host.state.eventsGone.add('cond-a');
  host.endTurn('cond-a');
  await waitFor(() => cursor(app, 'cond-a') === undefined, { what: 'the 404ing conductor to be pruned' });
  assert.ok(host.state.instances.some((i) => i.id === 'cond-a'), 'its row is still listed');
  assert.deepEqual(Object.keys(app.deps.state.get().watched), ['cond-b'], 'other conductors are kept');
  host.finishTurn('cond-b', 'still announced');
  assert.equal((await sse.next('announce')).data.sessionId, 'cond-b');
});

test('a legacy state.json with an active target announces nothing', async (t) => {
  const host = await startFakeHost({ instances: [CONDUCTOR_A] });
  const root = await tempDir();
  await fs.mkdir(dataDirIn(root), { recursive: true });
  await fs.writeFile(path.join(dataDirIn(root), 'state.json'), JSON.stringify({ activeTargetId: 'cond-a', lastHandledTurnSeq: -1, lastHandledMsgId: null, lastHandledAskId: null }));
  const app = await startApp({ host, root });
  t.after(async () => { await app.stop(); await host.close(); });
  const sse = sseClient(`${app.url}/api/events`);
  t.after(() => sse.close());
  await sse.ready;
  assert.deepEqual(app.deps.state.get(), { watched: {} });
  host.finishTurn('cond-a', 'nobody asked for this');
  await drain(app, sse);
  assert.deepEqual(announces(sse), []);
  await callTool(app, 'send_to_conductor', { session: 'cond-a', text: 'now' });
  assert.deepEqual(Object.keys(app.deps.state.get().watched), ['cond-a']);
  assert.equal('activeTargetId' in JSON.parse(await fs.readFile(app.deps.state.file, 'utf8')), false, 'the next write drops the legacy fields');
});

// ---- sub-agent messages ----

test('a sub-agent message between the question and turn_end does not change the turn\'s msgId or text', async (t) => {
  const { host, app, sse } = await setup(t);
  host.addEvent('cond-a', { kind: 'assistant_message', msgId: 'main-1', message: { content: [{ type: 'text', text: 'Two quick things.' }] } });
  host.addEvent('cond-a', { kind: 'user_question', toolUseId: 'toolu_q', questions: QUESTIONS });
  host.addEvent('cond-a', { kind: 'assistant_message', msgId: 'sub-1', parentToolUseId: 'toolu_task', message: { content: [{ type: 'text', text: 'sub-agent chatter' }] } });
  const end = host.addEvent('cond-a', { kind: 'turn_end', isError: false });
  host.setRow('cond-a', { awaitingUser: 'question', awaitingUserSource: 'tool', lastResponseAt: 9 });
  host.broadcast({ t: 'instances' });
  const ev = await sse.next('announce');
  assert.equal(ev.data.turnSeq, end._seq);
  assert.doesNotMatch(ev.data.text, /sub-agent chatter/);
  assert.match(ev.data.text, /^Two quick things\.\n--- questions ---/, 'the host\'s own rendering, so the stale-turn guard accepted it');
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
  assert.equal(cursor(app).lastHandledMsgId, 'main-1');
});

test('a sub-agent turn_end is not a turn of the conductor', async (t) => {
  const { host, app, sse } = await setup(t);
  host.finishTurn('cond-a', 'real turn', { frames: false });
  await app.deps.announcer.reconcile();
  const handled = cursor(app);
  host.addEvent('cond-a', { kind: 'turn_end', parentToolUseId: 'toolu_task', isError: false });
  await app.deps.announcer.reconcile();
  await settle(app, sse);
  assert.equal(announces(sse).length, 1);
  assert.deepEqual(cursor(app), handled);
});

// ---- latching ----

test('an unchanged ask state costs one events read, however many instances frames follow', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  host.requests.length = 0;
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, row: heldAsk('question') });
  for (let i = 0; i < 6; i++) host.broadcast({ t: 'instances' });
  await sse.next('announce');
  await app.deps.announcer.reconcileRows();
  assert.equal(eventReads(host), 1);
  const lists = listReads(host);
  for (let i = 0; i < 5; i++) await app.deps.announcer.reconcileRows();
  assert.equal(eventReads(host), 1, 'later frames read only the instance list');
  assert.equal(listReads(host), lists + 5);
  assert.equal(announces(sse).length, 1);
});

test('a row ask with no matching event settles after one probe; a new ask state probes again', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  host.requests.length = 0;
  // The row claims an ask, but the events window holds no such event.
  host.setRow('cond-a', { awaitingUser: 'plan', awaitingUserSource: 'tool', lastResponseAt: 50 });
  for (let i = 0; i < 4; i++) await app.deps.announcer.reconcileRows();
  assert.equal(eventReads(host), 1);
  // A different ask state is probed, and a real ask is then announced.
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, frames: false });
  await app.deps.announcer.reconcileRows();
  assert.equal(eventReads(host), 2);
  await settle(app, sse);
  assert.equal(announces(sse).length, 1);
});

// ---- oversized questions ----

const BIG = Array.from({ length: 10 }, (_, q) => ({
  question: `Question ${q + 1}?`,
  header: `H${q + 1}`,
  multiSelect: false,
  options: Array.from({ length: 6 }, (_, o) => ({ label: `Q${q + 1}-Option-${o + 1}`, description: 'long description '.repeat(12) })),
}));

test('an oversized questions section keeps every label, is flagged truncated, and ask.count stays true', async (t) => {
  const { host, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'question', questions: BIG, prose: 'Lots of questions.' });
  const ev = await sse.next('announce');
  assert.ok(ev.data.text.length <= 4000);
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 10, truncated: true });
  for (let q = 1; q <= 10; q++) for (let o = 1; o <= 6; o++) assert.ok(ev.data.text.includes(`Q${q}-Option-${o}`), `Q${q}-Option-${o}`);
  assert.ok(ev.data.text.includes('…'), 'descriptions were shortened');
});

test('a questions section that fits is not flagged', async (t) => {
  const { host, sse } = await setup(t);
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'word '.repeat(2000) });
  assert.deepEqual((await sse.next('announce')).data.ask, { kind: 'question', count: 2 });
});

// ---- unhandled rejections ----

// Collects process-level unhandled rejections for the test's duration.
function watchRejections(t) {
  const seen = [];
  const on = (e) => seen.push(e);
  process.on('unhandledRejection', on);
  t.after(() => process.off('unhandledRejection', on));
  return seen;
}
const ticks = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

test('a malformed user_question payload is announced without throwing or rejecting unhandled', async (t) => {
  const { host, sse } = await setup(t);
  const rejections = watchRejections(t);
  t.mock.method(console, 'error', () => {});
  host.finishAsk('cond-a', { kind: 'question', questions: [{ question: 'Pick?', options: [null, { label: 'A' }, 7] }, null], prose: 'Odd payload.' });
  const ev = await sse.next('announce');
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 2 });
  assert.match(ev.data.text, /^Odd payload\.\n--- questions ---\n1\. Pick\? \(multiSelect: false\)\n {3}- \n {3}- A\n {3}- \n2\. {2}\(multiSelect: false\)$/);
  await ticks();
  assert.deepEqual(rejections, []);
});

test('a reconcile that throws is logged by every trigger, never left unhandled', async (t) => {
  const { host, app } = await setup(t);
  const rejections = watchRejections(t);
  const logged = t.mock.method(console, 'error', () => {});
  app.deps.state.update = async () => { throw new Error('disk full'); };
  const failures = () => logged.mock.calls.filter((c) => c.arguments[0] === 'code-live: reconcile failed:' && c.arguments[1] === 'disk full').length;
  // the instances hint for a turn
  host.finishTurn('cond-a', 'first');
  await waitFor(() => failures() >= 1, { what: 'a logged failure for the turn hint' });
  // host link reopen
  const before = failures();
  host.dropConnections();
  await waitFor(() => failures() > before, { what: 'a logged failure for link open' });
  // instances frame, with a pending ask so the ask-only run gets as far as writing
  const afterOpen = failures();
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, frames: false });
  host.broadcast({ t: 'instances' });
  await waitFor(() => failures() > afterOpen, { what: 'a logged failure for instances' });
  // the direct entry point used at startup
  const beforeDirect = failures();
  await app.deps.announcer.reconcileLogged();
  assert.ok(failures() > beforeDirect);
  await ticks();
  assert.deepEqual(rejections, []);
});

// ---- dropped options ----

test('a questions section too big even for bare labels is announced as missing options, not merely shortened', async (t) => {
  const { host, sse } = await setup(t);
  const many = [{ question: 'Which?', header: 'Pick', multiSelect: false, options: Array.from({ length: 400 }, (_, i) => ({ label: `Opt ${i}`, description: 'desc '.repeat(20) })) }];
  host.finishAsk('cond-a', { kind: 'question', questions: many, prose: 'Pick one.' });
  const ev = await sse.next('announce');
  assert.ok(ev.data.text.length <= 4000);
  assert.deepEqual(ev.data.ask, { kind: 'question', count: 1, truncated: true, dropped: true });
  assert.match(ev.data.text, /\n… \d+ more line\(s\) not shown$/);
});

// ---- the host announces a turn end by the bare instances hint alone ----

// Sends the host's bare instances hint and waits until the pass it triggered has finished.
async function hint(host, app, sse) {
  await app.deps.announcer.watch('cond-a'); // a no-op for a watched conductor, queued behind earlier passes
  const lists = listReads(host);
  host.broadcast({ t: 'instances' });
  await waitFor(() => listReads(host) > lists, { what: "the hint's instance-list read" });
  await app.deps.announcer.watch('cond-a'); // resolves after the hint's pass
  await settle(app, sse);
}

// Appends one turn as the host streams it and returns its turn_end.
function streamTurn(host, msgId, text) {
  host.addEvent('cond-a', { kind: 'message_start', msgId });
  host.addEvent('cond-a', { kind: 'text_delta', msgId, blockIdx: 0, text });
  host.addEvent('cond-a', { kind: 'assistant_message', msgId, blockIdx: 0, message: { content: [{ type: 'text', text }] } });
  return host.addEvent('cond-a', { kind: 'turn_end', isError: false, stopReason: 'end_turn' });
}

// Invariant: the host sends no turn_notification, so the instances hint alone announces the reply to a send.
test('the reply to a send is announced from the instances hint alone (the host sends no turn_notification)', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  const sent = await callTool(app, 'send_to_conductor', { session: 'cond-a', text: 'go' });
  assert.equal(sent.ok, true);
  const end = streamTurn(host, 'r1', 'the reply');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10 });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => [a.sessionId, a.text, a.turnSeq]), [['cond-a', 'the reply', end._seq]]);
});

// Invariant: a turn that ends while the conductor waits on a worker stays silent and unread until it settles, then is announced once.
test('a turn that ends while the conductor waits on a worker is announced once it settles', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  streamTurn(host, 'r1', 'dispatched a worker');
  host.setRow('cond-a', { status: 'idle', awaitingWake: true, liveTurnEnds: 1, lastResponseAt: 10 });
  const reads = eventReads(host);
  await hint(host, app, sse);
  assert.deepEqual(announces(sse), []);
  assert.equal(eventReads(host), reads, 'no events are read while it is on a worker');
  assert.equal(cursor(app).lastHandledTurnSeq, -1, 'the cursor is untouched');
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['dispatched a worker']);
});

// Invariant: a hint for a settled conductor whose liveTurnEnds has not changed costs one list read and no events read.
test('a hint for a settled conductor with an unchanged liveTurnEnds reads no events', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  host.finishTurn('cond-a', 'one turn', { frames: false });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['one turn']);
  const reads = eventReads(host);
  const lists = listReads(host);
  for (let i = 0; i < 3; i++) await hint(host, app, sse);
  assert.equal(eventReads(host), reads);
  assert.ok(listReads(host) >= lists + 3);
  assert.equal(announces(sse).length, 1);
});

// Invariant: only a turn end the host counted (liveTurnEnds bumped) triggers an announcement from the hint.
test('a turn end that does not bump liveTurnEnds is not announced by the hint', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  streamTurn(host, 'r1', 'a nudge-chain turn');
  host.setRow('cond-a', { status: 'idle', lastResponseAt: 10 });
  const reads = eventReads(host);
  await hint(host, app, sse);
  assert.deepEqual(announces(sse), []);
  assert.equal(eventReads(host), reads);
});

// ---- review round 1: stale rows, failed passes, a missing counter, status clauses ----

const rowOf = (host, id = 'cond-a') => host.state.instances.find((i) => i.id === id);

// Makes the first instance-list read return a list captured before `act` ran on the host, as a read
// that raced the host does; later reads are real.
function staleFirstList(t, app, act) {
  const real = app.deps.api.listInstances.bind(app.deps.api);
  let calls = 0;
  t.mock.method(app.deps.api, 'listInstances', async () => {
    if (calls++ > 0) return real();
    const captured = structuredClone(await real());
    act();
    return captured;
  });
}

// Invariant: a pass whose instance list predates the ask its events show announces the turn once, with the ask.
test('a stale row does not announce a turn without its ask and then again with it', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  staleFirstList(t, app, () => host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Two quick things.', frames: false }));
  await app.deps.announcer.watch('cond-a', { seq: -1 });
  await app.deps.announcer.reconcileRows();
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => [a.text.split('\n')[0], a.ask?.kind ?? null]), [['Two quick things.', 'question']]);
});

// Invariant: the same holds for a single-conductor reconcile whose row was read before the ask.
test('a single-conductor reconcile on a stale row announces the turn once, with the ask', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  staleFirstList(t, app, () => host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Two quick things.', frames: false }));
  await app.deps.announcer.reconcile('cond-a');
  await app.deps.announcer.reconcile('cond-a');
  await settle(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.ask?.kind ?? null), ['question']);
});

// Invariant: a pass whose events read failed leaves the counter unrecorded, so the next hint announces the turn.
test('a turn is announced by a later hint after an events read failed', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  t.mock.method(console, 'error', () => {});
  streamTurn(host, 'r1', 'lost once');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10 });
  const failing = t.mock.method(app.deps.api, 'getEvents', async () => { throw Object.assign(new Error('HOST_UNAVAILABLE'), { code: 'HOST_UNAVAILABLE' }); });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse), []);
  failing.mock.restore();
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['lost once']);
});

// Invariant: a pass that throws while writing state leaves the counter unrecorded, so the next hint announces the turn.
test('a turn is announced by a later hint after a state write failed', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  t.mock.method(console, 'error', () => {});
  streamTurn(host, 'r1', 'lost once');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10 });
  const update = app.deps.state.update;
  app.deps.state.update = async () => { throw new Error('disk full'); };
  await hint(host, app, sse);
  assert.deepEqual(announces(sse), []);
  app.deps.state.update = update;
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['lost once']);
});

// Invariant: a settled row with no usable liveTurnEnds is reconciled on every hint, and logged once per conductor.
test('a settled row with no liveTurnEnds announces every turn, logging once', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  const logged = t.mock.method(console, 'error', () => {});
  delete rowOf(host).liveTurnEnds;
  for (const n of [1, 2, 3]) {
    streamTurn(host, `r${n}`, `turn ${n}`);
    await hint(host, app, sse);
  }
  assert.deepEqual(announces(sse).map((a) => a.text), ['turn 1', 'turn 2', 'turn 3']);
  assert.equal(logged.mock.calls.filter((c) => String(c.arguments[0]).includes('cond-a')).length, 1);
});

// Invariant: a conductor busy only through displayStatus running, or only through waitingOnJob, is not read until that clears.
for (const [field, busy, clear] of [['displayStatus', 'running', 'idle'], ['waitingOnJob', true, false]]) {
  test(`a turn end while ${field} is ${busy} is announced once, when it clears`, async (t) => {
    const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
    streamTurn(host, 'r1', 'held back');
    host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, [field]: busy });
    const reads = eventReads(host);
    await hint(host, app, sse);
    assert.deepEqual(announces(sse), []);
    assert.equal(eventReads(host), reads);
    host.setRow('cond-a', { [field]: clear });
    await hint(host, app, sse);
    assert.deepEqual(announces(sse).map((a) => a.text), ['held back']);
  });
}

// Invariant: a counter that goes backwards (a fresh host instance) still announces the new turn.
test('a liveTurnEnds that resets to a lower value announces the new turn', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  streamTurn(host, 'r1', 'before the restart');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 3 });
  await hint(host, app, sse);
  streamTurn(host, 'r2', 'after the restart');
  host.setRow('cond-a', { liveTurnEnds: 0 });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['before the restart', 'after the restart']);
});

// Invariant: a conductor pruned and added again starts with no remembered counter, so its next turn is announced even at the same count.
test('a conductor re-added after a prune has its next turn announced at an unchanged counter', async (t) => {
  const { host, app, sse } = await setup(t);
  await afterWatchPass(app);
  streamTurn(host, 'r1', 'first');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1 });
  await hint(host, app, sse);
  host.setRow('cond-a', { project: 'code-live' });
  await app.deps.announcer.reconcileRows();
  assert.equal(cursor(app), undefined, 'pruned');
  host.setRow('cond-a', { project: '.conduct' });
  await app.deps.announcer.watch('cond-a');
  streamTurn(host, 'r2', 'second');
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['first', 'second']);
});

// Invariant: a pass whose list showed a settled conductor, but whose conductor went on a worker before the events were read, announces nothing until it settles.
test('a stale settled row does not announce a turn that ended on a worker', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  staleFirstList(t, app, () => host.finishTurn('cond-a', 'dispatched a worker', { frames: false, row: { awaitingWake: true } }));
  await app.deps.announcer.watch('cond-a', { seq: -1 });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse), []);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['dispatched a worker']);
});

// ---- review round 2 ----

// Invariant: a pass downgraded to ask-only because the conductor went busy during the events read does not record the counter, so the reply is announced once the work clears at the same counter.
test('a pass downgraded by a busy fresh row does not lose the turn', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  streamTurn(host, 'r1', 'held back once');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1 });
  staleFirstList(t, app, () => host.setRow('cond-a', { awaitingWake: true }));
  await app.deps.announcer.watch('cond-a', { seq: -1 });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse), []);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['held back once']);
});

// Invariant: a row that has no liveTurnEnds from the first pass on (no remembered counter) is reconciled on every hint, and logged once.
test('a row with no liveTurnEnds before the first pass announces every turn, logging once', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  const logged = t.mock.method(console, 'error', () => {});
  delete rowOf(host).liveTurnEnds;
  await app.deps.announcer.watch('cond-a', { seq: -1 });
  await app.deps.announcer.reconcileRows();
  for (const n of [1, 2, 3]) {
    streamTurn(host, `r${n}`, `turn ${n}`);
    await hint(host, app, sse);
  }
  assert.deepEqual(announces(sse).map((a) => a.text), ['turn 1', 'turn 2', 'turn 3']);
  assert.equal(logged.mock.calls.filter((c) => String(c.arguments[0]).includes('cond-a')).length, 1);
});

// Invariant: the row a full pass decides on is read after the events: a change made during the events read is seen.
test('a conductor that goes busy during the events read is not announced until it settles', async (t) => {
  const { host, app, sse } = await setup(t);
  streamTurn(host, 'r1', 'held back');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1 });
  const real = app.deps.api.getEvents.bind(app.deps.api);
  const during = t.mock.method(app.deps.api, 'getEvents', async (...args) => {
    const data = await real(...args);
    host.setRow('cond-a', { awaitingWake: true });
    return data;
  });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse), []);
  during.mock.restore();
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['held back']);
});

// Invariant: a hint that fully reconciles N settled conductors costs 1 + N instance-list reads (the snapshot, then one fresh read each).
test('settled asks on two announced conductors cost one list read plus one per conductor', async (t) => {
  const { host, app, sse } = await setup(t, { watch: ['cond-a', 'cond-b'] });
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'A asks.', frames: false });
  host.finishAsk('cond-b', { kind: 'plan', plan: 'Step 1', planPath: '/plans/b.md', prose: 'B plans.', frames: false });
  host.requests.length = 0;
  host.broadcast({ t: 'instances' });
  await sse.next('announce', (d) => d.sessionId === 'cond-a');
  await sse.next('announce', (d) => d.sessionId === 'cond-b');
  await settle(app, sse);
  assert.equal(listReads(host), 3);
});

// ---- watch_conductor_session ----

// Watches one conductor through the tool and returns its result entry.
async function watchOne(app, session) {
  const r = await callTool(app, 'watch_conductor_session', { sessions: [session] });
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 1);
  return r.results[0];
}

// Invariant: the mid-turn baseline marks only finished turns handled, so the turn in flight is announced when it ends.
test('watching a mid-turn conductor announces the turn in flight when it ends', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-b': [reply('old reply'), { kind: 'turn_end' }] } });
  const r = await watchOne(app, 'cond-b');
  assert.equal(r.status, 'running');
  await afterWatchPass(app);
  assert.deepEqual(await drain(app, sse), []);
  host.finishTurn('cond-b', 'done now');
  assert.equal((await sse.next('announce')).data.text, 'done now');
  assert.deepEqual((await drain(app, sse)).map((a) => a.text), ['done now']);
});

// Invariant: a turn held on a worker, a job or subagents is announced when it settles, not marked handled by the watch.
for (const [field, busy, label] of [['awaitingWake', true, 'on a worker'], ['waitingOnJob', true, 'on a job'], ['displayStatus', 'running', 'running']]) {
  test(`watching a conductor whose turn is held (${field} is ${busy}) announces that turn when it settles`, async (t) => {
    const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old reply'), { kind: 'turn_end' }] } });
    streamTurn(host, 'r1', 'the held turn');
    host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10, [field]: busy });
    const r = await watchOne(app, 'cond-a');
    assert.equal(r.status, label);
    assert.equal(cursor(app).lastHandledTurnSeq, -1);
    await hint(host, app, sse);
    assert.deepEqual(announces(sse), []);
    host.setRow('cond-a', { [field]: field === 'displayStatus' ? 'idle' : false });
    await hint(host, app, sse);
    assert.deepEqual(announces(sse).map((a) => a.text), ['the held turn']);
  });
}

// Invariant: the held baseline never depends on a bounded events read, so a single turn_end past a full page is still announced on settle.
test('a held conductor whose only turn_end lies past a full events page is announced on settle', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  host.addEvent('cond-a', { kind: 'message_start', msgId: 'big' });
  for (let i = 0; i < 520; i++) host.addEvent('cond-a', { kind: 'tool_use', msgId: 'big', blockIdx: 1, toolUseId: `u${i}`, name: 'Bash', input: {} });
  host.addEvent('cond-a', { kind: 'assistant_message', msgId: 'big', blockIdx: 0, message: { content: [{ type: 'text', text: 'the long held turn' }] } });
  host.addEvent('cond-a', { kind: 'turn_end', isError: false, stopReason: 'end_turn' });
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10, awaitingWake: true });
  const reads = eventReads(host);
  const r = await watchOne(app, 'cond-a');
  assert.equal(r.status, 'on a worker');
  assert.equal(eventReads(host), reads, 'the tool call reads no events');
  assert.equal(cursor(app).lastHandledTurnSeq, -1);
  await afterWatchPass(app);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['the long held turn']);
});

// Invariant: an idle conductor's past turns stay silent; only a turn that ends after the watch is announced.
test('watching an idle settled conductor announces nothing until a later turn ends', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('past reply'), { kind: 'turn_end' }] } });
  const r = await watchOne(app, 'cond-a');
  assert.equal(r.status, 'idle');
  await afterWatchPass(app);
  assert.deepEqual(await drain(app, sse), []);
  host.finishTurn('cond-a', 'a later turn');
  assert.equal((await sse.next('announce')).data.text, 'a later turn');
  assert.deepEqual((await drain(app, sse)).map((a) => a.text), ['a later turn']);
});

// Makes cond-a mid-turn and lets `finish` run once, as its first events read is served.
function endDuringBaseline(host, finish) {
  host.setRow('cond-a', { status: 'turn', displayStatus: 'turn' });
  let once = true;
  host.onEvents((id) => {
    if (id !== 'cond-a' || !once) return;
    once = false;
    finish();
  });
}

// Invariant: a turn that ends after the watch request is announced once on settle, even though the baseline already saw its turn_end.
for (const [field, busy, label] of [['awaitingWake', true, 'on a worker'], ['waitingOnJob', true, 'on a job'], ['displayStatus', 'running', 'running']]) {
  test(`a turn that ends into a held state (${field}) during the watch's baseline is announced once, when it settles`, async (t) => {
    const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old reply'), { kind: 'turn_end' }] } });
    endDuringBaseline(host, () => host.finishTurn('cond-a', 'ended into a busy wait', { frames: false, row: { [field]: busy } }));
    const r = await watchOne(app, 'cond-a');
    assert.equal(r.status, label);
    assert.equal(cursor(app).lastHandledTurnSeq, -1, 'the lowering ran');
    assert.equal(cursor(app).lastHandledMsgId, null);
    await hint(host, app, sse);
    assert.deepEqual(announces(sse), []);
    host.setRow('cond-a', { [field]: field === 'displayStatus' ? 'idle' : false });
    await hint(host, app, sse);
    assert.deepEqual(announces(sse).map((a) => a.text), ['ended into a busy wait']);
    await drain(app, sse);
    await hint(host, app, sse);
    assert.deepEqual(announces(sse).map((a) => a.text), ['ended into a busy wait']);
  });
}

// Invariant: lowering clears the recorded counter and queues its own pass, so a conductor that settled before the lowering is still announced without a new hint.
test('the held-turn lowering re-arms a hint whose full pass already ran', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  streamTurn(host, 'r1', 'held then settled');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10 });
  const include = await app.deps.announcer.watch('cond-a');
  await app.deps.announcer.reconcileRows();
  await include();
  await app.deps.announcer.watch('cond-a');
  await settle(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['held then settled']);
  await hint(host, app, sse);
  await drain(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['held then settled']);
});

// Invariant: an announcement after the baseline makes the lowering a no-op, so nothing is announced twice.
test('the held-turn lowering never rewrites a cursor a reconcile has written since', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old'), { kind: 'turn_end' }] } });
  const include = await app.deps.announcer.watch('cond-a');
  streamTurn(host, 'r2', 'later turn');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, lastResponseAt: 10 });
  await hint(host, app, sse);
  await include();
  await drain(app, sse);
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['later turn']);
});

// Invariant: an ask on the held turn is announced once, whichever of the ask-only pass and the lowering runs first. (A guard: it may pass before the change.)
test("a question that ends a turn into a held state during the watch's baseline is announced once", async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old'), { kind: 'turn_end' }] } });
  endDuringBaseline(host, () => host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Asks while a worker runs.', frames: false, row: heldAsk('question') }));
  const r = await watchOne(app, 'cond-a');
  assert.equal(r.status, 'on a worker');
  await hint(host, app, sse);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  await drain(app, sse);
  const got = announces(sse);
  assert.equal(got.length, 1);
  assert.equal(got[0].ask.kind, 'question');
  assert.match(got[0].text, /Asks while a worker runs\./);
});

// Invariant: a watch that did not add the conductor never moves its cursor. (A guard: it may pass before the change.)
test('watching an already-announced conductor that becomes held after the lookup announces its turn once', async (t) => {
  const { host, app, sse } = await setup(t);
  const real = app.deps.announcer.watch.bind(app.deps.announcer);
  t.mock.method(app.deps.announcer, 'watch', async (...args) => {
    const out = await real(...args);
    assert.equal(out, null, 'cond-a was already announced');
    streamTurn(host, 'r1', 'already announced');
    host.setRow('cond-a', { status: 'idle', liveTurnEnds: 1, awaitingWake: true });
    await app.deps.announcer.reconcile();
    return out;
  });
  await watchOne(app, 'cond-a');
  assert.notEqual(cursor(app).lastHandledTurnSeq, -1, 'the cursor was not lowered');
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  await drain(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['already announced']);
});

// Invariant: every entry runs the same per-conductor watch path, including the race fix.
test('a later entry of a multi-conductor watch gets the race fix too', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old reply'), { kind: 'turn_end' }] } });
  endDuringBaseline(host, () => host.finishTurn('cond-a', 'held by a worker', { frames: false, row: { awaitingWake: true } }));
  const r = await callTool(app, 'watch_conductor_session', { sessions: ['cond-b', 'cond-a'] });
  assert.deepEqual(r.results.map((x) => x.sessionId), ['cond-b', 'cond-a']);
  assert.equal(cursor(app).lastHandledTurnSeq, -1, 'the lowering ran');
  assert.equal(cursor(app).lastHandledMsgId, null);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  await drain(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['held by a worker']);
});

// Invariant: a write to the ask fields (an older ask announced, a hold and its undo) never cancels the lowering, so the held turn is still announced once it settles.
test('a stale older ask announced during a mid-turn watch does not stop the held turn from being announced', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  const askEnd = host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Old ask.', frames: false, row: heldAsk('question') });
  endDuringBaseline(host, () => host.finishTurn('cond-a', 'later held turn', { frames: false, row: { awaitingWake: true } }));
  const r = await watchOne(app, 'cond-a');
  assert.equal(r.status, 'on a worker');
  await hint(host, app, sse);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  await drain(app, sse);
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => [a.turnSeq === askEnd._seq ? 'ask' : 'later', a.text.startsWith('Old ask.') || a.text === 'later held turn']), [['ask', true], ['later', true]]);
});

// Invariant: same, for a conductor that was settled at the lookup and is held by the time its first pass runs.
test('a stale older ask announced for a conductor that settled then turned held does not stop the held turn', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  const askEnd = host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Old ask.', frames: false, row: heldAsk('question') });
  host.finishTurn('cond-a', 'later held turn', { frames: false, row: { awaitingWake: true } });
  const include = await app.deps.announcer.watch('cond-a');
  await include();
  assert.equal(cursor(app).lastHandledTurnSeq, -1);
  await hint(host, app, sse);
  host.setRow('cond-a', { awaitingWake: false });
  await hint(host, app, sse);
  await drain(app, sse);
  await hint(host, app, sse);
  const got = announces(sse);
  assert.deepEqual(got.map((a) => a.turnSeq === askEnd._seq), [true, false]);
  assert.equal(got[1].text, 'later held turn');
});

// Invariant: a holdAsk and undo between the baseline and the lowering leave the lowering in force.
test('a holdAsk and undo between the baseline and the lowering do not cancel it', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old'), { kind: 'turn_end' }] } });
  host.setRow('cond-a', { status: 'turn', displayStatus: 'turn', awaitingUser: 'question', awaitingUserSource: 'tool' });
  host.addEvent('cond-a', { kind: 'user_question', toolUseId: 'tu9', questions: QUESTIONS });
  const include = await app.deps.announcer.watch('cond-a');
  const seqBefore = cursor(app).lastHandledTurnSeq;
  const undo = await app.deps.announcer.holdAsk('cond-a', 'question');
  assert.notEqual(cursor(app).lastHandledAskId, null, 'the hold wrote the ask field');
  await undo();
  assert.equal(cursor(app).lastHandledTurnSeq, seqBefore, 'the hold and its undo left the turn cursor alone');
  await include();
  assert.equal(cursor(app).lastHandledTurnSeq, -1);
  assert.equal(cursor(app).lastHandledMsgId, null);
  await drain(app, sse);
});

// Invariant: the announced-turn marker covers one baseline, so seqs announced before a prune and renumber never suppress a new held turn.
test('a held turn after a prune and a renumbered ring is announced although higher seqs were announced before', async (t) => {
  const { host, app, sse } = await setup(t);
  const row = { ...host.state.instances.find((i) => i.id === 'cond-a') };
  streamTurn(host, 'r1', 'first');
  streamTurn(host, 'r2', 'second');
  host.setRow('cond-a', { status: 'idle', liveTurnEnds: 2, lastResponseAt: 10 });
  await hint(host, app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['second']);
  host.state.instances = host.state.instances.filter((i) => i.id !== 'cond-a');
  await app.deps.announcer.reconcileRows();
  assert.equal(cursor(app), undefined, 'pruned');
  // The ring is renumbered: the new turn ends at a seq below everything announced.
  host.state.instances.push({ ...row, status: 'idle', displayStatus: 'idle', liveTurnEnds: 1, awaitingWake: true });
  host.state.events['cond-a'] = [
    { kind: 'message_start', msgId: 'n1', _seq: 1 },
    { kind: 'assistant_message', msgId: 'n1', blockIdx: 0, message: { content: [{ type: 'text', text: 'renumbered' }] }, _seq: 2 },
    { kind: 'turn_end', isError: false, stopReason: 'end_turn', _seq: 3 },
  ];
  const include = await app.deps.announcer.watch('cond-a');
  await include();
  assert.equal(cursor(app).lastHandledTurnSeq, -1, 'the lowering ran');
  host.setRow('cond-a', { awaitingWake: false });
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.deepEqual(announces(sse).map((a) => a.text), ['second', 'renumbered']);
});

// Invariant: a conductor pruned between the baseline and the lowering is not revived and nothing is announced.
test('the held-turn lowering resolves without effect for a conductor pruned since the baseline', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [], events: { 'cond-a': [reply('old'), { kind: 'turn_end' }] } });
  const include = await app.deps.announcer.watch('cond-a');
  host.state.instances = host.state.instances.filter((i) => i.id !== 'cond-a');
  await app.deps.announcer.reconcileRows();
  await include();
  assert.equal(cursor(app), undefined);
  assert.deepEqual(await drain(app, sse), []);
});

// Invariant: a replay patch (the turn cursor moves, its msgId is kept) between the baseline and the lowering cancels it, so the replayed turn is not announced.
test('the held-turn lowering is skipped when a replay patch moved the turn cursor since', async (t) => {
  const { app } = await setup(t, { watch: [], events: { 'cond-a': [reply('old'), { kind: 'turn_end' }] } });
  const include = await app.deps.announcer.watch('cond-a');
  await app.deps.announcer.reconcileRows();
  const before = cursor(app);
  // A replay patch moves the turn seq and keeps the msgId.
  await app.deps.state.update({ watched: { ...app.deps.state.get().watched, 'cond-a': { ...before, lastHandledTurnSeq: before.lastHandledTurnSeq + 5 } } });
  await include();
  assert.equal(cursor(app).lastHandledTurnSeq, before.lastHandledTurnSeq + 5, 'the moved cursor is left alone');
  assert.equal(cursor(app).lastHandledMsgId, before.lastHandledMsgId);
});

// Invariant: a lowering belongs to the baseline its watch wrote, so a prune and re-add at the same turn seq never lets a stale lowering re-announce a turn.
test('a stale held-turn lowering is skipped after a prune and a re-add at the same turn seq', async (t) => {
  const { host, app, sse } = await setup(t, { watch: [] });
  host.finishAsk('cond-a', { kind: 'question', questions: QUESTIONS, prose: 'Asks on B.', frames: false, row: heldAsk('question') });
  const include = await app.deps.announcer.watch('cond-a');
  await app.deps.announcer.reconcileRows();
  await settle(app, sse);
  assert.equal(announces(sse).length, 1, 'the ask on B is announced alone');
  // A transient 404 prunes the conductor; an answer's holdAsk adds it again at the same turn seq.
  host.state.eventsGone.add('cond-a');
  await app.deps.announcer.reconcile('cond-a');
  assert.equal(cursor(app), undefined, 'pruned');
  host.state.eventsGone.delete('cond-a');
  await app.deps.announcer.holdAsk('cond-a', 'question');
  await include();
  assert.notEqual(cursor(app).lastHandledTurnSeq, -1, 'the stale lowering did not run');
  host.setRow('cond-a', { awaitingWake: false, awaitingUser: null, awaitingUserSource: null });
  await hint(host, app, sse);
  await drain(app, sse);
  assert.equal(announces(sse).length, 1);
});
