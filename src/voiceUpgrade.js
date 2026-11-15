// Transport for the voice endpoint: the HTTP upgrade gate and the `ws` server,
// plus keepalive and backpressure. Each upgraded socket is handed to the bridge.
// Nothing here logs the request URL, headers or the resume token.
import { WebSocketServer } from 'ws';
import { parseVoiceRequest, MAX_AUDIO_FRAME_BYTES, CLOSE } from './voiceProtocol.js';

const REASONS = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found' };
export const PING_INTERVAL_MS = 20000;
export const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
// After closeAll's 1001, a socket whose peer has not finished closing is terminated after this long.
export const CLOSE_GRACE_MS = 2000;
const CLOSED = 3;
const defaultTimers = {
  setInterval: (...a) => setInterval(...a),
  clearInterval: (t) => clearInterval(t),
  setTimeout: (...a) => setTimeout(...a),
};
const defaultLog = (line) => console.log(`code-live: ${line}`);

export function createVoiceUpgrade({ bridge, pingIntervalMs = PING_INTERVAL_MS, maxBufferedBytes = MAX_BUFFERED_BYTES, closeGraceMs = CLOSE_GRACE_MS, timers = defaultTimers, log = defaultLog }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AUDIO_FRAME_BYTES, perMessageDeflate: false, clientTracking: false });
  const alive = new Map(); // open sockets -> answered the last ping
  let ticker = null;

  function tick() {
    for (const [ws, answered] of alive) {
      if (!answered) { log('voice: peer missed a pong'); ws.terminate(); continue; }
      alive.set(ws, false);
      ws.ping();
    }
  }

  // Takes over an upgraded socket: keepalive, backpressure, then the bridge.
  function adopt(ws, request) {
    alive.set(ws, true);
    ticker ??= timers.setInterval(tick, pingIntervalMs);
    ticker.unref?.();
    ws.on('pong', () => { if (alive.has(ws)) alive.set(ws, true); });
    ws.on('close', () => {
      alive.delete(ws);
      if (alive.size === 0 && ticker) { timers.clearInterval(ticker); ticker = null; }
    });
    // The close frame is best-effort: it queues behind the data the peer is not reading.
    const send = ws.send.bind(ws);
    let dropped = false;
    ws.send = (...args) => {
      send(...args);
      if (!dropped && ws.bufferedAmount > maxBufferedBytes) {
        dropped = true;
        log('voice: slow consumer');
        ws.close(CLOSE.SLOW_CONSUMER, 'SLOW_CONSUMER');
        ws.terminate();
      }
    };
    bridge.attach(ws, request);
  }

  function refuse(socket, status) {
    log(`voice: refused upgrade (${status})`);
    socket.on('error', () => {});
    socket.end(`HTTP/1.1 ${status} ${REASONS[status]}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  return {
    handle(req, socket, head) {
      const parsed = parseVoiceRequest(req);
      if (!parsed.ok) return refuse(socket, parsed.status);
      wss.handleUpgrade(req, socket, head, (ws) => adopt(ws, parsed));
    },
    adopt,
    closeAll() {
      const open = [...alive.keys()];
      bridge.closeAll();
      for (const ws of open) ws.close(CLOSE.GOING_AWAY, 'going away');
      // A half-open peer never completes the close handshake, which would hold shutdown up.
      if (open.length > 0) {
        const t = timers.setTimeout(() => { for (const ws of open) if (ws.readyState !== CLOSED) ws.terminate(); }, closeGraceMs);
        t.unref?.();
      }
      if (ticker) { timers.clearInterval(ticker); ticker = null; }
      alive.clear();
      wss.close();
    },
  };
}
