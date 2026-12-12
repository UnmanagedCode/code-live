// The live hub: the backend's one Gemini Live session, mirrored to every
// connected device. Each upgraded socket is a device; at most one device, the
// controller, sends mic audio, receives model audio and may stop the session.
// Control moves only by a takeover that names the session and the controller
// epoch it was confirmed against (compare-and-set). Everything runs on one
// thread, so each frame handler is one atomic transition.
//
//   none ──start──▶ starting ──Gemini live──▶ live ⇄ reconnecting
//   (a Gemini socket closed while idle leaves the phase `live`: the next wake event reconnects it)
//   any phase: takeover (CAS) → new controller, epoch+1
//              controller socket lost → controller none, epoch+1, grace timer
//              grace fires / stop / Gemini failure / closeAll → ended
//
// Never logged: frame content, transcripts, summaries, tool arguments or results, the key, tokens, raw resume handles.
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { createLiveSession } from './liveSession.js';
import { formatAnnouncement, DROPPED_MARKER, SESSION_START_NOTICE } from './announceText.js';
import { createSessionLog } from './sessionLog.js';
import { renderRecord, tailOf, neutralizeCarried, SUMMARY_INSTRUCTION, MAX_CARRIED_CONTEXT_CHARS, MAX_SUMMARY_INPUT_CHARS } from './carryContext.js';
import { getModel } from './models.js';
import { audioFrameToBase64, parseClientFrame, CLOSE, INPUT_RATE, OUTPUT_RATE } from './liveProtocol.js';

// How long a session with no controller (its controlling device's socket closed) stays up for a takeover.
export const CONTROLLER_GRACE_MS = 90_000;
// Controller audio is held to real time (PCM16 mono at 16 kHz) plus a burst; the excess is dropped.
export const AUDIO_BYTES_PER_SEC = 32000;
export const AUDIO_BURST_BYTES = 64000;
// Bytes the Gemini socket may hold unsent before the controller is dropped (4509; the grace period applies).
export const MAX_UPSTREAM_BUFFERED_BYTES = 1024 * 1024;
// Conductor updates kept while no device controls the session or it is not live; older ones are dropped and counted.
export const MAX_QUEUED_ANNOUNCEMENTS = 10;
export const MAX_DEVICES = 32;
// Session starts allowed per sliding window.
export const MAX_STARTS = 10;
export const START_WINDOW_MS = 60000;

// What neutralizeCarried adds to a line (`> `).
const NEUTRALIZE_PREFIX_CHARS = 2;
// Mint error codes passed on in `ended`.
const MINT_CODES = new Set(['NO_API_KEY', 'GEMINI_ERROR']);
const defaultTimers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t) };
const defaultLog = (line) => console.log(`code-live: ${new Date().toISOString()} ${line}`);

// What every device gets when a fresh Gemini session replaced one that could not be resumed, by what it carries:
// the status line text, and the `memory` value clients key on.
export const FRESH_SESSION_NOTE = {
  summary: {
    text: "Gemini's previous session had expired, so a new one was opened. Its memory was restored from a summary of the conversation; details may be missing.",
    memory: 'restored',
  },
  tail: {
    text: "Gemini's previous session had expired, so a new one was opened. Its memory was restored from the most recent part of the conversation.",
    memory: 'restored',
  },
  none: {
    text: "Gemini's previous session had expired, so a new one was opened. It starts with no memory of this session.",
    memory: 'reset',
  },
};

