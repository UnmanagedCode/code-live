// The voice session. The backend holds the Gemini Live session (the page's own
// client, createLiveSession, run server-side); the voice client is a thin audio pipe
// over one WebSocket. At most one session exists per process:
//   none -> attached (socket + Live session) <-> detached (no socket, no Gemini
//   connection, resume handle and announcement queue kept) -> none.
// A resume token is random, valid until the next `ready` is sent, and never logged.
import { randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';
import { createLiveSession } from '../frontend/src/lib/liveSession.js';
import { formatAnnouncement } from '../frontend/src/lib/announcements.js';
import { audioFrameToBase64, CLOSE, INPUT_RATE, OUTPUT_RATE, TEXT_FRAME_REASON } from './voiceProtocol.js';

export const RESUME_GRACE_MS = 120000;
// Inbound client audio is held to real time (PCM16 mono at 16 kHz) plus a burst; the excess is dropped.
export const AUDIO_BYTES_PER_SEC = 32000;
export const AUDIO_BURST_BYTES = 64000;
// Bytes the Gemini socket may hold unsent before the client is detached (resumable).
export const MAX_UPSTREAM_BUFFERED_BYTES = 1024 * 1024;
// Connection attempts (every completed upgrade, fresh or resume, whether or not it mints a Gemini token) allowed per sliding window.
export const MAX_CONNECTS = 10;
export const CONNECT_WINDOW_MS = 60000;
export const MAX_QUEUED_ANNOUNCEMENTS = 10;
// Spoken after a reconnect when older updates were dropped. It must not start with the
// conductor-update prefix (it is not a conductor), and asks only for reads.
export const DROPPED_MARKER = (n) => `code-live notice: ${n} earlier conductor update(s) were dropped while the voice client was disconnected. Tell the user, and offer to read their conductors' newest messages.`;

const MINT_CODES = new Set(['NO_API_KEY', 'GEMINI_ERROR', 'UNKNOWN_MODEL']);
const defaultTimers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t) };
const defaultNow = () => performance.now();
const defaultLog = (line) => console.log(`code-live: ${line}`);

