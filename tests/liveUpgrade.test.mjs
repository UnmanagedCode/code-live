// Pins the live endpoint's transport (src/liveUpgrade.js, src/liveProtocol.js):
// the upgrade gate admits an upgrade with no Origin or with an Origin equal to
// its Host and refuses any other Origin 403, a bad `client` label 400, a
// target that is not origin-form (a single leading `/`) 400 and a wrong path
// 404, all before the hub sees anything; the hub refuses a device
// past MAX_DEVICES with 1013; a consumer with too much unsent data is closed
// 4508; a peer that misses a pong is dropped; shutdown closes 1001 and
// terminates a peer that never finishes closing.
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { originAllowed, parseLiveRequest } from '../src/liveProtocol.js';
import { createLiveUpgrade, PING_INTERVAL_MS, MAX_BUFFERED_BYTES, CLOSE_GRACE_MS } from '../src/liveUpgrade.js';
import { MAX_DEVICES } from '../src/liveHub.js';
import { startFakeGemini } from './fakes/fakeGemini.mjs';
import { startApp, req, liveClient, waitFor } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 15000 }, fn);

function fakeIntervals() {
  let fn = null;
  const timeouts = [];
  return {
    intervalMs: null,
    setInterval(f, ms) { fn = f; this.intervalMs = ms; return { unref() {} }; },
    clearInterval() { fn = null; },
    tick() { fn?.(); },
    setTimeout(f, ms) { const h = { f, ms, unref() {} }; timeouts.push(h); return h; },
    timeouts,
    fireTimeouts() { for (const h of timeouts.splice(0)) h.f(); },
  };
}

async function setup(t, { liveUpgrade = {}, live = {} } = {}) {
  const gemini = await startFakeGemini();
  const logs = [];
  const app = await startApp({ gemini, startLink: false, live: { log: (l) => logs.push(l), ...live }, liveUpgrade: { log: (l) => logs.push(l), ...liveUpgrade } });
  const clients = [];
  const connect = (opts) => { const c = liveClient(app, opts); clients.push(c); return c; };
  t.after(async () => { for (const c of clients) c.ws.terminate(); await app.stop(); await gemini.close(); });
  return { gemini, app, connect, logs, port: Number(new URL(app.url).port) };
}

// A stand-in for a `ws` socket. `closesOnClose` models a peer that completes the close handshake.
function stubSocket({ closesOnClose = false } = {}) {
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closes: [],
    terminated: 0,
    send(data) { this.sent.push(data); },
    close(code, reason) {
      this.closes.push([code, reason]);
      if (closesOnClose) { this.readyState = 3; this.emit('close', code); }
    },
    terminate() { this.terminated++; this.readyState = 3; this.emit('close', 1006); },
    ping() {},
  });
}
const spyHub = (gone = []) => ({ attach: (ws) => { ws.on('close', (code) => gone.push(code)); }, closeAll() {} });

test('an upgrade with no Origin, or with an Origin equal to its Host, is admitted', async (t) => {
  const { connect, port } = await setup(t);
  for (const origin of [undefined, `http://127.0.0.1:${port}`]) {
    const c = connect({ origin });
    assert.equal((await c.json('hello')).type, 'hello', `origin ${origin}`);
  }
});

