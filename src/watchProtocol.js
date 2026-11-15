// The watch bridge's wire constants and request parse (pure, no I/O). The
// protocol itself is documented in docs/protocol.md, "Watch bridge".
import { MODELS } from './models.js';

export const WATCH_PATH = '/api/watch';
export const RESUME_HEADER = 'x-code-live-resume';
export const RESUME_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const MAX_AUDIO_FRAME_BYTES = 16000;
export const INPUT_RATE = 16000;
export const OUTPUT_RATE = 24000;

export const CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  UNSUPPORTED_DATA: 1003,
  INVALID_PAYLOAD: 1007,
  TOO_BIG: 1009,
  INTERNAL: 1011,
  BAD_REQUEST: 4400,
  RATE_LIMITED: 4429,
  SUPERSEDED: 4409,
  SESSION_FAILED: 4500,
  SLOW_CONSUMER: 4508,
  UPSTREAM_STALLED: 4509,
};

// {ok:false, status} for a request that must be refused before the upgrade, else
// {ok:true, model, resumeToken}. Never throws. The model is not validated here
// (the token mint owns that); a resume header that is not a token is ignored.
export function parseWatchRequest(req) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return { ok: false, status: 400 };
  }
  if (url.pathname !== WATCH_PATH) return { ok: false, status: 404 };
  // WebSockets are not bound by CORS, so a page in a browser must never reach this.
  if (req.headers.origin !== undefined) return { ok: false, status: 403 };
  const header = req.headers[RESUME_HEADER];
  return {
    ok: true,
    model: url.searchParams.get('model') ?? MODELS[0].id,
    resumeToken: typeof header === 'string' && RESUME_TOKEN_RE.test(header) ? header : null,
  };
}

// base64 of an upstream PCM16 frame, or null when it is empty or odd-length.
export function audioFrameToBase64(buf) {
  if (buf.length === 0 || buf.length % 2 !== 0) return null;
  return Buffer.from(buf.buffer, buf.byteOffset, buf.length).toString('base64');
}
