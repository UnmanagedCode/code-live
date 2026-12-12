// The backend's Gemini Live client, run by the live hub (src/liveHub.js).
// Connects with an ephemeral token from `api.mintToken`, turns server messages
// into events, runs tool calls through `api.callTool`, and reconnects on goAway
// or an unexpected close using the latest resumption handle. A close while the
// session is idle (nothing exchanged for IDLE_AFTER_MS, no tool call running)
// leaves it `dormant`: the handle is kept and nothing reconnects until a wake
// event (unmute, mic audio, a conductor update spoken to a controller). A
// resume the server rejects as handle-gone opens one fresh session instead,
// carrying `api.carryContext()` in its system instruction. The mic pause is a
// flag beside the state: it survives live <-> reconnecting <-> dormant and is
// cleared by any other state. Mic audio received while reconnecting or dormant
// is buffered (bounded) and sent once a socket is ready.
import { createHash } from 'node:crypto';
import { INPUT_RATE } from './liveProtocol.js';

const MIME_IN = 'audio/pcm;rate=16000';
// A close with no exchange for this long, and no tool call in flight, is an idle close.
export const IDLE_AFTER_MS = 30_000;
// Mic audio kept while there is no socket; frames past it are dropped (the newest).
export const MAX_PENDING_AUDIO_MS = 15_000;
const MAX_PENDING_BYTES = INPUT_RATE * 2 * (MAX_PENDING_AUDIO_MS / 1000);
// The byte bound alone admits 2-byte frames by the hundred thousand; this keeps the buffer's entry count small
// (it is 10 ms frames for MAX_PENDING_AUDIO_MS, a tenth of the recommended frame size).
export const MAX_PENDING_AUDIO_FRAMES = 1500;
// A resume handshake closed with 1008 and a reason matching this means the handle is gone for good.
const HANDLE_GONE_RE = /session not found or expired|requested entity was not found/i;

// First 8 hex chars of the handle's SHA-256: enough to tell handles apart in a log, useless to resume with.
const fp = (h) => createHash('sha256').update(String(h)).digest('hex').slice(0, 8);
// Upstream text (a close reason, goAway.timeLeft, an error message) reaches logs and `ended.detail`: one line, cut.
const clean = (text, max) => String(text).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').slice(0, max);
const closeText = (code, reason) => `${code}${reason ? ': ' + clean(reason, 123) : ''}`;
const MAX_DETAIL_CHARS = 300;

function decode(data) {
  let text;
  if (typeof data === 'string') text = data;
  else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
  else return null;
  try {
    const msg = JSON.parse(text);
    return msg && typeof msg === 'object' ? msg : null;
  } catch {
    return null;
  }
}