test('any other Origin is refused 403 before the hub sees it', async (t) => {
  const { connect, port, logs } = await setup(t);
  const bad = ['https://evil.example', 'null', '', `http://127.0.0.1:${port}/`, `http://127.0.0.1:${port + 1}`, `ws://127.0.0.1:${port}`, `http://localhost:${port}`];
  for (const origin of bad) assert.equal(await connect({ origin }).refused, 403, `origin ${JSON.stringify(origin)}`);
  assert.equal(await connect({ headers: { Origin: [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`] } }).refused, 403, 'a repeated Origin');
  assert.ok(!logs.some((l) => l.includes('device attached')), 'no refused upgrade reached the hub');
});

test('originAllowed: the Host is read under the Origin scheme, with default ports dropped and case folded', () => {
  const ok = (origin, host) => originAllowed({ origin, host });
  assert.equal(originAllowed({ host: 'x' }), true, 'no Origin');
  assert.equal(ok('http://example.com', 'example.com:80'), true);
  assert.equal(ok('https://example.com', 'EXAMPLE.com:443'), true);
  assert.equal(ok('https://example.com', 'example.com:80'), false);
  assert.equal(ok('http://example.com:8080', 'example.com:8080'), true);
  for (const host of [undefined, '', 'user@example.com', 'example.com/x', 'example.com?q', 'example.com#f', 'exa mple.com']) {
    assert.equal(ok('http://example.com', host), false, `host ${JSON.stringify(host)}`);
  }
  for (const origin of ['HTTP://example.com', 'http://Example.com', 'http://example.com:80', 'http://u@example.com', 'file:///x', 'http://example.com/path']) {
    assert.equal(ok(origin, 'example.com'), false, `origin ${origin} is not an exact serialized origin`);
  }
});

test('a client label must match CLIENT_LABEL_RE and appear once, else 400', async (t) => {
  const { connect, logs } = await setup(t);
  for (const bad of ['', 'x'.repeat(33), 'a%20b', '%0a', '%C3%A9', 'x%2Fy']) {
    assert.equal(await connect({ query: `?client=${bad}` }).refused, 400, `client=${bad}`);
  }
  for (const query of [`?client=watch&client=${'x'.repeat(33)}`, '?client=watch&client=watch']) {
    assert.equal(await connect({ query }).refused, 400, query);
  }
  const c = connect({ client: 'x'.repeat(32) });
  await c.json('hello');
  await waitFor(() => logs.some((l) => l.includes('device attached') && l.includes('x'.repeat(32))), { what: 'the labelled log line' });
});

test('a wrong path is 404, /api/voice included, and a plain GET of /api/live is not served', async (t) => {
  const { app, connect } = await setup(t);
  assert.equal(await connect({ path: '/api/voice' }).refused, 404);
  assert.equal(await connect({ path: '/api/other' }).refused, 404);
  assert.equal((await req(`${app.url}/api/live`)).status, 404);
  const malformed = await new Promise((resolve, reject) => {
    const r = http.request(`${app.url}/api/live`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    r.on('error', reject);
    r.end();
  });
  assert.equal(malformed, 400, 'ws answers a handshake without Sec-WebSocket-Key');
});

test('a target with an authority, a backslash, or not starting with a single /, is refused 400 whatever its path', () => {
  const headers = { host: 'evil.com' };
  const targets = [
    '//evil.com/api/live', 'http://evil.com/api/live', 'https://evil.com/api/live?client=x',
    '/\\evil.com/api/live', '/\\\\evil.com/api/live', '/\\/evil.com/api/live', '/api/live?client=a\\b', '/api\\live',
    '/\t/evil.com/api/live', '/\n/evil.com/api/live',
    'api/live', '*', '', undefined,
  ];
  for (const url of targets) {
    assert.deepEqual(parseLiveRequest({ url, headers }), { ok: false, status: 400 }, String(url));
  }
  assert.deepEqual(parseLiveRequest({ url: '/api/live', headers }), { ok: true, client: null });
});

test('a target that does not parse is refused 400 and the server keeps serving', async (t) => {
  assert.deepEqual(parseLiveRequest({ url: '//', headers: {} }), { ok: false, status: 400 });
  const { app, port } = await setup(t);
  const status = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    });
    let buf = '';
    sock.on('data', (d) => { buf += d; });
    sock.on('close', () => resolve(buf.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.equal(status, 'HTTP/1.1 400 Bad Request');
  assert.equal((await req(`${app.url}/api/health`)).status, 200);
});

test('the device past MAX_DEVICES is closed 1013 and the others stay', async (t) => {
  const { connect } = await setup(t);
  const admitted = Array.from({ length: MAX_DEVICES }, () => connect());
  for (const c of admitted) await c.json('hello');
  const extra = connect();
  assert.equal(await extra.closed, 1013);
  assert.ok(!extra.types().includes('hello'));
  admitted[0].ws.close(1000);
  await admitted[0].closed;
  const next = connect();
  await next.json('hello');
  assert.ok(admitted.slice(1).every((c) => c.ws.readyState === 1));
});

test('a consumer with too much unsent data is closed 4508 once, and the hub sees the socket go', () => {
  const gone = [];
  const up = createLiveUpgrade({ hub: spyHub(gone), timers: fakeIntervals(), log: () => {} });
  const stub = stubSocket();
  up.adopt(stub, { client: null });
  stub.bufferedAmount = MAX_BUFFERED_BYTES;
  stub.send('a');
  assert.deepEqual(stub.closes, [], 'exactly MAX_BUFFERED_BYTES unsent is allowed');
  stub.bufferedAmount += 1;
  stub.send('b');
  stub.send('c');
  assert.deepEqual(stub.closes, [[4508, 'SLOW_CONSUMER']], 'closed once');
  assert.deepEqual(gone, [1006]);
  up.closeAll();
});

test('the server pings every PING_INTERVAL_MS; a peer that misses a pong is dropped', async (t) => {
  const intervals = fakeIntervals();
  const { connect } = await setup(t, { liveUpgrade: { timers: intervals } });
  const c = connect({ wsOptions: { autoPong: false } });
  await c.json('hello');
  assert.equal(intervals.intervalMs, PING_INTERVAL_MS);
  intervals.tick(); // pings
  intervals.tick(); // no pong came back
  assert.equal(await c.closed, 1006);
});

test('client pings are answered and a compression offer is declined', async (t) => {
  const { connect } = await setup(t);
  const c = connect({ wsOptions: { perMessageDeflate: true } });
  await c.json('hello');
  assert.equal(c.ws.extensions, '', 'no extension was negotiated');
  const ponged = new Promise((resolve) => c.ws.once('pong', resolve));
  c.ws.ping();
  await ponged;
});

test('closeAll closes every device 1001 and terminates a peer that never finishes closing after CLOSE_GRACE_MS', () => {
  const timers = fakeIntervals();
  let hubClosed = 0;
  const up = createLiveUpgrade({ hub: { attach() {}, closeAll() { hubClosed++; } }, timers, log: () => {} });
  const stuck = stubSocket();
  const polite = stubSocket({ closesOnClose: true });
  up.adopt(stuck, {});
  up.adopt(polite, {});
  up.closeAll();
  assert.equal(hubClosed, 1, 'the hub ends its session first');
  assert.deepEqual(stuck.closes, [[1001, 'going away']]);
  assert.deepEqual(polite.closes, [[1001, 'going away']]);
  assert.deepEqual(timers.timeouts.map((h) => h.ms), [CLOSE_GRACE_MS]);
  assert.equal(stuck.terminated, 0, 'not before the grace period');
  timers.fireTimeouts();
  assert.deepEqual([stuck.terminated, polite.terminated], [1, 0]);
});