export function createLiveHub({
  mintToken,
  summarize,
  callTool,
  WebSocketImpl,
  timers = defaultTimers,
  now = () => Date.now(),
  randomBytes = nodeRandomBytes,
  log = defaultLog,
  graceMs = CONTROLLER_GRACE_MS,
  maxQueued = MAX_QUEUED_ANNOUNCEMENTS,
  maxUpstreamBuffered = MAX_UPSTREAM_BUFFERED_BYTES,
  maxDevices = MAX_DEVICES,
}) {
  const devices = new Set();
  const starts = []; // times of recent starts (finite readings only)
  let lastFinite = 0;
  // The clock, except that a non-finite reading is replaced by the last finite one.
  const finiteNow = () => { const t = now(); if (Number.isFinite(t)) lastFinite = t; return lastFinite; };
  let session = null;

  const tag = (d) => (d.client ? ` (client ${d.client})` : '');
  const sendJson = (d, obj) => { if (d.ws.readyState === 1) d.ws.send(JSON.stringify(obj)); };
  const sendBinary = (d, buf) => { if (d.ws.readyState === 1) d.ws.send(buf, { binary: true }); };
  const broadcast = (obj) => { const text = JSON.stringify(obj); for (const d of [...devices]) if (d.ws.readyState === 1) d.ws.send(text); };
  const sendError = (d, code, message, extra = {}) => sendJson(d, { type: 'error', code, message, ...extra });

  function sessionView(s) {
    return {
      id: s.id,
      model: s.model,
      phase: s.phase,
      hasController: s.controller !== null,
      epoch: s.epoch,
      micPaused: s.micPaused,
      startedAt: s.startedAt,
      graceRemainingMs: s.grace ? Math.max(0, Math.ceil(s.graceEndsAt - finiteNow())) : null,
    };
  }

  function sendState(d) {
    sendJson(d, { type: 'state', role: session && session.controller === d ? 'controller' : 'viewer', session: session ? sessionView(session) : null });
  }

  function broadcastState() { for (const d of [...devices]) sendState(d); }

  // A hub status line: kept in the session log and sent to every device.
  function note(s, kind, text, memory) {
    const entry = memory === undefined ? { kind, text } : { kind, text, memory };
    s.log.append(entry);
    broadcast({ type: 'log', entry });
  }

  // 0 when a start is allowed (and counted); else the ms until the oldest counted start leaves the window.
  function startDelay() {
    const t = finiteNow();
    while (starts.length > 0 && t - starts[0] >= START_WINDOW_MS) starts.shift();
    if (starts.length >= MAX_STARTS) return Math.max(1, Math.ceil(starts[0] + START_WINDOW_MS - t));
    starts.push(t);
    return 0;
  }

  function resetBucket(d) {
    d.tokens = AUDIO_BURST_BYTES;
    d.refilled = now();
  }

  function clearGrace(s) {
    if (s.grace) timers.clearTimeout(s.grace);
    s.grace = null;
    s.graceEndsAt = null;
  }

  // Speaks what piled up: the drop note first, then the updates in order. Only with a controller, while live.
  function flush(s) {
    if (!s.controller || s.phase !== 'live') return;
    // Dormant: Gemini's socket closed while idle. There is something to speak, so wake it; the queue is spoken once it is live.
    if (s.live?.state === 'dormant') { if (s.dropped > 0 || s.queue.length > 0) s.live.wake('takeover'); return; }
    if (s.live?.state !== 'live') return;
    if (s.dropped > 0) { s.live.sendText(DROPPED_MARKER(s.dropped)); s.dropped = 0; }
    for (const text of s.queue.splice(0)) s.live.sendText(text);
  }

  function end(s, reason, { code, detail } = {}) {
    if (session !== s) return;
    session = null;
    clearGrace(s);
    s.queue = [];
    const live = s.live;
    s.live = null;
    live?.disconnect();
    log(`live: session ended (${reason})`);
    broadcast({ type: 'ended', sessionId: s.id, reason, ...(code ? { code } : {}), ...(detail ? { detail: String(detail) } : {}) });
    broadcastState();
  }

  // The controller's socket is gone, whatever the code: the session waits graceMs for a takeover.
  function controllerLost(s, d, code) {
    if (s.controller !== d) return;
    s.controller = null;
    s.epoch++;
    s.speaking = false;
    clearGrace(s);
    s.graceEndsAt = finiteNow() + graceMs;
    s.grace = timers.setTimeout(() => {
      s.grace = null;
      if (session === s && s.controller === null) end(s, 'grace_expired');
    }, graceMs);
    s.grace.unref?.();
    log(`live: controller lost (code ${code})${tag(d)}`);
    note(s, 'status', `The controlling device disconnected. The session ends in ${Math.round(graceMs / 1000)} s unless a device takes over.`);
    broadcastState();
  }

  // Drops a device the hub closes itself (bad audio, upstream stall); its later `close` event is then ignored.
  function drop(d, code, reason) {
    if (d.dead) return;
    d.dead = true;
    devices.delete(d);
    noteIgnored(d);
    if (session) controllerLost(session, d, code);
    d.ws.close(code, reason);
  }

  function noteIgnored(d) {
    if (d.audioIgnored > 0) log(`live: ignored ${d.audioIgnored} audio frame(s) from a device not in control${tag(d)}`);
    if (d.audioDropped > 0) log(`live: dropped ${d.audioDropped} audio frame(s) over the real-time rate${tag(d)}`);
  }

  function onLiveEvent(s, live, ev) {
    if (session !== s || s.live !== live) return;
    switch (ev.type) {
      case 'audio':
        if (!s.controller) break; // nobody to play it to
        if (!s.speaking) { s.speaking = true; sendJson(s.controller, { type: 'speaking' }); }
        sendBinary(s.controller, Buffer.from(ev.data, 'base64'));
        break;
      case 'input_transcript':
      case 'output_transcript': {
        if (typeof ev.text !== 'string' || ev.text === '') break;
        const role = ev.type === 'input_transcript' ? 'user' : 'model';
        s.log.chunk(role, ev.text);
        broadcast({ type: 'transcript', role, text: ev.text });
        break;
      }
      case 'interrupted':
        s.speaking = false;
        s.log.closeBubbles();
        broadcast({ type: 'interrupted' });
        break;
      case 'turn_complete':
        if (ev.interactionStatus === 'IN_PROGRESS') break;
        s.speaking = false;
        s.log.closeBubbles();
        broadcast({ type: 'turn_complete' });
        break;
      case 'tool_call':
        s.log.append({ kind: 'tool_call', id: ev.id, name: ev.name, args: ev.args });
        broadcast({ type: 'tool', phase: 'call', id: ev.id, name: ev.name, args: ev.args });
        break;
      case 'tool_result':
        s.log.append({ kind: 'tool_result', id: ev.id, name: ev.name, result: ev.result });
        broadcast({ type: 'tool', phase: 'result', id: ev.id, name: ev.name, result: ev.result });
        break;
      case 'tool_cancelled':
        s.log.append({ kind: 'tool_cancelled', ids: ev.ids });
        broadcast({ type: 'tool', phase: 'cancelled', ids: ev.ids });
        break;
      case 'mic':
        s.micPaused = ev.paused;
        broadcastState();
        break;
      case 'fresh_session':
        const n = FRESH_SESSION_NOTE[ev.source] ?? FRESH_SESSION_NOTE.none;
        note(s, 'status', n.text, n.memory);
        break;
      case 'state':
        if (ev.state === 'live' || ev.state === 'reconnecting') {
          s.phase = ev.state;
          s.speaking = false;
          broadcastState();
          if (ev.state === 'live') {
            // Only the session's first live is a new conversation: a resume or a fresh-session fallback is not. The flag is
            // defensive: the first live comes through a resume only when the socket closes in the same synchronous burst as
            // its setupComplete, which a real `ws` client does not do. With updates already queued, speaking them is the
            // cue: a notice sent beside them can be merged into one turn that skips them.
            if (!s.greeted) {
              s.greeted = true;
              if (s.controller && s.queue.length === 0) s.live.sendText(SESSION_START_NOTICE);
            }
            flush(s);
          }
        } else if (ev.state === 'error') {
          end(s, 'failed', { code: MINT_CODES.has(s.lastMintCode) ? s.lastMintCode : undefined, detail: ev.detail ?? 'The Gemini session failed.' });
        }
        break;
      default:
        break;
    }
  }

  function startSession(d, model) {
    const s = {
      id: randomBytes(12).toString('base64url'),
      model,
      phase: 'starting',
      controller: d,
      epoch: 1,
      micPaused: false,
      startedAt: now(),
      grace: null,
      graceEndsAt: null,
      live: null,
      log: createSessionLog(),
      queue: [],
      greeted: false,
      dropped: 0,
      speaking: false,
      lastMintCode: null,
    };
    session = s;
    resetBucket(d);
    const glog = (l) => log(`live: gemini: ${l}`);
    // What a fresh session starts from when the old one cannot be resumed: a summary of the speech and tool outline,
    // else its newest tail. Update bodies and tool-result payloads are not in the record.
    const carryContext = async () => {
      const record = renderRecord(s.log.snapshot().entries);
      if (!record) { glog('carry: nothing to carry'); return { text: null, source: 'none' }; }
      const t0 = finiteNow();
      try {
        const input = tailOf(record, MAX_SUMMARY_INPUT_CHARS);
        const summary = await summarize({ system: SUMMARY_INSTRUCTION, text: input });
        const text = neutralizeCarried(summary).slice(0, MAX_CARRIED_CONTEXT_CHARS);
        glog(`carry: summary ok in ${finiteNow() - t0} ms (${input.length} → ${text.length} chars)`);
        return { text, source: 'summary' };
      } catch (e) {
        // Every record line starts with a fixed prefix, so only a mid-line cut can expose a marker line; its "> " prefix
        // adds 2 chars, which the cut reserves so the result stays within MAX_CARRIED_CONTEXT_CHARS.
        const text = neutralizeCarried(tailOf(record, MAX_CARRIED_CONTEXT_CHARS - NEUTRALIZE_PREFIX_CHARS));
        glog(`carry: summary failed in ${finiteNow() - t0} ms (${e?.code ?? 'no code'}); using the newest ${text.length} chars`);
        return { text, source: 'tail' };
      }
    };
    const api = {
      carryContext,
      mintToken: async (m, handle, carried) => {
        try {
          const tok = await mintToken(m, handle, carried);
          s.lastMintCode = null;
          return tok;
        } catch (e) {
          s.lastMintCode = e?.code ?? null;
          throw e;
        }
      },
      callTool,
    };
    const live = createLiveSession({ api, WebSocketImpl, onEvent: (ev) => onLiveEvent(s, live, ev), log: glog, now: finiteNow });
    s.live = live;
    log(`live: session started${tag(d)}`);
    broadcastState();
    live.connect(model).catch((e) => {
      log(`live: internal error (${e?.code ?? 'no code'})`);
      end(s, 'failed', { detail: 'internal error' });
    });
  }

  const handlers = {
    start(d, { model }) {
      if (session) { sendError(d, 'SESSION_RUNNING', 'A session is already running.', { sessionId: session.id, epoch: session.epoch }); return; }
      if (!getModel(model)) { sendError(d, 'UNKNOWN_MODEL', 'Unknown model.'); return; }
      const retryAfterMs = startDelay();
      if (retryAfterMs > 0) {
        log(`live: refused a start (rate limit)${tag(d)}`);
        sendError(d, 'RATE_LIMITED', 'Too many sessions started; wait and retry.', { retryAfterMs });
        return;
      }
      startSession(d, model);
    },

    takeover(d, { sessionId, epoch, keepPause }) {
      const s = session;
      if (!s) { sendError(d, 'NO_SESSION', 'No session is running.'); return; }
      if (s.controller === d) { sendState(d); return; }
      if (s.id !== sessionId || s.epoch !== epoch) {
        sendError(d, 'STALE_TAKEOVER', 'The session changed since the takeover was confirmed.');
        sendState(d);
        return;
      }
      const had = s.controller !== null;
      s.controller = d;
      s.epoch++;
      s.speaking = false;
      clearGrace(s);
      resetBucket(d);
      log(`live: control moved${tag(d)}`);
      // Sets the controller before anything else is sent: no model audio reaches the previous one after its viewer state.
      // A confirmed takeover resumes a paused mic; a reclaim (keepPause) leaves the pause as the user set it.
      if (s.micPaused && !keepPause) s.live.resumeMic(); // broadcasts the new state through the `mic` event
      broadcastState();
      note(s, 'status', had ? 'Control moved to another device.' : 'A device took control.');
      flush(s);
    },

    stop(d) {
      if (!session || session.controller !== d) { sendError(d, 'NOT_CONTROLLER', 'Only the controlling device can do that.'); return; }
      end(session, 'stopped');
    },

    mic(d, { paused }) {
      if (!session || session.controller !== d) { sendError(d, 'NOT_CONTROLLER', 'Only the controlling device can do that.'); return; }
      if (paused) session.live.pauseMic();
      else session.live.resumeMic();
      broadcastState();
    },
  };

  function onAudio(d, data) {
    const s = session;
    if (!s || s.controller !== d) { d.audioIgnored++; return; } // a frame in flight across a takeover is normal
    const b64 = audioFrameToBase64(data);
    if (b64 === null) { drop(d, CLOSE.INVALID_PAYLOAD, 'bad audio frame'); return; }
    if (s.phase !== 'live' && s.phase !== 'reconnecting') return; // reconnecting audio is buffered by the session
    const t = now();
    // A backwards or non-finite clock reading (or baseline) adds nothing, so a bad clock cannot lift the bound.
    const elapsed = Number.isFinite(t) && Number.isFinite(d.refilled) ? Math.max(0, t - d.refilled) : 0;
    d.tokens = Math.min(AUDIO_BURST_BYTES, d.tokens + (elapsed * AUDIO_BYTES_PER_SEC) / 1000);
    if (Number.isFinite(t)) d.refilled = t;
    if (data.length > d.tokens) {
      if (d.audioDropped++ === 0) log(`live: audio over the real-time rate is being dropped${tag(d)}`);
      return;
    }
    d.tokens -= data.length;
    s.live.sendAudio(b64);
    if (s.live.bufferedAmount > maxUpstreamBuffered) {
      log(`live: Gemini is not keeping up with the audio${tag(d)}`);
      drop(d, CLOSE.UPSTREAM_STALLED, 'UPSTREAM_STALLED');
    }
  }

  return {
    // `request` is parseLiveRequest's {client}.
    attach(ws, { client = null } = {}) {
      ws.on('error', () => {}); // every error is followed by a close
      if (devices.size >= maxDevices) {
        log('live: refused a device (too many devices)');
        ws.close(CLOSE.TRY_AGAIN_LATER, 'TOO_MANY_DEVICES');
        return;
      }
      const d = { ws, client, dead: false, tokens: AUDIO_BURST_BYTES, refilled: now(), audioDropped: 0, audioIgnored: 0 };
      devices.add(d);
      log(`live: device attached${tag(d)}`);
      sendJson(d, { type: 'hello', inputRate: INPUT_RATE, outputRate: OUTPUT_RATE });
      sendState(d);
      if (session) sendJson(d, { type: 'catchup', sessionId: session.id, ...session.log.snapshot() });

      ws.on('message', (data, isBinary) => {
        if (d.dead) return;
        if (isBinary) { onAudio(d, data); return; }
        const parsed = parseClientFrame(data.toString('utf8'));
        if (!parsed.ok) { sendError(d, 'BAD_FRAME', 'The frame is not a valid client frame.'); return; }
        handlers[parsed.frame.type](d, parsed.frame);
      });
      ws.on('close', (code) => {
        if (d.dead) return;
        d.dead = true;
        devices.delete(d);
        noteIgnored(d);
        log(`live: device left (code ${code})${tag(d)}`);
        if (session) controllerLost(session, d, code);
      });
    },

    // One conductor update: shown on every device; spoken when a device controls a live session, else queued.
    announce(a) {
      broadcast({ type: 'announce', ...a });
      const s = session;
      if (!s) return;
      s.log.append({ kind: 'announce', announce: a });
      const text = formatAnnouncement(a);
      if (s.controller && s.phase === 'live' && s.live?.state === 'live') { flush(s); s.live.sendText(text); return; }
      s.queue.push(text);
      if (s.queue.length > maxQueued) { s.queue.shift(); s.dropped++; }
      // A muted controller still hears updates: wake a dormant session, which speaks the queue once live. No controller, no wake.
      if (s.controller && s.phase === 'live' && s.live?.state === 'dormant') s.live.wake('announce');
    },

    closeAll() {
      if (session) end(session, 'shutdown');
    },
  };
}