export function createLiveSession({
  api,
  WebSocketImpl = globalThis.WebSocket,
  onEvent = () => {},
  maxResumeFailures = 5,
  resumeDelayMs = 1000,
  setupTimeoutMs = 15000,
  timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t) },
  log = () => {},
  now = () => Date.now(),
}) {
  let ws = null;
  let pending = null; // socket still waiting for setupComplete
  let state = 'idle';
  let model = null;
  let handle = null;
  let paused = false; // mic pause: audio is dropped and Gemini was told the stream ended
  let generation = 0; // bumped by connect/disconnect so stale sockets are ignored
  const cancelled = new Set();
  const inflight = new Set(); // one token per tool call still running
  let toolEpoch = 0; // bumped when a fallback abandons the session: results of calls begun earlier are not sent
  let carried = null; // context text for the system instruction of every mint of this session
  let lostText = ''; // the close that took the current socket away
  let lastActivityAt = 0; // last audio/text/toolResponse sent, or serverContent/toolCall received
  let audioBuf = []; // base64 mic frames received with no socket
  let audioBufBytes = 0;
  let audioDropped = 0;

  const emit = (ev) => { try { onEvent(ev); } catch (e) { console.error('code-live: onEvent failed', e); } };

  function clearAudioBuf() {
    audioBuf = [];
    audioBufBytes = 0;
    audioDropped = 0;
  }

  function setState(s, detail) {
    state = s;
    if (s === 'error' && detail) detail = clean(detail, MAX_DETAIL_CHARS);
    if (s !== 'reconnecting' && s !== 'dormant') clearAudioBuf();
    if (paused && s !== 'live' && s !== 'reconnecting' && s !== 'dormant') {
      paused = false;
      emit({ type: 'mic', paused: false });
    }
    emit({ type: 'state', state: s, ...(detail ? { detail } : {}) });
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  const isIdle = () => inflight.size === 0 && now() - lastActivityAt >= IDLE_AFTER_MS;

  // Sends the buffered mic audio in order to the socket that just became ready; a mic paused
  // meanwhile is owed the audioStreamEnd it could not send.
  function replayAudio() {
    const n = audioBuf.length;
    if (n > 0) {
      for (const data of audioBuf) send({ realtimeInput: { audio: { data, mimeType: MIME_IN } } });
      log(`replayed ${n} buffered audio frame(s) (${audioBufBytes} bytes)`);
      if (paused) send({ realtimeInput: { audioStreamEnd: true } });
      lastActivityAt = now();
    }
    if (audioDropped > 0) log(`dropped ${audioDropped} audio frame(s) over the reconnect buffer`);
    clearAudioBuf();
  }

  function wake(reason) {
    if (state !== 'dormant') return;
    log(`wake (${reason})`);
    reconnect();
  }

  function goLive() {
    replayAudio();
    setState('live');
  }

  // Opens a socket, sends the (empty) client setup and resolves once the
  // server's setupComplete arrives; from then on the socket is current. No
  // setupComplete within setupTimeoutMs closes the socket and rejects.
  async function open(gen, resumeHandle) {
    const tok = await api.mintToken(model, resumeHandle, carried);
    if (gen !== generation) throw new Error('superseded');
    return new Promise((resolve, reject) => {
      let sock;
      // A constructor error may quote the URL, and with it the token: none of it is surfaced.
      try { sock = new WebSocketImpl(tok.wsUrl + '?access_token=' + encodeURIComponent(tok.token)); } catch {
        reject(new Error('Could not open the Gemini Live connection.'));
        return;
      }
      sock.binaryType = 'arraybuffer';
      pending = sock;
      let ready = false;
      let established = false; // setupComplete arrived
      let timer = null; // declared before fail(): an injected timer may fire synchronously
      const fail = (message, extra) => {
        ready = true;
        timers.clearTimeout(timer);
        if (pending === sock) pending = null;
        reject(Object.assign(new Error(message), extra));
      };
      timer = timers.setTimeout(() => {
        if (ready) return;
        fail(`Gemini did not complete setup within ${Math.round(setupTimeoutMs / 1000)} s`);
        sock.close();
      }, setupTimeoutMs);
      sock.addEventListener('open', () => sock.send(JSON.stringify({ setup: {} })));
      sock.addEventListener('message', (ev) => {
        const msg = decode(ev.data);
        if (!msg) return;
        if (!ready) {
          if (!msg.setupComplete) return;
          ready = true;
          timers.clearTimeout(timer);
          if (pending === sock) pending = null;
          if (gen !== generation) { sock.close(1000); reject(new Error('superseded')); return; }
          established = true;
          ws = sock;
          lastActivityAt = now();
          resolve();
          return;
        }
        if (ws === sock) handleMessage(msg);
      });
      sock.addEventListener('close', (ev) => {
        log(`socket closed (code ${closeText(ev.code, ev.reason)}) during ${established ? 'live' : 'handshake'}, state ${state}`);
        if (!ready) {
          const gone = Boolean(resumeHandle) && ev.code === 1008 && HANDLE_GONE_RE.test(ev.reason ?? '');
          fail(`Gemini closed the connection (${closeText(ev.code, ev.reason)})`, gone ? { handleGone: true, closeText: closeText(ev.code, ev.reason) } : undefined);
          return;
        }
        if (ws !== sock) return;
        ws = null;
        lostText = closeText(ev.code, ev.reason);
        if (state !== 'live') return;
        if (!handle) setState('error', `Gemini closed the connection (${lostText})`);
        else if (isIdle()) {
          log(`idle close: dormant until a wake (handle fp ${fp(handle)})`);
          setState('dormant');
        } else reconnect();
      });
    });
  }

  // Resumes on the latest handle, retrying transient failures; a handle the server calls gone ends the loop in a fresh session.
  async function reconnect() {
    if (state === 'reconnecting') return;
    if (!handle) { setState('error', 'The connection ended and cannot be resumed.'); return; }
    const gen = generation;
    setState('reconnecting');
    const old = ws;
    ws = null;
    if (old) old.close(1000);
    let lastError = null;
    for (let failures = 0; failures < maxResumeFailures; failures++) {
      if (failures > 0) {
        // A failed mint or connect may be transient: back off between attempts.
        await new Promise((resolve) => timers.setTimeout(resolve, resumeDelayMs * 2 ** (failures - 1)));
        if (gen !== generation) return;
      }
      log(`resume attempt ${failures + 1}/${maxResumeFailures} (handle fp ${fp(handle)})`);
      try {
        await open(gen, handle);
        if (gen !== generation) return;
        if (!ws) throw new Error(`Gemini closed the connection right after setup (${lostText})`);
        log('resume succeeded');
        goLive();
        return;
      } catch (e) {
        if (gen !== generation) return;
        if (e.handleGone) { await fallback(gen, e); return; }
        log(`resume attempt ${failures + 1} failed: ${clean(e?.message ?? e, 200)}`);
        lastError = e;
      }
    }
    log(`resume gave up after ${maxResumeFailures} attempts`);
    setState('error', `Could not resume the session: ${lastError?.message ?? 'unknown error'}`);
  }

  // The handle is gone: drop it, take what api.carryContext() offers and open one fresh session with it.
  async function fallback(gen, gone) {
    log(`handle fp ${fp(handle)} rejected (${gone.closeText}): opening a fresh session`);
    handle = null;
    toolEpoch++; // a late result belongs to the abandoned session
    inflight.clear();
    let ctx = { text: null, source: 'none' };
    try { if (api.carryContext) ctx = await api.carryContext(); } catch (e) { log(`carry failed: ${clean(e?.message ?? e, 200)}`); }
    if (gen !== generation) return;
    carried = ctx.text ?? null;
    try {
      await open(gen, null);
      if (gen === generation && !ws) throw new Error(`Gemini closed the connection right after setup (${lostText})`);
    } catch (e) {
      if (gen !== generation) return;
      log(`fresh session failed: ${clean(e?.message ?? e, 200)}`);
      setState('error', `The Gemini session expired and a new one could not be opened: ${e?.message ?? 'unknown error'}`);
      return;
    }
    if (gen !== generation) return;
    log(`fresh session live (context ${ctx.source}, ${carried?.length ?? 0} chars)`);
    replayAudio();
    emit({ type: 'fresh_session', source: ctx.source });
    setState('live');
  }

  async function runTool(call) {
    const { id, name } = call;
    const args = call.args ?? {};
    emit({ type: 'tool_call', id, name, args });
    const token = {};
    const epoch = toolEpoch;
    inflight.add(token);
    let result;
    try { result = await api.callTool(name, args); }
    catch (e) { result = { ok: false, code: 'CLIENT_ERROR', message: String(e?.message ?? e) }; }
    inflight.delete(token);
    emit({ type: 'tool_result', id, name, result });
    if (epoch !== toolEpoch) return;
    if (cancelled.has(id)) { cancelled.delete(id); return; }
    lastActivityAt = now();
    send({ toolResponse: { functionResponses: [{ id, name, response: result }] } });
  }

  function handleMessage(msg) {
    const sc = msg.serverContent;
    if (sc || msg.toolCall) lastActivityAt = now();
    if (sc) {
      for (const part of sc.modelTurn?.parts ?? []) {
        const d = part.inlineData;
        if (d && typeof d.data === 'string' && String(d.mimeType).startsWith('audio/')) emit({ type: 'audio', data: d.data, mimeType: d.mimeType });
      }
      if (sc.inputTranscription?.text) emit({ type: 'input_transcript', text: sc.inputTranscription.text });
      if (sc.outputTranscription?.text) emit({ type: 'output_transcript', text: sc.outputTranscription.text });
      if (sc.interrupted) emit({ type: 'interrupted' });
      if (sc.turnComplete) emit({ type: 'turn_complete', interactionStatus: sc.interactionStatus ?? null });
    }
    if (msg.toolCall) for (const call of msg.toolCall.functionCalls ?? []) runTool(call);
    if (msg.toolCallCancellation) {
      const ids = msg.toolCallCancellation.ids ?? [];
      for (const id of ids) cancelled.add(id);
      emit({ type: 'tool_cancelled', ids });
    }
    const upd = msg.sessionResumptionUpdate;
    if (upd && upd.resumable && upd.newHandle) { handle = upd.newHandle; log(`handle updated (fp ${fp(handle)})`); }
    else if (upd && !upd.resumable) log('resumption update: not resumable');
    if (msg.goAway) {
      const idle = isIdle();
      log(`goAway (timeLeft ${clean(msg.goAway.timeLeft ?? 'unknown', 40)}): ${idle ? 'idle, waiting for the close' : 'resuming now'}`);
      if (!idle) reconnect();
    }
  }

  return {
    get state() { return state; },
    get micPaused() { return paused; },
    // Bytes the current socket has accepted but not yet sent (0 without a socket).
    get bufferedAmount() { return ws?.bufferedAmount ?? 0; },
    // The latest resumption handle; null before one arrives and after disconnect().
    get resumeHandle() { return handle; },

    // `resumeHandle` continues an earlier conversation; a new session connects without one.
    async connect(modelId, resumeHandle = null) {
      if (state !== 'idle' && state !== 'error') return;
      const gen = ++generation;
      model = modelId;
      handle = resumeHandle;
      carried = null;
      cancelled.clear();
      inflight.clear();
      toolEpoch++;
      lastActivityAt = now();
      setState('connecting');
      try {
        await open(gen, resumeHandle);
        if (gen !== generation) return;
        if (ws) setState('live');
        else if (handle) reconnect(); // the socket closed in the same burst as setupComplete
        else setState('error', `Gemini closed the connection (${lostText})`);
      } catch (e) {
        if (gen === generation) setState('error', String(e?.message ?? e));
      }
    },

    // Works in every state, including mid-connect and mid-resume: the
    // handshaking socket is closed and the in-flight attempt is abandoned.
    disconnect() {
      generation++;
      const sock = ws;
      const handshaking = pending;
      ws = null;
      pending = null;
      handle = null;
      carried = null;
      toolEpoch++; // defensive: connect() bumps it too
      inflight.clear();
      clearAudioBuf();
      if (sock) sock.close(1000);
      if (handshaking) handshaking.close(1000);
      if (state !== 'idle') setState('idle');
    },

    // Live: straight to Gemini. Reconnecting or dormant: buffered (dropped past MAX_PENDING_AUDIO_MS), and a dormant session wakes.
    sendAudio(data) {
      if (paused) return;
      if (state === 'live') {
        lastActivityAt = now();
        send({ realtimeInput: { audio: { data, mimeType: MIME_IN } } });
      } else if (state === 'reconnecting' || state === 'dormant') {
        const bytes = Buffer.byteLength(data, 'base64');
        if (audioBufBytes + bytes > MAX_PENDING_BYTES || audioBuf.length >= MAX_PENDING_AUDIO_FRAMES) audioDropped++;
        else { audioBuf.push(data); audioBufBytes += bytes; }
        wake('audio');
      }
    },

    // Reconnects a dormant session; a no-op in every other state.
    wake,

    // Mic-only: the socket, handle and conversation are untouched. Without a
    // socket (reconnecting, dormant) nothing is sent, and the next one has received no audio.
    pauseMic() {
      if ((state !== 'live' && state !== 'reconnecting' && state !== 'dormant') || paused) return;
      paused = true;
      if (state === 'live') send({ realtimeInput: { audioStreamEnd: true } });
      emit({ type: 'mic', paused: true });
    },

    resumeMic() {
      if (!paused) return;
      paused = false;
      emit({ type: 'mic', paused: false });
      wake('mic_resume');
    },

    sendText(text) {
      if (state !== 'live') return;
      lastActivityAt = now();
      send({ realtimeInput: { text } });
    },
  };
}
