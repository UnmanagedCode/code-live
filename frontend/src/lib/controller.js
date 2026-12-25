// The page's one controller: builds the modules, follows the backend's live
// session over one socket, runs the microphone and the speaker while this page
// controls it, and holds what the components render. It is built once, outside
// React, so nothing it owns follows a component's lifecycle: the socket, the mic
// and the event stream keep running while cc hides this keep-alive page.
// Browser globals are injectable for tests.
import { createApi } from './api.js';
import { createTranscriptStore } from './transcriptStore.js';
import { createSettings } from './settings.js';
import { createAnnouncementLog, installAnnouncements } from './announcements.js';
import { createEventStream } from './events.js';
import { createLiveChannel } from './liveChannel.js';
import { createPlayer } from './player.js';
import { createSessionView } from './sessionView.js';
import { createMicCapture } from './micCapture.js';
import { createStore } from './store.js';

// getUserMedia's refusals of the permission itself (not a missing or busy device).
const BLOCKED = new Set(['NotAllowedError', 'SecurityError']);

/**
 * @typedef {import('./controls.js').Session} Session
 * @typedef {import('./controls.js').Channel} Channel
 * @typedef {import('./controls.js').Role} Role
 * @typedef {import('./controls.js').Pending} Pending
 */

// Whether `claim` may take `session` without displacing another device. The backend moves the epoch only when it
// loses a controller or accepts a takeover, so the steps since the claim's epoch say who had control.
/**
 * @param {{ sessionId: string, epoch: number, sent: boolean }} claim
 * @param {Session} session
 */
function mayTake(claim, session) {
  const moved = session.epoch - claim.epoch;
  return session.id === claim.sessionId
    && (moved === 0 || (!session.hasController && (moved === 1 || (moved === 2 && claim.sent))));
}

/**
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   WebSocketImpl?: any,
 *   EventSourceImpl?: any,
 *   AudioContextImpl?: any,
 *   AudioWorkletNodeImpl?: any,
 *   mediaDevices?: any,
 *   liveUrl?: string,
 *   channelTimers?: { setTimeout: (fn: () => void, ms: number) => any, clearTimeout: (t: any) => void },
 * }} [env]
 */
