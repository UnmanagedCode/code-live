// The page's one WebSocket to the backend's live endpoint, `api/live`, resolved
// against the document's base URL so it stays under the plugin prefix. JSON
// control frames go both ways; binary frames carry PCM. A dropped socket is
// re-opened after a delay that doubles up to maxRetryMs (reset by an open).
// Server text frames are parsed defensively: anything that is not an object
// with a string `type` is ignored.

/** @param {string} base */
export function liveUrl(base) {
  const url = new URL('api/live', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

/**
 * @param {{
 *   url?: string,
 *   WebSocketImpl?: any,
 *   retryMs?: number,
 *   maxRetryMs?: number,
 *   timers?: { setTimeout: (fn: () => void, ms: number) => any, clearTimeout: (t: any) => void },
 * }} [opts]
 */
export function createLiveChannel({
  url = liveUrl(globalThis.document?.baseURI ?? ''),
  WebSocketImpl = globalThis.WebSocket,
  retryMs = 1000,
  maxRetryMs = 30000,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) },
} = {}) {
  /** @type {Map<string, Set<(frame: any) => void>>} */
  const handlers = new Map();
  const audioHandlers = new Set();
  const stateHandlers = new Set();
  let ws = null;
  let state = 'connecting';
  let delay = retryMs;

  /** @param {'connecting' | 'open' | 'down'} next */
  function setState(next) {
    if (state === next) return;
    state = next;
    for (const fn of [...stateHandlers]) fn(next);
  }

  function onMessage(data) {
    if (typeof data !== 'string') {
      if (data instanceof ArrayBuffer) for (const fn of [...audioHandlers]) fn(data);
      return;
    }
    let frame;
    try { frame = JSON.parse(data); } catch { return; }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.type !== 'string') return;
    for (const fn of [...(handlers.get(frame.type) ?? [])]) fn(frame);
  }

  function connect() {
    setState('connecting');
    const sock = new WebSocketImpl(url);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    sock.addEventListener('open', () => {
      if (ws !== sock) return;
      delay = retryMs;
      setState('open');
    });
    sock.addEventListener('message', (ev) => { if (ws === sock) onMessage(ev.data); });
    sock.addEventListener('close', () => {
      if (ws !== sock) return;
      ws = null;
      setState('down');
      timers.setTimeout(connect, delay);
      delay = Math.min(delay * 2, maxRetryMs);
    });
  }

  connect();

  return {
    get state() { return state; },

    /** Server text frames of one `type`. @param {string} type @param {(frame: any) => void} fn */
    on(type, fn) {
      let set = handlers.get(type);
      if (!set) handlers.set(type, (set = new Set()));
      set.add(fn);
    },
    /** Server binary frames (PCM16 LE mono at the hello's outputRate). @param {(buf: ArrayBuffer) => void} fn */
    onAudio(fn) { audioHandlers.add(fn); },
    /** Channel state changes. @param {(state: 'connecting' | 'open' | 'down') => void} fn */
    onState(fn) { stateHandlers.add(fn); },

    /** @param {object} obj @returns {boolean} whether it was sent */
    send(obj) {
      if (state !== 'open' || !ws) return false;
      ws.send(JSON.stringify(obj));
      return true;
    },
    /** @param {Int16Array} pcm */
    sendAudio(pcm) {
      if (state !== 'open' || !ws) return;
      ws.send(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    },
  };
}
