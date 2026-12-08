// The live endpoint's wire constants and parsers (pure, no I/O). The protocol
// itself is documented in docs/protocol.md, "Live endpoint". Every parser here
// is linear in its input: URL parsing, one JSON.parse and field checks.

export const LIVE_PATH = '/api/live';
// The optional `client` query: a label naming the device in log lines.
export const CLIENT_LABEL_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const MAX_AUDIO_FRAME_BYTES = 16000;
export const INPUT_RATE = 16000;
export const OUTPUT_RATE = 24000;

export const CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  INVALID_PAYLOAD: 1007,
  TOO_BIG: 1009,
  INTERNAL: 1011,
  TRY_AGAIN_LATER: 1013,
  SLOW_CONSUMER: 4508,
  UPSTREAM_STALLED: 4509,
};

export const CLIENT_FRAME_TYPES = ['start', 'takeover', 'stop', 'mic'];
export const ERROR_CODES = ['SESSION_RUNNING', 'STALE_TAKEOVER', 'NO_SESSION', 'NOT_CONTROLLER', 'UNKNOWN_MODEL', 'RATE_LIMITED', 'BAD_FRAME'];
export const END_REASONS = ['stopped', 'grace_expired', 'failed', 'shutdown'];

// True when an upgrade may proceed: no Origin (a non-browser client), or an
// exactly serialized http(s) Origin whose host:port equals the Host header read
// under Origin's scheme. The same rule as code-conductor's upgrade guard, which
// replays the browser's Origin and Host to the plugin unchanged.
export function originAllowed(headers) {
  const origin = headers.origin;
  if (origin === undefined) return true;
  let o;
  try { o = new URL(origin); } catch { return false; }
  if ((o.protocol !== 'http:' && o.protocol !== 'https:') || o.origin !== origin) return false;
  const host = headers.host;
  if (!host) return false;
  let h;
  try { h = new URL(`${o.protocol}//${host}`); } catch { return false; }
  if (h.username || h.password || h.pathname !== '/' || h.search || h.hash) return false;
  return h.host === o.host;
}

// The base a request target is resolved against; a target that names another host has an authority.
const TARGET_BASE = 'http://localhost';

// {ok:false, status} for a request refused before the upgrade, else {ok:true, client}.
// Never throws. `client` is null when absent; a label that fails CLIENT_LABEL_RE, or a
// repeated `client`, is refused 400 so no unchecked value hides behind a valid one.
export function parseLiveRequest(req) {
  // Origin-form only: a target with an authority (`//host/…`, `http://host/…`, or `/\host/…` and `/<tab>/host/…`,
  // which the URL parser reads as `//host/…`) is refused whatever its path, as is any backslash.
  if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return { ok: false, status: 400 };
  let url;
  try {
    url = new URL(req.url, TARGET_BASE);
  } catch {
    return { ok: false, status: 400 };
  }
  if (url.host !== new URL(TARGET_BASE).host) return { ok: false, status: 400 };
  if (url.pathname !== LIVE_PATH) return { ok: false, status: 404 };
  if (!originAllowed(req.headers)) return { ok: false, status: 403 };
  const labels = url.searchParams.getAll('client');
  if (labels.length > 1 || (labels.length === 1 && !CLIENT_LABEL_RE.test(labels[0]))) return { ok: false, status: 400 };
  return { ok: true, client: labels[0] ?? null };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// One client text frame → {ok:true, frame} holding only the fields its type uses,
// or {ok:false}. Unknown extra fields are ignored.
export function parseClientFrame(text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return { ok: false }; }
  if (!isObject(msg) || typeof msg.type !== 'string') return { ok: false };
  switch (msg.type) {
    case 'start':
      return typeof msg.model === 'string' ? { ok: true, frame: { type: 'start', model: msg.model } } : { ok: false };
    case 'takeover':
      return typeof msg.sessionId === 'string' && Number.isSafeInteger(msg.epoch) && (msg.keepPause === undefined || typeof msg.keepPause === 'boolean')
        ? { ok: true, frame: { type: 'takeover', sessionId: msg.sessionId, epoch: msg.epoch, keepPause: msg.keepPause === true } }
        : { ok: false };
    case 'stop':
      return { ok: true, frame: { type: 'stop' } };
    case 'mic':
      return typeof msg.paused === 'boolean' ? { ok: true, frame: { type: 'mic', paused: msg.paused } } : { ok: false };
    default:
      return { ok: false };
  }
}

// base64 of an upstream PCM16 frame, or null when it is empty or odd-length.
export function audioFrameToBase64(buf) {
  if (buf.length === 0 || buf.length % 2 !== 0) return null;
  return Buffer.from(buf.buffer, buf.byteOffset, buf.length).toString('base64');
}
