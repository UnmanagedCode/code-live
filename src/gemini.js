// Mints single-use Gemini Live ephemeral tokens. This is the only module that
// reads the API key; every error it surfaces has the key scrubbed out.
import { getModel, SUMMARY_MODEL } from './models.js';
import { MAX_CARRIED_CONTEXT_CHARS } from './carryContext.js';
import { buildSetup } from './liveSetup.js';

const HANDLE_RE = /^[A-Za-z0-9_-]{1,256}$/;
const EXPIRE_MS = 30 * 60 * 1000;
const NEW_SESSION_MS = 60 * 1000;
export const SUMMARY_TIMEOUT_MS = 8000;
const SUMMARY_MAX_OUTPUT_TOKENS = 1024;
// Slack over MAX_CARRIED_CONTEXT_CHARS for the omission marker a cut tail carries.
const CARRIED_SLACK = 100;

function err(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

// RFC3339 without fractional seconds, as the auth_tokens endpoint expects.
function iso(t) {
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const MIN_LEAK = 8;

// Redacts every run of MIN_LEAK or more characters copied from the key, so an
// upstream message echoing the key, or part of it, cannot pass through.
function scrub(text, key) {
  const str = String(text);
  if (!key) return str;
  let out = '';
  let i = 0;
  while (i < str.length) {
    let len = 0;
    while (i + len < str.length && key.includes(str.slice(i, i + len + 1))) len++;
    if (len >= MIN_LEAK) { out += '[redacted]'; i += len; }
    else { out += str[i]; i++; }
  }
  return out;
}

export function createGemini({ base, wsUrl, keyStore, prefsStore, now = () => Date.now(), fetchImpl = fetch, summaryTimeoutMs = SUMMARY_TIMEOUT_MS }) {
  return {
    async mintToken({ modelId, resumeHandle, carried } = {}) {
      if (typeof modelId !== 'string' || !getModel(modelId)) throw err('UNKNOWN_MODEL', 400, `unknown model: ${String(modelId)}`);
      if (resumeHandle !== undefined && resumeHandle !== null && (typeof resumeHandle !== 'string' || !HANDLE_RE.test(resumeHandle))) {
        throw err('INVALID_ARGS', 400, 'resumeHandle is malformed');
      }
      if (carried !== undefined && carried !== null && (typeof carried !== 'string' || carried.length > MAX_CARRIED_CONTEXT_CHARS + CARRIED_SLACK)) {
        throw err('INVALID_ARGS', 400, 'carried is not a string within the carry bound');
      }
      const key = await keyStore.get();
      if (!key) throw err('NO_API_KEY', 409, 'No Gemini API key is set; add one in Settings');

      const prefs = await prefsStore.get();

      const t = now();
      const expireTime = iso(t + EXPIRE_MS);
      const body = {
        uses: 1,
        expireTime,
        newSessionExpireTime: iso(t + NEW_SESSION_MS),
        bidiGenerateContentSetup: buildSetup(modelId, resumeHandle || undefined, { ...prefs, carried: carried || null }),
      };
      let res, data;
      try {
        res = await fetchImpl(`${base}/v1beta/auth_tokens`, {
          method: 'POST',
          headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        data = await res.json().catch(() => null);
      } catch (e) {
        throw err('GEMINI_ERROR', 502, scrub(`Gemini token mint failed: ${e?.message ?? e}`, key));
      }
      if (!res.ok) {
        const upstream = data?.error?.message ?? res.statusText ?? 'no message';
        throw err('GEMINI_ERROR', 502, scrub(`Gemini token mint failed (${res.status}): ${upstream}`, key));
      }
      if (typeof data?.name !== 'string' || !data.name) throw err('GEMINI_ERROR', 502, 'Gemini token mint returned no token');
      return { token: data.name, wsUrl, model: modelId, expireTime };
    },

    // One non-live generateContent call on SUMMARY_MODEL with the key itself
    // (ephemeral tokens are documented for Live only). Returns the reply text.
    async summarize({ system, text }) {
      const key = await keyStore.get();
      if (!key) throw err('NO_API_KEY', 409, 'No Gemini API key is set; add one in Settings');
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: { maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS, thinkingConfig: { thinkingLevel: 'minimal' } },
      };
      let res, data;
      try {
        res = await fetchImpl(`${base}/v1beta/models/${SUMMARY_MODEL}:generateContent`, {
          method: 'POST',
          headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(summaryTimeoutMs),
        });
        data = await res.json().catch(() => null);
      } catch (e) {
        throw err('GEMINI_ERROR', 502, scrub(`Gemini summary failed: ${e?.message ?? e}`, key));
      }
      if (!res.ok) {
        const upstream = data?.error?.message ?? res.statusText ?? 'no message';
        throw err('GEMINI_ERROR', 502, scrub(`Gemini summary failed (${res.status}): ${upstream}`, key));
      }
      const out = (data?.candidates?.[0]?.content?.parts ?? []).map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
      if (!out) throw err('GEMINI_ERROR', 502, 'Gemini summary returned no text');
      return out;
    },
  };
}
