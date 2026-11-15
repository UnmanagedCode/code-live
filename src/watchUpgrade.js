// Transport for the watch bridge: the HTTP upgrade gate and the `ws` server,
// plus keepalive and backpressure. Each upgraded socket is handed to the bridge.
// Nothing here logs the request URL, headers or the resume token.
import { WebSocketServer } from 'ws';
import { parseWatchRequest, MAX_AUDIO_FRAME_BYTES, CLOSE } from './watchProtocol.js';

const REASONS = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found' };
const defaultTimers = { setInterval: (...a) => setInterval(...a), clearInterval: (t) => clearInterval(t) };
const defaultLog = (line) => console.log(`code-live: ${line}`);

export function createWatchUpgrade({ bridge, pingIntervalMs = 20000, maxBufferedBytes = 2 * 1024 * 1024, timers = defaultTimers, log = defaultLog }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AUDIO_FRAME_BYTES, perMessageDeflate: false, clientTracking: false });
  const alive = new Map(); // open sockets -> answered the last ping
  let ticker = null;

  function tick() {
    for (const [ws, answered] of alive) {
      if (!answered) { log('watch: peer missed a pong'); ws.terminate(); continue; }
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
        log('watch: slow consumer');
        ws.close(CLOSE.SLOW_CONSUMER, 'SLOW_CONSUMER');
        ws.terminate();
      }
    };
    bridge.attach(ws, request);
  }

  function refuse(socket, status) {
    log(`watch: refused upgrade (${status})`);
    socket.on('error', () => {});
    socket.end(`HTTP/1.1 ${status} ${REASONS[status]}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  return {
    handle(req, socket, head) {
      const parsed = parseWatchRequest(req);
      if (!parsed.ok) return refuse(socket, parsed.status);
      wss.handleUpgrade(req, socket, head, (ws) => adopt(ws, parsed));
    },
    adopt,
    closeAll() {
      bridge.closeAll();
      for (const ws of alive.keys()) ws.close(CLOSE.GOING_AWAY, 'going away');
      if (ticker) { timers.clearInterval(ticker); ticker = null; }
      alive.clear();
      wss.close();
    },
  };
}
