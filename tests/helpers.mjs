// Shared test harness: a real code-live server wired to fake Gemini/host
// servers and a fresh temp root holding the data dir (dataDirIn(root)).
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { callTool as dispatchTool } from '../src/tools.js';
import { buildDeps, createServer } from '../server.js';

// Models whose real-API smoke tests check connect and spoken replies only (no tool round-trip).
export const CONNECT_ONLY = new Set(['gemini-3.8-live-extended-thinking']);

export const SENTINEL_KEY = 'fake-gemini-key-SENTINEL-0123456789abcdef';

// The data dir an app under `root` uses; nested so the first write creates it.
export const dataDirIn = (root) => path.join(root, 'data', 'code-live');

export async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'code-live-test-'));
}

// Polls `fn` until it returns a truthy value (short, bounded waits only).
export async function waitFor(fn, { timeoutMs = 2000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Starts the app. `startLink` connects to the fake host's /ws and waits for
// the first open; `root` reuses an existing root (restart tests);
// `distDir` serves another UI build than frontend/dist; `fetchImpl` replaces the
// backend's outbound fetch (under a test DOM, the global fetch is the DOM's);
// `live` / `liveUpgrade` override the live hub's and its transport's options.
export async function startApp({ gemini, host, root: givenRoot, now, distDir, fetchImpl, link = {}, startLink = true, reconcileOnStart = true, live, liveUpgrade } = {}) {
  const root = givenRoot ?? await tempDir();
  const config = loadConfig({
    CONDUCTOR_PLUGIN_DATA_DIR: dataDirIn(root),
    CONDUCTOR_URL: host ? host.url : 'http://127.0.0.1:9',
    CODE_LIVE_GEMINI_BASE: gemini ? gemini.base : 'http://127.0.0.1:9',
  });
  const deps = await buildDeps(config, { now, distDir, fetchImpl, live, liveUpgrade, link: { baseDelayMs: 5, maxDelayMs: 40, ackTimeoutMs: 300, ...link } });
  const server = createServer(deps);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  if (startLink) {
    const opened = new Promise((r) => deps.link.once('open', r));
    deps.link.start();
    if (host) await opened;
  }
  if (reconcileOnStart) await deps.announcer.reconcile();
  return {
    url,
    deps,
    config,
    root,
    async stop({ keepRoot = false } = {}) {
      deps.link.stop();
      deps.sse.closeAll();
      deps.liveUpgrade.closeAll();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      if (!keepRoot) await fs.rm(root, { recursive: true, force: true });
    },
  };
}

export async function req(url, { method = 'GET', body, headers = {}, raw } = {}) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined && raw === undefined ? { 'content-type': 'application/json', ...headers } : headers,
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, text, json };
}

// A minimal fetch over node:http (method, headers, string body, signal) for page
// code running under a test DOM, whose own fetch and AbortSignal are not Node's.
// An abort rejects with the signal's reason, like a real fetch.
export function nodeFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const done = () => signal?.removeEventListener('abort', onAbort);
    const r = http.request(new URL(String(url)), { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (e) => { done(); reject(e); });
      res.on('end', () => {
        done();
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, statusText: res.statusMessage, text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    function onAbort() { r.destroy(); reject(signal.reason); }
    signal?.addEventListener('abort', onAbort, { once: true });
    r.on('error', (e) => { done(); if (!signal?.aborted) reject(e); });
    if (body !== undefined) r.write(body);
    r.end();
  });
}

// A fake UI build: the shapes Vite writes (index.html, hashed assets/, files
// copied from frontend/public/) plus names the server must never serve.
export async function fixtureDist() {
  const dir = await tempDir();
  const files = {
    'index.html': '<!doctype html><title>fixture</title>',
    'theme-init.js': '/* theme */',
    'mic-worklet.js': '/* worklet */',
    'assets/index-Ab_1-z.js': '/* bundle */',
    'assets/index-Cd2.css': '/* styles */',
    'assets/index-Ab_1-z.js.map': '{}',
    'assets/nested/deep.js': '/* nested */',
    'notes.txt': 'text',
    'a.b.js': '/* two dots */',
    '.hidden.js': '/* dotfile */',
    'sub/x.js': '/* subdir */',
  };
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return dir;
}

// Runs a tool as the live hub does, in process; the result goes through JSON as it does on its way to Gemini.
export const callTool = async (app, name, args) => JSON.parse(JSON.stringify(await dispatchTool(name, args, app.deps.service)));