export function createVoiceBridge({ mintToken, callTool, WebSocketImpl, timers = defaultTimers, randomBytes = nodeRandomBytes, log = defaultLog, resumeGraceMs = RESUME_GRACE_MS, maxQueued = MAX_QUEUED_ANNOUNCEMENTS, maxUpstreamBuffered = MAX_UPSTREAM_BUFFERED_BYTES, now = defaultNow }) {
  const connects = []; // times of recent connection attempts (finite readings only)
  let lastFinite = 0;
  // The clock, except that a non-finite reading is replaced by the last finite one, so the attempt list is never poisoned.
  const finiteNow = () => { const t = now(); if (Number.isFinite(t)) lastFinite = t; return lastFinite; };
  let sess = null; // { token, model, client, handle, queue, dropped, grace, att, live, lastMintCode }

  const newToken = () => randomBytes(32).toString('base64url');
  const tokensEqual = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const sendJson = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  const sendBinary = (ws, buf) => { if (ws.readyState === 1) ws.send(buf, { binary: true }); };

  function clearGrace(s) {
    if (s.grace) timers.clearTimeout(s.grace);
    s.grace = null;
  }

  // Log lines name the client when it sent a label (the label passed CLIENT_LABEL_RE).
  const tag = (s) => (s.client ? ` (client ${s.client})` : '');

  const noteDrops = (s, att) => { if (att?.audioDropped) log(`voice: dropped ${att.audioDropped} audio frame(s) over the real-time rate${tag(s)}`); };

  // 0 when the attempt is allowed (and counted); else the ms until the oldest counted attempt leaves the window.
  function connectDelay() {
    const t = finiteNow();
    while (connects.length > 0 && t - connects[0] >= CONNECT_WINDOW_MS) connects.shift();
    if (connects.length >= MAX_CONNECTS) return Math.ceil(connects[0] + CONNECT_WINDOW_MS - t);
    connects.push(t);
    return 0;
  }

  // Detaches the Live session, keeping its latest resume handle on `s`.
  function releaseLive(s) {
    if (!s.live) return;
    s.handle = s.live.resumeHandle ?? s.handle;
    const live = s.live;
    s.live = null;
    live.disconnect();
  }

  // Ends the session for good; an attached socket is closed with `closeCode`.
  function end(s, closeCode, reason) {
    if (sess === s) sess = null;
    clearGrace(s);
    const att = s.att;
    s.att = null;
    noteDrops(s, att);
    if (att && !att.dead) {
      att.dead = true;
      att.ws.close(closeCode, reason);
    }
    releaseLive(s);
    s.queue = [];
    log(`voice: session ended${tag(s)}`);
  }

  function detach(s, code) {
    log(`voice: socket lost (code ${code})${tag(s)}`);
    noteDrops(s, s.att);
    s.att = null;
    releaseLive(s);
    s.grace = timers.setTimeout(() => {
      s.grace = null;
      if (sess === s) end(s, CLOSE.GOING_AWAY, 'expired');
    }, resumeGraceMs);
    s.grace.unref?.();
  }

  function enqueue(s, text) {
    s.queue.push(text);
    if (s.queue.length > maxQueued) { s.queue.shift(); s.dropped++; }
  }

  // Speaks what piled up while the client was away: the drop note first, then the updates in order.
  function flush(s) {
    const live = s.live;
    if (!live || live.state !== 'live') return;
    if (s.dropped > 0) { live.sendText(DROPPED_MARKER(s.dropped)); s.dropped = 0; }
    for (const text of s.queue.splice(0)) live.sendText(text);
  }

  // Error frame, then the close; the session is gone.
  function fail(s, att, detail) {
    if (att.dead) return;
    const code = MINT_CODES.has(s.lastMintCode) ? s.lastMintCode : 'SESSION_LOST';
    sendJson(att.ws, { type: 'error', code, message: detail ?? 'The Gemini session failed.' });
    end(s, code === 'UNKNOWN_MODEL' ? CLOSE.BAD_REQUEST : CLOSE.SESSION_FAILED, code);
  }

  function onLiveEvent(s, att, live, ev) {
    if (att.dead || s.live !== live) return;
    const { ws } = att;
    switch (ev.type) {
      case 'audio':
        if (!att.speaking) { att.speaking = true; sendJson(ws, { type: 'speaking' }); }
        sendBinary(ws, Buffer.from(ev.data, 'base64'));
        break;
      case 'input_transcript':
      case 'output_transcript':
        if (typeof ev.text === 'string' && ev.text !== '') sendJson(ws, { type: 'transcript', role: ev.type === 'input_transcript' ? 'user' : 'model', text: ev.text });
        break;
      case 'interrupted':
        att.speaking = false;
        sendJson(ws, { type: 'interrupted' });
        break;
      case 'turn_complete':
        if (ev.interactionStatus === 'IN_PROGRESS') break;
        att.speaking = false;
        sendJson(ws, { type: 'turn_complete' });
        break;
      case 'tool_call':
        sendJson(ws, { type: 'tool', phase: 'start', id: ev.id, name: ev.name });
        break;
      case 'tool_result':
        sendJson(ws, { type: 'tool', phase: 'end', id: ev.id, name: ev.name, ok: ev.result?.ok === true, ...(ev.result?.ok !== true && ev.result?.code ? { code: ev.result.code } : {}) });
        break;
      case 'tool_cancelled':
        sendJson(ws, { type: 'tool', phase: 'cancelled', ids: ev.ids });
        break;
      case 'state':
        if (!att.ready) { // the connect flow reports the outcome
          if (ev.state === 'error') att.lastDetail = ev.detail;
          break;
        }
        if (ev.state === 'reconnecting' || ev.state === 'live') {
          sendJson(ws, { type: 'state', state: ev.state });
          if (ev.state === 'live') flush(s);
        } else if (ev.state === 'error') {
          fail(s, att, ev.detail);
        }
        break;
      default:
        break;
    }
  }

  function openLive(s, att) {
    const api = {
      mintToken: async (model, handle) => {
        try {
          const tok = await mintToken(model, handle);
          s.lastMintCode = null;
          return tok;
        } catch (e) {
          s.lastMintCode = e?.code ?? null;
          throw e;
        }
      },
      callTool,
    };
    const live = createLiveSession({ api, WebSocketImpl, onEvent: (ev) => onLiveEvent(s, att, live, ev) });
    s.live = live;
    return live;
  }

  // Connects Gemini (resuming `handle` when there is one; a refused handle falls back to a
  // fresh conversation once), then sends `ready` and the queued updates.
  async function start(s, att, handle) {
    let resumed = handle != null;
    let live = openLive(s, att);
    await live.connect(s.model, handle);
    if (att.dead) return;
    if (live.state !== 'live' && handle != null) {
      resumed = false;
      s.handle = null;
      live = openLive(s, att);
      await live.connect(s.model, null);
      if (att.dead) return;
    }
    if (live.state !== 'live') { fail(s, att, att.lastDetail); return; }
    s.token = newToken();
    att.ready = true;
    log(`voice: session ${resumed ? 'resumed' : 'started'}${tag(s)}`);
    sendJson(att.ws, { type: 'ready', resumeToken: s.token, model: s.model, resumed, inputRate: INPUT_RATE, outputRate: OUTPUT_RATE });
    flush(s);
  }

  return {
    // `request` is parseVoiceRequest's {model, resumeToken, client}.
    attach(ws, { model, resumeToken, client }) {
      const retryAfterMs = connectDelay();
      if (retryAfterMs > 0) { // before anything else: the session and its token stay as they were
        log(`voice: refused a connection (rate limit)${client ? ` (client ${client})` : ''}`);
        ws.on('error', () => {});
        sendJson(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many connection attempts; wait and retry.', retryAfterMs });
        ws.close(CLOSE.RATE_LIMITED, 'RATE_LIMITED');
        return;
      }
      const resume = sess !== null && resumeToken !== null && tokensEqual(sess.token, resumeToken);
      let s;
      if (resume) {
        s = sess;
        clearGrace(s);
        if (s.att) { // a half-open old socket
          s.att.dead = true;
          s.att.ws.close(CLOSE.SUPERSEDED, 'SUPERSEDED');
          s.att = null;
        }
        releaseLive(s);
        s.client = client;
      } else {
        if (sess) end(sess, CLOSE.SUPERSEDED, 'SUPERSEDED');
        s = sess = { token: newToken(), model, client, handle: null, queue: [], dropped: 0, grace: null, att: null, live: null, lastMintCode: null };
      }
      const att = { ws, ready: false, dead: false, speaking: false, lastDetail: undefined, tokens: AUDIO_BURST_BYTES, refilled: now(), audioDropped: 0 };
      s.att = att;

      ws.on('message', (data, isBinary) => {
        if (att.dead) return;
        const b64 = isBinary ? audioFrameToBase64(data) : null;
        if (b64 === null) { end(s, isBinary ? CLOSE.INVALID_PAYLOAD : CLOSE.UNSUPPORTED_DATA, isBinary ? 'bad audio frame' : TEXT_FRAME_REASON); return; }
        if (!att.ready || !s.live) return;
        const t = now();
        // A backwards or non-finite clock reading (or baseline) adds nothing, so a bad clock cannot lift the bound.
        const elapsed = Number.isFinite(t) && Number.isFinite(att.refilled) ? Math.max(0, t - att.refilled) : 0;
        att.tokens = Math.min(AUDIO_BURST_BYTES, att.tokens + (elapsed * AUDIO_BYTES_PER_SEC) / 1000);
        if (Number.isFinite(t)) att.refilled = t;
        if (data.length > att.tokens) { // audio is droppable
          if (att.audioDropped++ === 0) log(`voice: audio over the real-time rate is being dropped${tag(s)}`);
          return;
        }
        att.tokens -= data.length;
        s.live.sendAudio(b64);
        if (s.live.bufferedAmount > maxUpstreamBuffered) {
          log(`voice: Gemini is not keeping up with the audio${tag(s)}`);
          att.dead = true;
          ws.close(CLOSE.UPSTREAM_STALLED, 'UPSTREAM_STALLED');
          detach(s, CLOSE.UPSTREAM_STALLED);
        }
      });
      ws.on('error', (e) => {
        // `ws` closes 1009 itself for an oversized frame; every other error is followed by a close.
        if (e?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' && !att.dead) end(s, CLOSE.TOO_BIG, 'frame too big');
      });
      ws.on('close', (code) => {
        if (att.dead) return;
        att.dead = true;
        if (code === CLOSE.NORMAL) end(s, CLOSE.NORMAL);
        else detach(s, code);
      });

      start(s, att, resume ? s.handle : null).catch((e) => {
        log(`voice: internal error (${e?.code ?? 'no code'})${tag(s)}`);
        if (att.dead) return;
        sendJson(ws, { type: 'error', code: 'INTERNAL_ERROR', message: 'internal error' });
        end(s, CLOSE.INTERNAL, 'internal error');
      });
    },

    // One conductor update, as text for the Gemini session: spoken now when live, else queued.
    announce(a) {
      const s = sess;
      if (!s) return;
      const text = formatAnnouncement(a);
      if (s.att?.ready && s.live?.state === 'live') s.live.sendText(text);
      else enqueue(s, text);
    },

    closeAll() {
      if (sess) end(sess, CLOSE.GOING_AWAY, 'going away');
    },
  };
}
