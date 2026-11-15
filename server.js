// code-live backend entry: builds the collaborators and serves the API and the
// built frontend (frontend/dist). Feature logic lives in src/.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { migrateLegacyStore } from './src/migrateLegacyStore.js';
import { createKeyStore } from './src/keyStore.js';
import { createPrefsStore } from './src/prefsStore.js';
import { createStateStore } from './src/stateStore.js';
import { createGemini } from './src/gemini.js';
import { createCcApi } from './src/ccApi.js';
import { createCcLink } from './src/ccLink.js';
import { createHostMcp } from './src/hostMcp.js';
import { createAnnouncer } from './src/announcer.js';
import { createConductorService } from './src/conductor.js';
import { createSseHub } from './src/sse.js';
import { callTool } from './src/tools.js';
import { createVoiceBridge } from './src/voiceBridge.js';
import { createVoiceUpgrade } from './src/voiceUpgrade.js';
import { securityHeaders, sendJson, sendText, readJsonBody, loadStaticFiles, sendStatic } from './src/http.js';
import { ROUTES } from './src/routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'frontend', 'dist');
const NOT_BUILT = 'UI not built — run npm install';

const STATUS_BY_CODE = {
  INVALID_KEY: 400, INVALID_ARGS: 400, UNKNOWN_MODEL: 400, UNKNOWN_VOICE: 400, INVALID_PROMPT: 400, NO_API_KEY: 409,
  GEMINI_ERROR: 502, HOST_UNAVAILABLE: 502, HOST_HTTP_ERROR: 502, STORE_CORRUPT: 500,
};

// `opts` injects test seams: fetch, clock, link timings, the dist directory and the voice endpoint bridge/upgrade options.
export async function buildDeps(config, opts = {}) {
  const keyStore = createKeyStore({ dir: config.dataDir });
  const prefs = createPrefsStore({ dir: config.dataDir });
  const state = createStateStore({ dir: config.dataDir });
  await state.load();
  const headers = securityHeaders(config.geminiWsUrl);
  const sse = createSseHub({ headers, ...(opts.sse ?? {}) });
  // `voice` is created below, after the collaborators it needs; conductor updates reach it through here.
  let voice;
  const publish = (event, data) => {
    sse.publish(event, data);
    if (event === 'announce') voice.announce(data);
  };
  const api = createCcApi({ baseUrl: config.conductorUrl, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
  const link = createCcLink({ url: config.hostWsUrl, ...(opts.link ?? {}) });
  const hostMcp = createHostMcp({ baseUrl: config.conductorUrl, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
  const announcer = createAnnouncer({ api, link, state, publish });
  const service = createConductorService({ api, link, announcer, hostMcp });
  const gemini = createGemini({ base: config.geminiBase, wsUrl: config.geminiWsUrl, keyStore, prefsStore: prefs, ...(opts.now ? { now: opts.now } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
  voice = createVoiceBridge({
    mintToken: (modelId, resumeHandle) => gemini.mintToken({ modelId, resumeHandle }),
    callTool: (name, args) => callTool(name, args, service),
    ...(opts.voice ?? {}),
  });
  const voiceUpgrade = createVoiceUpgrade({ bridge: voice, ...(opts.voiceUpgrade ?? {}) });
  link.on('open', () => publish('host', { connected: true }));
  link.on('close', () => publish('host', { connected: false }));
  const distDir = opts.distDir ?? DIST_DIR;
  const { files: staticFiles, built: uiBuilt } = await loadStaticFiles(distDir);
  return { config, headers, keyStore, prefs, state, sse, api, hostMcp, link, announcer, service, gemini, voice, voiceUpgrade, distDir, staticFiles, uiBuilt };
}

export function createServer(deps) {
  const { headers } = deps;
  const table = new Map(ROUTES.map((r) => [`${r.method} ${r.path}`, r]));
  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      // e.g. `//`, which URL parses as a host-less authority.
      return sendJson(res, 400, { error: 'malformed request target', code: 'BAD_REQUEST' }, headers);
    }
    try {
      const route = table.get(`${req.method} ${pathname}`);
      if (route) {
        const body = route.json ? await readJsonBody(req) : undefined;
        if (route.json && (body === null || typeof body !== 'object' || Array.isArray(body))) {
          return sendJson(res, 400, { error: 'request body must be a JSON object', code: 'INVALID_JSON' }, headers);
        }
        const out = await route.handler({ req, res, body, deps });
        if (out) sendJson(res, out.status ?? 200, out.body, headers);
        return;
      }
      const read = req.method === 'GET' || req.method === 'HEAD';
      const entry = read ? deps.staticFiles.get(pathname) : undefined;
      if (entry) return await sendStatic(res, entry, headers);
      // No SPA fallback: anything else, the host's /pluginBridge.js and /pluginTheme.css included, is a 404.
      if (read && !deps.uiBuilt && (pathname === '/' || pathname === '/index.html')) return sendText(res, 503, NOT_BUILT, headers);
      sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' }, headers);
    } catch (e) {
      const status = e.status ?? STATUS_BY_CODE[e.code];
      if (!status) console.error('code-live: request failed:', req.method, pathname, e);
      if (res.headersSent) { res.end(); return; }
      sendJson(res, status ?? 500, status ? { error: e.message, code: e.code } : { error: 'internal error', code: 'INTERNAL_ERROR' }, headers);
    }
  });
  server.on('upgrade', (req, socket, head) => deps.voiceUpgrade.handle(req, socket, head));
  return server;
}

// listen with retry-on-EADDRINUSE: a just-restarted backend may find the old
// listening socket lingering for a moment.
function listenWithRetry(server, port, host, { tries = 40, delayMs = 100 } = {}) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const onErr = (e) => {
        server.off('listening', onOk);
        if (e.code === 'EADDRINUSE' && left > 0) setTimeout(() => attempt(left - 1), delayMs);
        else reject(e);
      };
      const onOk = () => { server.off('error', onErr); resolve(); };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(port, host);
    };
    attempt(tries);
  });
}

export async function start(env = process.env) {
  const config = loadConfig(env);
  // Before buildDeps: nothing may create or open the data dir until a legacy store has moved in.
  await migrateLegacyStore({ env, dataDir: config.dataDir });
  const deps = await buildDeps(config);
  // The API and healthPath stay up without a built UI; the page answers 503 until it is built.
  if (!deps.uiBuilt) console.error(`code-live: UI not built: ${path.join(deps.distDir, 'index.html')} is missing — run npm install`);
  const server = createServer(deps);
  deps.link.start();
  deps.announcer.reconcileLogged();
  await listenWithRetry(server, config.port, config.host);
  console.log(`code-live listening on http://${config.host}:${server.address().port}`);
  process.once('SIGTERM', () => {
    deps.link.stop();
    deps.sse.closeAll();
    deps.voiceUpgrade.closeAll();
    server.close(() => process.exit(0));
  });
  return { server, deps };
}

// Direct-run guard: only auto-start when invoked as `node server.js`.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((e) => { console.error(e.message ?? e); process.exit(1); });
}