// A device on the live endpoint: a `ws` client that records every frame it receives
// (`{binary:true, data:Buffer}` or `{binary:false, data:<parsed JSON>}`).
// `next(pred)` resolves with the first unconsumed frame matching `pred`.
// `wsOptions` passes options to the `ws` client (e.g. autoPong, perMessageDeflate).
export function liveClient(app, { origin, client, query, headers = {}, path = '/api/live', wsOptions = {} } = {}) {
  const q = query ?? (client !== undefined ? `?client=${client}` : '');
  const ws = new WebSocket(app.url.replace('http', 'ws') + path + q, { headers: { ...headers, ...(origin !== undefined ? { origin } : {}) }, perMessageDeflate: false, ...wsOptions });
  const frames = [];
  ws.on('error', () => {});
  ws.on('message', (data, binary) => {
    frames.push(binary ? { binary: true, data: Buffer.from(data) } : { binary: false, data: JSON.parse(data.toString('utf8')) });
  });
  const closeInfo = { reason: null };
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => { closeInfo.reason = reason.toString('utf8'); resolve(code); }));
  const refused = new Promise((resolve) => ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); }));
  const opened = new Promise((resolve) => ws.on('open', resolve));
  const find = (pred) => frames.find((f) => !f._used && pred(f));
  return {
    ws,
    frames,
    closed,
    closeInfo,
    refused,
    opened,
    send(obj) { ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); },
    sendAudio(buf) { ws.send(buf, { binary: true }); },
    async next(pred, what = 'a frame') {
      const f = await waitFor(() => find(pred), { what });
      Object.defineProperty(f, '_used', { value: true, enumerable: false, writable: true });
      return f;
    },
    // The next unconsumed JSON frame of `type` (and matching `pred`).
    async json(type, pred = () => true) {
      return (await this.next((f) => !f.binary && f.data.type === type && pred(f.data), `a ${type} frame`)).data;
    },
    // The latest `state` frame received so far.
    lastState() { return frames.filter((f) => !f.binary && f.data.type === 'state').at(-1)?.data; },
    types: () => frames.map((f) => (f.binary ? 'binary' : f.data.type)),
  };
}

// Minimal SSE client over node:http, parsing `id`/`event`/`data` frames.
export function sseClient(url, { lastEventId } = {}) {
  const events = [];
  const waiters = [];
  let request;
  let raw = '';
  const ready = new Promise((resolve, reject) => {
    request = http.get(url, { headers: lastEventId !== undefined ? { 'last-event-id': String(lastEventId) } : {} }, (res) => {
      resolve(res);
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = { id: undefined, event: 'message', data: '' };
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            const [k, ...rest] = line.split(': ');
            const v = rest.join(': ');
            if (k === 'id') ev.id = v;
            else if (k === 'event') ev.event = v;
            else if (k === 'data') ev.data = JSON.parse(v);
          }
          events.push(ev);
          for (let w = waiters.length - 1; w >= 0; w--) {
            if (waiters[w].match(ev)) { waiters[w].resolve(ev); waiters.splice(w, 1); }
          }
        }
      });
    });
    request.on('error', reject);
  });
  return {
    events,
    ready,
    raw: () => raw,
    next(event, pred = () => true, { timeoutMs = 2000 } = {}) {
      const match = (ev) => ev.event === event && pred(ev.data);
      const seen = events.find((ev) => match(ev) && !ev._used);
      if (seen) { seen._used = true; return Promise.resolve(seen); }
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no SSE ${event} within ${timeoutMs}ms`)), timeoutMs);
        waiters.push({ match, resolve: (ev) => { clearTimeout(t); ev._used = true; resolve(ev); } });
      });
    },
    close() { request.destroy(); },
  };
}

export const CONDUCTOR_A = { id: 'cond-a', project: '.conduct', sessionId: 's-a', status: 'idle', displayStatus: 'idle', activeAgentTasks: 0, awaitingWake: false, liveTurnEnds: 0, title: 'Alpha plan', firstPrompt: 'plan alpha', lastResponseAt: 1, createdAt: 1 };
export const CONDUCTOR_B = { id: 'cond-b', project: '.conduct', sessionId: 's-b', status: 'turn', liveTurnEnds: 0, title: '', firstPrompt: 'Build the beta release pipeline and report back on everything that happened', lastResponseAt: 2, createdAt: 2 };
export const WORKER = { id: 'worker-1', project: 'code-live', sessionId: 's-w', status: 'idle', title: 'Alpha plan', firstPrompt: 'do work', lastResponseAt: 3, createdAt: 3 };