export function createAppController({
  fetchImpl,
  WebSocketImpl,
  EventSourceImpl,
  AudioContextImpl = globalThis.AudioContext,
  AudioWorkletNodeImpl,
  mediaDevices = globalThis.navigator?.mediaDevices,
  liveUrl,
  channelTimers,
} = {}) {
  const api = createApi(fetchImpl);
  const transcript = createTranscriptStore();
  const settings = createSettings(api);
  const store = createStore({
    channel: /** @type {Channel} */ ('connecting'),
    session: /** @type {Session | null} */ (null),
    role: /** @type {Role} */ ('viewer'),
    pending: /** @type {Pending} */ (null),
    // The takeover confirmation on screen: the session and epoch it asks about.
    confirm: /** @type {{ sessionId: string, epoch: number } | null} */ (null),
    // The detail of the last session's failure, until the next start.
    endedError: /** @type {string | null} */ (null),
    micPaused: false,
    micBlocked: false, // the last capture was refused the microphone permission
    hostConnected: false,
    models: /** @type {{ id: string, label: string, hint?: string }[]} */ ([]),
    modelsError: /** @type {string | null} */ (null),
    modelId: '',
  });

  let audioCtx = null;
  let player = null;
  // The session this page may take back without asking: the epoch it last controlled, or the one its last
  // reclaim named. `sent`: that reclaim is unanswered, so it may have been accepted.
  let claim = /** @type {{ sessionId: string, epoch: number, sent: boolean } | null} */ (null);
  let judge = false; // the next `state` judges the claim: a socket's first, or the one after a refused reclaim
  let stopSent = false; // Stop was pressed and no `state` has answered it: a drop now must not reopen the mic

  const channel = createLiveChannel({ WebSocketImpl, ...(liveUrl ? { url: liveUrl } : {}), ...(channelTimers ? { timers: channelTimers } : {}) });
  const announcements = createAnnouncementLog(transcript);
  const view = createSessionView({ transcript, announcements });
  const live = () => {
    const { role, session, channel: ch } = store.get();
    return role === 'controller' && session !== null && ch === 'open';
  };
  const mic = createMicCapture({
    getContext: () => audioCtx,
    sink: {
      sendAudio: (pcm) => {
        // While Gemini reconnects the backend buffers the audio and sends it once the session is ready.
        const phase = store.get().session?.phase;
        if (live() && (phase === 'live' || phase === 'reconnecting')) channel.sendAudio(pcm);
      },
      get micPaused() { return store.get().micPaused; },
    },
    mediaDevices,
    AudioWorkletNodeImpl,
    onError(e) {
      transcript.add('error', `Microphone: ${e.message}`);
      if (BLOCKED.has(e?.name)) store.set({ micBlocked: true });
    },
    onStarted: () => store.set({ micBlocked: false }),
  });

  // Silences this page at once: no capture, nothing queued to play.
  function silence() {
    mic.stop();
    player?.flush();
  }

  // The AudioContext must be created and resumed inside a user gesture (a click).
  function ensureAudio() {
    if (!audioCtx) { audioCtx = new AudioContextImpl(); player = createPlayer(audioCtx); }
    audioCtx.resume();
  }

  function onState(frame) {
    const session = /** @type {Session | null} */ (frame.session ?? null);
    const role = frame.role === 'controller' ? 'controller' : 'viewer';
    const prev = store.get();
    const wasController = prev.role === 'controller' && prev.session !== null;
    const isController = role === 'controller' && session !== null;
    // Control left this page: stop speaking and listening before anything else is handled.
    if (wasController && !isController) {
      silence();
      if (session && session.id === prev.session?.id) transcript.add('status', 'Another device took control. You are viewing.');
    }
    view.state(session);

    let { pending, confirm } = prev;
    if (pending === 'start' && session) pending = null;
    if (pending === 'takeover' && (isController || !session)) pending = null;
    if (confirm && (!session || session.id !== confirm.sessionId || isController)) confirm = null;
    else if (confirm && session) confirm = { sessionId: session.id, epoch: session.epoch };
    store.set({ session, role, pending, confirm, micPaused: session?.micPaused ?? false, ...(session ? {} : { micBlocked: false }) });

    if (!isController) stopSent = false;
    const held = claim;
    if (judge || isController || !session) claim = null;
    if (judge && held && session && mayTake(held, session)) {
      claim = { sessionId: session.id, epoch: session.epoch, sent: true };
      store.set({ pending: 'takeover' });
      channel.send({ type: 'takeover', sessionId: session.id, epoch: session.epoch, keepPause: true });
    } else if (judge && held && pending === 'takeover') {
      store.set({ pending: null }); // the refused reclaim is given up
    }
    judge = false;
    // The mic starts once Gemini is live, and keeps running through a resume.
    if (live() && session?.phase === 'live' && !mic.active && audioCtx) mic.start();
  }

  function onError(frame) {
    const message = typeof frame.message === 'string' ? frame.message : String(frame.code);
    switch (frame.code) {
      case 'SESSION_RUNNING':
        store.set({ pending: null, ...(typeof frame.sessionId === 'string' && Number.isSafeInteger(frame.epoch) ? { confirm: { sessionId: frame.sessionId, epoch: frame.epoch } } : {}) });
        break;
      case 'STALE_TAKEOVER':
        // A refused reclaim stays pending until the `state` that follows judges it again; only a confirmed takeover reports it.
        if (claim) { claim.sent = false; judge = true; break; }
        store.set({ pending: null });
        transcript.add('status', 'Another device took control first.');
        break;
      case 'NO_SESSION':
        store.set({ pending: null });
        break;
      default:
        store.set({ pending: null });
        transcript.add('error', message);
    }
  }

  channel.onState((ch) => {
    if (ch === 'down') {
      const { role, session } = store.get();
      if (role === 'controller' && session && !stopSent) claim = { sessionId: session.id, epoch: session.epoch, sent: false };
      silence();
      store.set({ channel: ch, session: null, role: 'viewer', pending: null, confirm: null });
      return;
    }
    if (ch === 'open') judge = true;
    store.set({ channel: ch });
  });
  channel.on('state', onState);
  channel.on('catchup', (frame) => view.catchup(frame, store.get().session));
  channel.on('error', onError);
  for (const type of ['transcript', 'turn_complete', 'tool', 'log', 'announce']) channel.on(type, (frame) => view.handle(frame));
  channel.on('interrupted', (frame) => {
    player?.flush();
    view.handle(frame);
  });
  channel.on('ended', (frame) => {
    view.handle(frame);
    store.set({ pending: null, endedError: frame.reason === 'failed' ? (typeof frame.detail === 'string' ? frame.detail : 'The session failed.') : null });
  });
  channel.onAudio((buf) => { if (live()) player?.enqueue(buf); });

  api.getModels().then(
    ({ models }) => store.set({ models, modelId: models[0]?.id ?? '' }),
    (e) => {
      store.set({ modelsError: e.message });
      transcript.add('error', `Loading models failed: ${e.message}`);
    },
  );
  settings.load();

  const eventSource = createEventStream({ url: 'api/events', EventSourceImpl });
  installAnnouncements({ eventSource, announcements, hostIndicator: { set: (connected) => store.set({ hostConnected: connected }) } });

  return {
    store,
    transcript,
    settings,

    // Starts a session with the selected model. Call it from the click.
    start() {
      const s = store.get();
      if (s.channel !== 'open' || s.session || s.pending) return;
      ensureAudio();
      store.set({ pending: 'start', endedError: null });
      channel.send({ type: 'start', model: s.modelId });
    },

    // Asks to take over the running session: opens the confirmation.
    requestTakeover() {
      const { session, role } = store.get();
      if (!session || role === 'controller') return;
      store.set({ confirm: { sessionId: session.id, epoch: session.epoch } });
    },

    // Sends the takeover the confirmation shows. Call it from the click.
    confirmTakeover() {
      const { confirm, channel: ch } = store.get();
      if (!confirm || ch !== 'open') return;
      ensureAudio();
      store.set({ confirm: null, pending: 'takeover' });
      channel.send({ type: 'takeover', sessionId: confirm.sessionId, epoch: confirm.epoch });
    },

    cancelTakeover() { store.set({ confirm: null }); },

    stop() {
      const { role, session } = store.get();
      if (role === 'controller' && session && channel.send({ type: 'stop' })) stopSent = true;
    },

    toggleMic() {
      const { role, session, micPaused } = store.get();
      if (role === 'controller' && session) channel.send({ type: 'mic', paused: !micPaused });
    },

    /** @param {string} modelId */
    setModel(modelId) { store.set({ modelId }); },
  };
}
